// drover pi extension: turns one pi session into a project's coordinator.
// Tools: drover_spawn, drover_tell, drover_peek, drover_tasks, drover_close, drover_worktree, drover_at.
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
  giveWorktree,
  hc,
  lastReply,
  lastWritten,
  listTasks,
  liveTerminals,
  loadProject,
  logTask,
  quietLimit,
  readState,
  readTask,
  say,
  sessionCost,
  slugify,
  spawnTask,
  taskSession,
  setTimer,
  lastUserText,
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
  let queued: { key: string; text: string }[] = [];
  let flushAt = 0;
  let firstQueued = 0;
  const queueNews = (key: string, text: string) => {
    queued.push({ key, text });
    const now = Date.now();
    if (!firstQueued) firstQueued = now;
    flushAt = Math.min(now + 60e3, firstQueued + 180e3);
  };
  const flushNews = () => {
    if (!queued.length || Date.now() < flushAt) return;
    // a task the coordinator closed while its news waited (it read the agent another way) is not news any more
    const batch = queued.filter((n) => !closing.has(n.key) && OPEN.has(readTask(p!, n.key)?.state ?? "")).map((n) => n.text);
    queued = [];
    firstQueued = 0;
    if (!batch.length) return;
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
    else if (now === "error") [state, what] = ["needs-you", `stopped with an error: ${(await hc(["get", terminal]).catch(() => ({})))?.status?.msg ?? "?"}`];
    else if (now === "exited") {
      // a burst of closes can drop live terminals from one `hc ls` (drover issue 23): believe an exit only once `get` agrees
      await new Promise((r) => setTimeout(r, 2500));
      const again = await hc(["get", terminal]).catch(() => undefined);
      if (again?.state === "live") return void (status[terminal] = prev);
      [state, what] = ["finished", `exited${exit ? ` (${exit})` : ""}`];
    }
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
    // A turn drover didn't start (no tell, wake or worktree line just written) began from a message typed into the pane
    // (#34): log it, and say so in the finish news, so its report reads as a reply to a person, not the task's result.
    const cmd0 = p!.roles[t.role]?.cmd ?? [];
    const typed = !what && Date.now() - lastWritten(t) > 60e3 && cmd0[0] === "pi" ? lastUserText(taskSession(p!, t) ?? "") : "";
    const fromPerson = !!typed && !typed.startsWith("<hc from");
    if (fromPerson) updateState(p!, (s) => void (s.seen[`${key}:typed`] = "1"));
    if (what && state === "finished") {
      let was = false;
      updateState(p!, (s) => { was = !!s.seen[`${key}:typed`]; delete s.seen[`${key}:typed`]; });
      if (was) what += ", answering a message typed in its pane";
    }
    t.state = state;
    logTask(t, what ? `${t.role} ${what}` : fromPerson ? `typed in the pane: ${typed.split("\n")[0].slice(0, 120)}` : `${t.role} working again`);
    if (!what) return refreshStatus();
    await new Promise((r) => setTimeout(r, 2500)); // let the screen settle
    // closed meanwhile (drover_close kills the terminal, which this poll sees as an exit): leave it closed
    if (closing.has(key) || !OPEN.has(readTask(p!, key)?.state ?? "")) return refreshStatus();
    // a pi agent's report is its last message in its session; the pane can show older output (scrolled, mid-redraw)
    const cmd = p!.roles[t.role]?.cmd ?? [];
    const session = state === "finished" && ((cmd[0] === "pi" && !cmd.includes("--no-session")) || cmd[0] === "claude") ? taskSession(p!, t) : undefined;
    const said = session ? lastReply(session) : "";
    const cost = session ? sessionCost(session) : "";
    const screen = said || (await tail(terminal));
    const reported = t.body.includes("\n### Report (");
    // keep the report: the terminal goes when the task is closed (drover issue 3)
    t.body = t.body.replace(/\n*$/, "\n") + `\n### Report (${new Date().toISOString().slice(5, 16).replace("T", " ")}Z, ${what}${cost && `, ${cost}`})\n\n\`\`\`\n${screen}\n\`\`\`\n`;
    writeTask(t);
    // A routine run that found nothing ends with a line "QUIET": close it here; the coordinator never wakes for it.
    // A woken builder that only replied (nothing to fix) ends the same way, but only once it has reported: a wake
    // that lands during its first turn must not swallow its first report (R-974, 2 Dec).
    // ...nor one whose earlier report is still waiting in the news queue (#35: a review bot's comment a minute after
    // the report ended QUIET, and the close dropped the report).
    const unsent = queued.some((n) => n.key === key);
    if (state === "finished" && !unsent && (t.of?.startsWith("routine:") || reported) && /^\s*QUIET\b/m.test(screen.split("\n").slice(-15).join("\n"))) {
      await hc(["kill", terminal]).catch(() => {});
      await hc(["rm", terminal]).catch(() => {});
      t.state = "done";
      logTask(t, `quiet, closed by drover${cost && ` (${cost})`}`);
      return refreshStatus();
    }
    const news = `${key} (${t.role}: ${t.title}) ${what}${cost && ` (${cost})`}.\n${said ? "Its last message" : "Its screen, last lines"} (also saved in ${t.file}):\n\n${screen}`;
    if (state === "needs-you") post("drover-news", news, { key, state });
    else queueNews(key, news);
    refreshStatus();
  }

  // hc events carries facts (created, finished) but not agent status, so status comes from `hc ls` every 5 s.
  let first = true;
  async function poll() {
    // tasks before terminals: a task started between the two reads would otherwise look exited
    const all = listTasks(p!);
    let live: Record<string, any>;
    try {
      live = await liveTerminals(p!);
    } catch {
      return; // hc restarting: next round
    }
    // Only drover closes a task (and stops its agent). One whose agent marked it done in its own file while we last saw
    // it working (R-1129, 4 Dec) is put back, so its finish is news as usual.
    for (const t of all.filter((t) => ["done", "dropped"].includes(t.state) && status[t.terminal!] === "working" && live[t.terminal!]?.state === "live" && !closing.has(t.key))) {
      t.state = "working";
      logTask(t, "back to working: the agent marked its own task closed, and only drover closes tasks");
    }
    const tasks = all.filter((t) => OPEN.has(t.state) && t.terminal);
    for (const t of tasks) {
      const term = live[t.terminal!];
      keyOf[t.terminal!] = t.key;
      const now = !term || term.state !== "live" ? "exited" : typeof term.status === "string" ? term.status : term.status?.state;
      if (!now) continue;
      // idle before its first turn is pi starting up, not a finish (turn counts the times it stopped working)
      if (now === "idle" && !term.turn) continue;
      if (first && status[t.terminal!] === undefined) status[t.terminal!] = t.state === "working" ? "working" : now;
      await onStatus(t.terminal!, now, term?.exit_code != null ? `code ${term.exit_code}` : undefined);
    }
    first = false;
    // an agent working far longer than its role takes may be hung: news once per quiet stretch (keyed by its file's mtime)
    for (const t of listTasks(p!).filter((t) => t.state === "working")) {
      const since = lastWritten(t);
      const min = (Date.now() - since) / 60e3;
      const mark = `${t.key}:quiet`;
      if (!since || min < quietLimit(p!, t) || readState(p!).seen[mark] === String(since)) continue;
      updateState(p!, (s) => void (s.seen[mark] = String(since)));
      // A read-only agent writes nothing to its task file until it reports, so its own session says whether it is
      // still stepping or hung (#26: a reviewer 8 s from its report was closed as hung)
      const session = taskSession(p!, t);
      const ago = session ? (Date.now() - fs.statSync(session).mtimeMs) / 60e3 : undefined;
      const head = `${t.key} (${t.role}: ${t.title}) has been working for ${Math.round(min)} min with no news (its role's limit is ${quietLimit(p!, t)} min)`;
      queueNews(t.key, ago !== undefined && ago < 10
        ? `${head}, but its session last stepped ${ago < 1 ? "under a minute" : `${Math.round(ago)} min`} ago: it is still working, so let it finish unless it is going in circles.`
        : `${head}${ago !== undefined ? `, and its session last stepped ${Math.round(ago)} min ago` : ""}: peek at it, nudge it or start it again.`);
    }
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
    updateState(p, (s) => void (s.coordinatorSince = Math.round(Date.now() - process.uptime() * 1000))); // code loaded then: drover health
    timers.push(setInterval(() => void poll(), 5000), setInterval(drainInbox, 4000), setInterval(flushNews, 5000), setInterval(refreshStatus, 15000));
    void poll();
    refreshStatus();
  });

  pi.on("session_shutdown", async () => {
    timers.forEach((t) => clearInterval(t));
    timers = [];
    // batched news would die with this session (restart, rotation, handoff): the next one gets it through the inbox
    for (const n of queued) if (OPEN.has(readTask(p, n.key)?.state ?? "")) say(p, n.text, "drover news (held over a session change)");
    queued = [];
  });

  // Every message (typed, inbox, news, background) starts with its UTC time, so a time written down is copied, not
  // guessed. Slash commands are left alone: a prefix would stop them expanding.
  pi.on("input", async (e) => {
    if (e.text.startsWith("/")) return { action: "continue" };
    return { action: "transform", text: `[${new Date().toISOString().slice(5, 16).replace("T", " ")}Z] ${e.text}` };
  });

  pi.on("before_agent_start", async (event) => {
    const roles = Object.entries(p.roles).map(([k, r]) => `- ${k}: ${r.about}${r.readOnly ? " (read-only)" : ""}`).join("\n");
    const repos = Object.entries(p.repos).map(([k, v]) => `${k} (${v})`).join(", ");
    return {
      systemPrompt:
        event.systemPrompt +
        `\n\n# Drover: you coordinate project "${p.name}"\n` +
        `You are the one agent the owner talks to. You keep this session for the whole project. Agents do the work:\n` +
        `start one with drover_spawn, steer it with drover_tell, look at it with drover_peek, list work with drover_tasks and close a task with drover_close. To come back to something at a set time, drover_at. ` +
        `Messages starting [drover news] are about agents (finished a turn, blocked, exited; finished ones arrive batched, quiet routine runs are closed without telling you); [drover inbox] messages come from the owner (Slack, the CLI) or a routine, as their first line says. Act on both. Each message starts with the UTC time it arrived ([MM-DD HH:MMZ]): copy it when you write down when something was said.\n` +
        `Roles:\n${roles}\nRepos: ${repos || "none"} (drover_spawn with a repo makes a fresh worktree and branch from origin/main; drover_worktree gives a running task one).\n` +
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
      // closing an agent that is mid-turn (woken after an earlier close, #36) loses whatever it was doing: say so
      let midTurn = "";
      if (t.terminal) {
        const now = (await liveTerminals(p).catch(() => ({} as any)))[t.terminal];
        const st = typeof now?.status === "string" ? now.status : now?.status?.state;
        if (now?.state === "live" && st === "working") midTurn = ` Its agent was mid-turn when stopped; its last lines:\n${await tail(t.terminal, 15)}`;
      }
      if (t.terminal) {
        await hc(["kill", t.terminal]).catch(() => {});
        await hc(["rm", t.terminal]).catch(() => {}); // a finished terminal would otherwise stay listed in hc forever
      }
      // a reviewer or follow-up (of: another task) works in that task's worktree; a routine run's worktree is its own
      let wt = "";
      if (a.remove_worktree) {
        if (!t.worktree || !fs.existsSync(t.worktree)) wt = " No worktree to remove.";
        else if (t.of && !t.of.startsWith("routine:")) wt = ` Worktree kept: it is ${t.of}'s.`;
        else {
          const dirty = git(t.worktree, ["status", "--porcelain"]);
          if (dirty) wt = ` Worktree kept: it has uncommitted changes:\n${dirty.split("\n").slice(0, 20).join("\n")}`;
          else {
            git(p.repos[t.repo!] ?? t.worktree, ["worktree", "remove", t.worktree]);
            wt = " Worktree removed.";
          }
        }
      }
      t.state = a.outcome;
      logTask(t, `${a.outcome}${a.note ? `: ${a.note}` : ""}`);
      refreshStatus();
      if (midTurn) logTask(t, "closed while its agent was mid-turn");
      return text(`${t.key} ${a.outcome}.${wt}${midTurn}`);
    },
  });

  pi.registerTool({
    name: "drover_worktree",
    label: "Give worktree",
    description:
      "Give a task started without a repo its own new worktree and branch from origin/main, and tell its agent. Use it instead of pointing the agent at another task's folder.",
    parameters: Type.Object({ task: Type.String(), repo: Type.String({ description: `One of: ${Object.keys(p.repos).join(", ")}` }) }),
    async execute(_id, a) {
      try {
        return text(await giveWorktree(p, a.task, a.repo));
      } catch (e: any) {
        return text(`No worktree: ${e.message}`);
      }
    },
  });

  pi.registerTool({
    name: "drover_at",
    label: "Wake me at",
    description:
      "Wake yourself at a set time (UTC) with this text, as an inbox message; use it instead of waiting for a heartbeat. when: HH:MM (the next one) or YYYY-MM-DD HH:MM.",
    parameters: Type.Object({ when: Type.String(), text: Type.String() }),
    async execute(_id, a) {
      try {
        const f = setTimer(p, a.when, a.text);
        return text(`Set: routines/${f} brings "${a.text.split("\n")[0].slice(0, 80)}" (delete the file to cancel).`);
      } catch (e: any) {
        return text(`Not set: ${e.message}.`);
      }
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
