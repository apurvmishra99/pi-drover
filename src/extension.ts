// drover pi extension: turns one pi session into a project's coordinator.
// Tools: drover_spawn, drover_tell, drover_peek, drover_tasks, drover_close.
// News from workers (finished a turn, blocked, exited) comes from polling `hc ls` and arrives as messages, never typed
// into a terminal. Messages for the coordinator (you through a chat relay, routines, `drover say`) arrive through inbox/.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import path from "node:path";
import {
  ENV,
  type Project,
  type Task,
  findProject,
  git,
  hc,
  listTasks,
  liveTerminals,
  loadProject,
  logTask,
  readTask,
  say,
  spawnTask,
  updateState,
  writeTask,
} from "./lib.ts";

const OPEN = new Set(["working", "needs-you", "finished"]);
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

export default function drover(pi: ExtensionAPI) {
  const p = findProject(process.cwd());
  if (!p) return;
  const me = process.env.HC_TERMINAL_ID;
  const status: Record<string, string> = {}; // terminal -> last status we acted on
  const keyOf: Record<string, string> = {}; // terminal -> task key
  let timers: NodeJS.Timeout[] = [];
  let ui: any = null;

  let ctxRef: any = null;
  // News and inbox messages go in as user turns labelled [drover ...]: providers that route through another CLI
  // (pi-claude-cli) only forward user messages. Delivered as a follow-up when the coordinator is busy.
  const post = (kind: string, content: string, _details: object = {}) => {
    const msg = `[drover ${kind.replace(/^drover-/, "")}] ${content}`;
    // a handoff is switching sessions: park it in the inbox (a file), which the new session delivers
    if ((globalThis as any).__piHandoffSwitching) return void say(p!, content, `drover ${kind.replace(/^drover-/, "")} (held during a handoff)`);
    deliver(pi, ctxRef, msg);
  };

  // Finished-turn news is batched: one message after a minute without new news (at most three minutes), so a burst of
  // agents finishing wakes the coordinator once. Blocked agents and the inbox are never held back.
  let queued: string[] = [];
  let flushAt = 0;
  let firstQueued = 0;
  const queueNews = (content: string) => {
    queued.push(content);
    const now = Date.now();
    if (!firstQueued) firstQueued = now;
    flushAt = Math.min(now + 60e3, firstQueued + 180e3);
  };
  const flushNews = () => {
    if (!queued.length || Date.now() < flushAt) return;
    const batch = queued;
    queued = [];
    firstQueued = 0;
    post("drover-news", batch.length === 1 ? batch[0] : `${batch.length} updates:\n\n${batch.join("\n\n---\n\n")}`);
  };

  // ---------- worker news ----------

  async function tail(terminal: string, lines = 40) {
    try {
      const r = await hc(["read", terminal, "--lines", "200"]);
      const all = String(r.text ?? r.screen ?? r).split("\n").map((l) => l.trimEnd());
      return all.filter((l) => l && !/^[─━▔\s]+$/.test(l)).slice(-lines).join("\n");
    } catch (e: any) {
      return `(could not read ${terminal}: ${e.message})`;
    }
  }

  const closing = new Set<string>(); // tasks drover_close is ending: their terminal's exit is not news

  async function onStatus(terminal: string, now: string, exit?: string) {
    const key = keyOf[terminal] ?? listTasks(p!).find((t) => t.terminal === terminal)?.key;
    if (!key) return;
    keyOf[terminal] = key;
    const prev = status[terminal];
    status[terminal] = now;
    if (prev === now) return;
    const t = readTask(p!, key);
    if (!t || !OPEN.has(t.state) || closing.has(key)) return;
    let state = t.state;
    let what = "";
    if (now === "blocked") [state, what] = ["needs-you", "is blocked (a prompt or a question on its screen)"];
    else if (now === "exited") [state, what] = ["finished", `exited${exit ? ` (${exit})` : ""}`];
    else if ((now === "done" || now === "idle") && prev === "working") [state, what] = ["finished", "finished its turn"];
    else if (now === "working" && t.state !== "working") [state, what] = ["working", ""];
    else return;
    // the same news twice (e.g. replayed after the coordinator restarts) is said once
    const sig = `${terminal}:${now}`;
    updateState(p!, (s) => {
      if (s.seen[key] === sig) what = "";
      s.seen[key] = sig;
    });
    if (!what && state !== "working") return;
    t.state = state;
    logTask(t, what ? `${t.role} ${what}` : `${t.role} working again`);
    if (!what) return refreshStatus();
    await new Promise((r) => setTimeout(r, 2500)); // let the screen settle
    // closed meanwhile (drover_close kills the terminal, which this poll sees as an exit): leave it closed
    if (closing.has(key) || !OPEN.has(readTask(p!, key)?.state ?? "")) return refreshStatus();
    const screen = await tail(terminal);
    // A routine run that found nothing ends with a line "QUIET": close it here; the coordinator never wakes for it.
    // A woken builder that only replied (nothing to fix) ends the same way.
    if (state === "finished" && /^\s*QUIET\b/m.test(screen.split("\n").slice(-15).join("\n"))) {
      await hc(["kill", terminal]).catch(() => {});
      await hc(["rm", terminal]).catch(() => {});
      t.state = "done";
      logTask(t, "quiet, closed by drover");
      return refreshStatus();
    }
    // keep the report: the terminal goes when the task is closed (drover issue 3)
    t.body = t.body.replace(/\n*$/, "\n") + `\n### Report (${new Date().toISOString().slice(5, 16).replace("T", " ")}Z, ${what})\n\n\`\`\`\n${screen}\n\`\`\`\n`;
    writeTask(t);
    const news = `${key} (${t.role}: ${t.title}) ${what}.\nIts screen, last lines (also saved in ${t.file}):\n\n${screen}`;
    if (state === "needs-you") post("drover-news", news, { key, state });
    else queueNews(news);
    refreshStatus();
  }

  // hc events carries facts (created, finished) but not agent status, so status comes from `hc ls` every 5 s.
  let first = true;
  async function poll() {
    let live: Record<string, any>;
    try {
      live = await liveTerminals(p!);
    } catch {
      return; // hc restarting: next round
    }
    for (const t of listTasks(p!).filter((t) => OPEN.has(t.state) && t.terminal)) {
      const term = live[t.terminal!];
      keyOf[t.terminal!] = t.key;
      const now = !term || term.state !== "live" ? "exited" : typeof term.status === "string" ? term.status : term.status?.state;
      if (!now) continue;
      if (first && status[t.terminal!] === undefined) status[t.terminal!] = t.state === "working" ? "working" : now;
      await onStatus(t.terminal!, now, term?.exit_code != null ? `code ${term.exit_code}` : undefined);
    }
    first = false;
  }

  // ---------- inbox ----------

  function drainInbox() {
    if ((globalThis as any).__piHandoffSwitching) return; // wait for the new session
    const dir = path.join(p!.dir, "inbox");
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith(".")).sort();
    for (const f of files) {
      const file = path.join(dir, f);
      const raw = fs.readFileSync(file, "utf8");
      const from = raw.match(/^from: (.*)$/m)?.[1] ?? "unknown";
      const body = raw.replace(/^from: .*\n+/, "");
      fs.mkdirSync(path.join(dir, ".done"), { recursive: true });
      fs.renameSync(file, path.join(dir, ".done", f));
      post("drover-inbox", `Message from ${from}:\n\n${body.trim()}`, { from });
    }
  }

  // ---------- footer ----------

  function refreshStatus() {
    if (!ui) return;
    const open = listTasks(p!).filter((t) => OPEN.has(t.state));
    const n = (s: string) => open.filter((t) => t.state === s).length;
    const parts = [`${n("working")} working`, n("needs-you") && `${n("needs-you")} need you`, n("finished") && `${n("finished")} to check`];
    ui.setStatus("drover", `${p!.name}: ${parts.filter(Boolean).join(" · ")}`);
  }

  // ---------- lifecycle ----------

  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    ui = ctx.hasUI ? ctx.ui : null;
    pi.setSessionName(`${p.name} coordinator`);
    const own = ctx.sessionManager?.getSessionFile?.();
    if (own) updateState(p, (s) => void (s.coordinatorSession = own)); // `drover up` resumes exactly this session
    timers.push(setInterval(() => void poll(), 5000), setInterval(drainInbox, 4000), setInterval(flushNews, 5000), setInterval(refreshStatus, 15000));
    void poll();
    refreshStatus();
  });

  pi.on("session_shutdown", async () => {
    timers.forEach((t) => clearInterval(t));
    timers = [];
  });

  pi.on("before_agent_start", async (event) => {
    const roles = Object.entries(p.roles).map(([k, r]) => `- ${k}: ${r.about}${r.readOnly ? " (read-only)" : ""}`).join("\n");
    const repos = Object.entries(p.repos).map(([k, v]) => `${k} (${v})`).join(", ");
    return {
      systemPrompt:
        event.systemPrompt +
        `\n\n# Drover: you coordinate project "${p.name}"\n` +
        `You are the one agent the owner talks to. You keep this session for the whole project. Agents do the work:\n` +
        `start one with drover_spawn, steer it with drover_tell, look at it with drover_peek, list work with drover_tasks and close a task with drover_close. ` +
        `Messages starting [drover news] are about agents (finished a turn, blocked, exited; finished ones arrive batched, quiet routine runs are closed without telling you); [drover inbox] messages come from the owner (Slack, the CLI) or a routine, as their first line says. Act on both.\n` +
        `Roles:\n${roles}\nRepos: ${repos || "none"} (drover_spawn with a repo makes a fresh worktree and branch from origin/main).\n` +
        `Tasks are files in tasks/<KEY>.md (brief and log); the rules are in AGENTS.md and memory/.`,
    };
  });

  // ---------- tools ----------

  pi.registerTool({
    name: "drover_spawn",
    label: "Spawn agent",
    description:
      "Start an agent on a task. With repo, it works in a new worktree and branch from origin/main; with of, it works in that task's worktree (reviews, follow-ups); with neither, in the project folder. The brief must stand alone: goal, context, constraints, what done looks like.",
    promptSnippet: "Start a worker or reviewer agent on a task",
    parameters: Type.Object({
      role: Type.String({ description: `One of: ${Object.keys(p.roles).join(", ")}` }),
      title: Type.String({ description: "Short title" }),
      brief: Type.String({ description: "The full brief" }),
      repo: Type.Optional(Type.String({ description: `One of: ${Object.keys(p.repos).join(", ")}` })),
      of: Type.Optional(Type.String({ description: "Work in this task's worktree, e.g. to review it" })),
    }),
    async execute(_id, a) {
      Object.assign(p, loadProject(p.dir)); // pick up drover.json edits without a restart
      try {
        const t = await spawnTask(p, a, me);
        keyOf[t.terminal!] = t.key;
        status[t.terminal!] = "working";
        refreshStatus();
        return text(`${t.key} started: ${t.role} in ${t.terminal}${t.worktree ? `, worktree ${t.worktree}` : ""}${t.branch ? `, branch ${t.branch}` : ""}.`);
      } catch (e: any) {
        return text(`Not started: ${e.message}`);
      }
    },
  });

  pi.registerTool({
    name: "drover_tell",
    label: "Tell agent",
    description: "Send a message to a task's agent (it is typed in once the agent is quiet).",
    parameters: Type.Object({ task: Type.String(), text: Type.String() }),
    async execute(_id, a) {
      const t = readTask(p, a.task);
      if (!t?.terminal) return text(`No running agent for ${a.task}`);
      const live = await liveTerminals(p);
      if (!live[t.terminal] || live[t.terminal].state !== "live") return text(`${t.key}'s agent (${t.terminal}) is gone; spawn a follow-up with of=${t.key}.`);
      await hc(["send", t.terminal, a.text], 120000);
      t.state = "working";
      status[t.terminal] = "working";
      updateState(p, (s) => void delete s.seen[t.key]); // its next finish is news again (drover issue 1)
      logTask(t, `coordinator: ${a.text.split("\n")[0].slice(0, 120)}`);
      refreshStatus();
      return text(`Sent to ${t.key} (${t.terminal}).`);
    },
  });

  pi.registerTool({
    name: "drover_peek",
    label: "Peek at agent",
    description: "Read the last lines of a task agent's screen.",
    parameters: Type.Object({ task: Type.String(), lines: Type.Optional(Type.Number()) }),
    async execute(_id, a) {
      const t = readTask(p, a.task);
      if (!t?.terminal) return text(`No agent for ${a.task}`);
      return text(await tail(t.terminal, a.lines ?? 60));
    },
  });

  pi.registerTool({
    name: "drover_tasks",
    label: "Tasks",
    description: "List tasks with their state and their agent's live status. all=true includes closed ones.",
    parameters: Type.Object({ all: Type.Optional(Type.Boolean()) }),
    async execute(_id, a) {
      const live = await liveTerminals(p);
      const rows = listTasks(p)
        .filter((t) => a.all || OPEN.has(t.state))
        .map((t) => {
          const term = t.terminal ? live[t.terminal] : null;
          const st = term ? (typeof term.status === "string" ? term.status : term.status?.state) ?? term.state : "gone";
          return `${t.key}  ${t.state.padEnd(9)} ${t.role.padEnd(14)} ${String(st).padEnd(8)} ${t.title}${t.of ? ` (of ${t.of})` : ""}`;
        });
      return text(rows.length ? rows.join("\n") : "No open tasks.");
    },
  });

  pi.registerTool({
    name: "drover_close",
    label: "Close task",
    description: "Close a task: stop its agent, mark it done or dropped, optionally remove its clean worktree.",
    parameters: Type.Object({
      task: Type.String(),
      outcome: Type.Union([Type.Literal("done"), Type.Literal("dropped")]),
      note: Type.Optional(Type.String()),
      remove_worktree: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, a) {
      const t = readTask(p, a.task);
      if (!t) return text(`No task ${a.task}`);
      closing.add(t.key);
      setTimeout(() => closing.delete(t.key), 60e3);
      if (t.terminal) {
        await hc(["kill", t.terminal]).catch(() => {});
        await hc(["rm", t.terminal]).catch(() => {}); // a finished terminal would otherwise stay listed in hc forever
      }
      let wt = "";
      if (a.remove_worktree && t.worktree && !t.of && fs.existsSync(t.worktree)) {
        const dirty = git(t.worktree, ["status", "--porcelain"]);
        if (dirty) wt = " Worktree kept: it has uncommitted changes.";
        else {
          git(p.repos[t.repo!] ?? t.worktree, ["worktree", "remove", t.worktree]);
          wt = " Worktree removed.";
        }
      }
      t.state = a.outcome;
      logTask(t, `${a.outcome}${a.note ? `: ${a.note}` : ""}`);
      refreshStatus();
      return text(`${t.key} ${a.outcome}.${wt}`);
    },
  });

  pi.registerCommand("tasks", {
    description: "Show this project's open tasks",
    handler: async (_args, ctx) => {
      const open = listTasks(p).filter((t) => OPEN.has(t.state));
      ctx.ui.setWidget("drover", open.length ? open.map((t) => `${t.key} ${t.state} · ${t.role} · ${t.title}`) : ["No open tasks."]);
    },
  });
}

// One queue for every drover extension's messages into this pi session (state on globalThis, so the coordinator,
// background and handoff extensions share it). pi prepares a prompt asynchronously while isIdle() is still true, so
// two sends close together both start a run and pi rejects the second ("Agent is already processing a prompt"),
// losing it. Send one at a time; after a send that starts a run, wait for the run to be active, so the next one is
// queued as a follow-up.
function deliver(pi: any, ctx: any, text: string) {
  const g = globalThis as any;
  (g.__droverDeliverQ ??= []).push({ pi, ctx, text });
  if (g.__droverDeliverPumping) return;
  g.__droverDeliverPumping = true;
  (async () => {
    try {
      while (g.__droverDeliverQ.length) {
        const m = g.__droverDeliverQ.shift();
        const idle = !m.ctx || m.ctx.isIdle();
        m.pi.sendUserMessage(m.text, { deliverAs: "followUp" });
        for (let i = 0; idle && m.ctx && i < 100 && m.ctx.isIdle(); i++) await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      g.__droverDeliverPumping = false;
    }
  })();
}
