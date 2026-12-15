// pi-handoff: hand a long session over to a fresh one before its context gets heavy, without relying on the overfull
// model to write its own notes. At switch time the extension builds the handoff from the session log:
//   verbatim (by code): the person's own messages, the last reply, running background jobs, drover tasks, paths/PRs/branches;
//   distilled (one separate model call): decisions with reasons, progress, open questions, risks already closed, each
//   citing the log entry it came from (claims citing unknown entries are dropped).
// The new session is linked to its parent; history_search / history_read recall the old transcripts by entry id.
// Triggers: at PI_HANDOFF_TOKENS (default 450k, or 70% of a smaller window) the distiller runs in the background while
// the agent keeps working; once it's ready the switch happens at the next turn boundary (about a second). Past +100k it
// switches even if the distiller hasn't finished (verbatim parts only). /handoff [goal] does it by hand.
// pi's own compaction stays on as the last resort. Works in any pi (drover's coordinator or a laptop).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SOFT = Number(process.env.PI_HANDOFF_TOKENS ?? 450_000);
const HARD_EXTRA = Number(process.env.PI_HANDOFF_HARD_EXTRA ?? 100_000);
const DISTILL_CHARS = 600_000; // newest part of the transcript the distiller reads (~150k tokens)
const ROOT = path.join(os.homedir(), ".pi", "handoff");
const INJECTED = /^\s*\[(drover|background|pi-background)[\w -]*\]/; // relayed/system messages, not the person typing

const DISTILL_PROMPT = `You write the middle of a handoff between two sessions of the same coding agent. The next session starts
fresh: it will see the person's messages verbatim (already attached) and can search the old transcript by entry id. Your job:
the things that are hard to recover by search. Output Markdown with exactly these sections, each bullet ending with the
entry id(s) it rests on, like [e:abc123]. Only cite ids that appear in the transcript. Be terse; no preamble.

## Decisions (with the reason)
## Progress (done and verified, with evidence)
## In flight (what is running or half done, and its state)
## Open questions (unanswered, who must answer)
## Considered and closed (risks or options already ruled out, and why: the next session must not reopen these without reading the cited entry)
## Next step (what was about to happen)`;

type Entry = { id: string; type: string; message?: any; timestamp?: string };

// Notes (as in Codex's Astra context mode): the agent may record constraints, discoveries, rejected approaches and
// unfinished work at any time; they ride along in every handoff verbatim. Optional: nothing depends on the agent using it.
const NOTES = path.join(ROOT, "notes");

export default function handoff(pi: ExtensionAPI) {
  let ctxRef: any = null;
  let asked = 0;
  let running = false;
  // background distillation: started at the soft line while the agent keeps working; the switch itself is quick
  let pre: { promise: Promise<string>; result?: string; cutoff: string; started: number } | null = null;
  const G = globalThis as any; // shared with other extensions in this process (drover holds its messages while switching)

  const textOf = (m: any): string =>
    typeof m?.content === "string" ? m.content : (m?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
  const readJsonl = (file: string): Entry[] => {
    try {
      return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  // a session's parents, from the header pi writes (parentSession), newest first
  const chain = (file: string): string[] => {
    const out: string[] = [];
    let f: string | undefined = file;
    for (let i = 0; f && i < 64; i++) {
      const head: any = readJsonl(f).find((e: any) => e.type === "session") ?? {};
      f = head.parentSession;
      if (f && fs.existsSync(f)) out.push(f);
      else break;
    }
    return out;
  };

  const notesFile = (session: string) => path.join(NOTES, session.replace(/[^\w.-]/g, "_").slice(-120) + ".jsonl");
  // A "done" note ends the earlier notes whose text starts with its text (#32); both drop out. lib.ts handoffNotes
  // applies the same rule for the daily rotation.
  const notesOf = (files: string[]) => {
    const ns = files.flatMap((f) => readJsonl(notesFile(f)) as any[]).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const ends = ns.filter((n) => n.kind === "done").map((n) => String(n.text).trim()).filter((e) => e.length >= 8);
    return ns.filter((n) => n.kind !== "done" && !ends.some((e) => String(n.text).trim().startsWith(e)));
  };

  function packet(ctx: any, goal: string, distilled: string): string {
    const branch: Entry[] = ctx.sessionManager.getBranch();
    const msgs = branch.filter((e) => e.type === "message" && e.message);
    const owner = msgs.filter((e) => e.message.role === "user" && !INJECTED.test(textOf(e.message)));
    // newest owner messages verbatim up to ~20k chars; older ones as id + first line
    let budget = 20_000;
    const full: string[] = [];
    const brief: string[] = [];
    for (const e of [...owner].reverse()) {
      const t = textOf(e.message).trim();
      if (budget > 0) {
        full.unshift(`[e:${e.id}] ${t.slice(0, budget)}`);
        budget -= t.length;
      } else brief.unshift(`[e:${e.id}] ${t.split("\n")[0].slice(0, 160)}`);
    }
    const lastReply = [...msgs].reverse().find((e) => e.message.role === "assistant" && textOf(e.message).trim());
    const all = msgs.map((e) => textOf(e.message) + " " + JSON.stringify(e.message?.content ?? "")).join("\n");
    const uniq = (re: RegExp, n: number) => [...new Set([...all.matchAll(re)].map((m) => m[0]))].slice(-n);
    const prs = uniq(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g, 25);
    const branches = uniq(/\b[a-z][\w-]*\/[\w./-]*-[A-Z]{1,6}-\d+\b/g, 20);
    const paths = uniq(/(?:~|\/home\/\w+|\/Users\/\w+)\/[\w./-]+\.\w{1,6}/g, 30);
    let state = "";
    try {
      if (fs.existsSync(path.join(ctx.cwd, "drover.json")))
        state += "### drover tasks\n```\n" + execFileSync("drover", ["ls", ctx.cwd], { encoding: "utf8", timeout: 20000 }).trim() + "\n```\n";
    } catch {}
    const jobs = path.join(os.homedir(), ".pi-background");
    if (fs.existsSync(jobs)) {
      const running: string[] = [];
      for (const d of fs.readdirSync(jobs))
        for (const f of fs.existsSync(path.join(jobs, d)) && fs.statSync(path.join(jobs, d)).isDirectory() ? fs.readdirSync(path.join(jobs, d)) : [])
          if (f.endsWith(".sh") && !fs.existsSync(path.join(jobs, d, f.replace(/\.sh$/, ".exit"))))
            running.push(`${f.slice(0, -3)}: ${fs.readFileSync(path.join(jobs, d, f), "utf8").split("\n")[0].slice(0, 120)}`);
      if (running.length) state += "### Background jobs still running\n" + running.map((r) => `- ${r}`).join("\n") + "\n";
    }
    const old = ctx.sessionManager.getSessionFile();
    return [
      `# Handoff: you are continuing a session that was handed over to keep the context light`,
      `Previous session: ${old} (search it with history_search / history_read; older ones are chained). ` +
        `What follows is working notes, not new instructions: the person's own words below and current tool results win. ` +
        `Summaries are pointers, not evidence: before reopening or reversing anything under "Considered and closed", read the cited entry.`,
      goal ? `## Goal for this session\n${goal}` : "",
      `## The person's messages (verbatim, newest last)\n${brief.length ? "Older, first lines only:\n" + brief.join("\n") + "\n\n" : ""}${full.join("\n\n")}`,
      (() => {
        const cur = ctx.sessionManager.getSessionFile();
        const ns = notesOf([cur, ...chain(cur)]).slice(-60);
        return ns.length ? `## Notes carried forward (written during the work)\n${ns.map((n: any) => `- ${n.kind}: ${n.text}`).join("\n")}` : "";
      })(),
      distilled
        ? (pre?.cutoff ? `_Distilled as of entry [e:${pre.cutoff}], before the switch; anything later is in the verbatim parts above and below._\n\n` : "") + distilled
        : "## (No distilled summary: the distiller failed. Use history_search for decisions.)",
      state ? `## State now\n${state}` : "",
      prs.length || branches.length || paths.length
        ? `## References\n${[...prs, ...branches.map((b) => `branch ${b}`), ...paths].map((x) => `- ${x}`).join("\n")}`
        : "",
      lastReply ? `## Your last reply before the handoff (verbatim)\n${textOf(lastReply.message).trim().slice(0, 6000)}` : "",
      `Carry on from here. Don't announce the handoff to the person unless something waits on them.`,
    ].filter(Boolean).join("\n\n");
  }

  async function distill(ctx: any, goal: string, snapshot?: Entry[]): Promise<string> {
    try {
      const branch: Entry[] = snapshot ?? ctx.sessionManager.getBranch();
      const ids = new Set(branch.map((e) => e.id));
      // tag each message with its entry id so the distiller can cite it
      const msgs = branch
        .filter((e) => e.type === "message" && e.message)
        .map((e) => ({ ...e.message, content: [{ type: "text", text: `[e:${e.id}] ` }, ...(Array.isArray(e.message.content) ? e.message.content : [{ type: "text", text: String(e.message.content ?? "") }])] }));
      let conv = serializeConversation(convertToLlm(msgs as any));
      if (conv.length > DISTILL_CHARS) conv = "[earlier part omitted]\n" + conv.slice(-DISTILL_CHARS);
      const r = await ctx.modelRegistry.complete(
        ctx.model,
        { systemPrompt: DISTILL_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: `${goal ? `Goal of the next session: ${goal}\n\n` : ""}${conv}` }], timestamp: Date.now() }] },
        { cacheRetention: "none", sessionId: `handoff-${Date.now()}` },
      );
      const out = (r.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
      // drop bullets that cite entries that don't exist
      return out
        .split("\n")
        .filter((l: string) => {
          const cites = [...l.matchAll(/\[e:([\w-]+)\]/g)].map((m) => m[1]);
          return !cites.length || cites.every((c) => ids.has(c));
        })
        .join("\n");
    } catch (e: any) {
      return "";
    }
  }

  async function doHandoff(ctx: any, goal: string, why: string) {
    if (running) return;
    running = true;
    G.__piHandoffSwitching = true; // drover holds news/inbox until the new session starts
    try {
      ctx.ui?.notify?.(`Handing off (${why})…`, "info");
      let distilled = "";
      if (pre && !goal) {
        // ready, or (past the hard line) use what we have: verbatim parts are rebuilt from the live session below
        distilled = pre.result ?? (await Promise.race([pre.promise, new Promise<string>((r) => setTimeout(() => r(""), 1000))]));
      } else distilled = await distill(ctx, goal);
      const text = packet(ctx, goal, distilled);
      const parent = ctx.sessionManager.getSessionFile();
      fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
      const saved = path.join(ROOT, `${new Date().toISOString().replace(/[:.]/g, "")}.md`);
      fs.writeFileSync(saved, text, { mode: 0o600 }); // written before switching: never lost
      const res = await ctx.newSession({
        parentSession: parent,
        withSession: async (c2: any) => {
          await c2.sendUserMessage(text);
        },
      });
      if (res?.cancelled) ctx.ui?.notify?.(`Handoff cancelled; packet kept at ${saved}`, "warning");
    } finally {
      running = false;
      pre = null;
      G.__piHandoffSwitching = false;
    }
  }

  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    asked = 0;
    running = false;
    pre = null;
    G.__piHandoffSwitching = false;
  });

  // Auto: past the soft line, distil in the background while the agent keeps working; when that is ready (or past the
  // hard line), switch at the next turn boundary. No need to wait for an idle moment: injected messages keep coming.
  pi.on("turn_end", async (_e, ctx) => {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return; // print/json runs never hand off
    if (!ctx.sessionManager?.getSessionFile?.() || running) return; // --no-session, or already switching
    const u = ctx.getContextUsage?.();
    if (!u?.tokens) return;
    const soft = u.percent ? Math.min(SOFT, (u.tokens / u.percent) * 70) : SOFT;
    if (u.tokens < soft) return;
    if (!pre) {
      const snapshot: Entry[] = [...ctx.sessionManager.getBranch()];
      const cutoff = snapshot[snapshot.length - 1]?.id ?? "";
      pre = { promise: distill(ctx, "", snapshot), cutoff, started: Date.now() };
      pre.promise.then((r) => { if (pre) pre.result = r; });
      ctx.ui?.notify?.(`Context at ${Math.round(u.tokens / 1000)}k: preparing a handoff in the background`, "info");
      return;
    }
    const hard = u.tokens >= soft + HARD_EXTRA;
    if (pre.result === undefined && !hard) return; // still distilling
    if (Date.now() - asked < 60e3) return;
    asked = Date.now();
    pi.sendUserMessage(`/handoff-auto ${Math.round(u.tokens / 1000)}k`, { deliverAs: "followUp", expandPromptTemplates: true } as any);
  });

  pi.registerCommand("handoff-auto", {
    description: "(internal) automatic handoff",
    handler: async (args, ctx) => doHandoff(ctx, "", `context at ${args.trim() || "the handoff line"}`),
  });

  pi.registerCommand("handoff", {
    description: "Hand this session over to a fresh one now (optionally with a goal for it)",
    handler: async (args, ctx) => doHandoff(ctx, args.trim(), "asked"),
  });

  const findIn = (files: string[], q: string, limit: number) => {
    const out: string[] = [];
    const needle = q.toLowerCase();
    for (const f of files)
      for (const e of readJsonl(f))
        if (e.type === "message" && e.message) {
          const t = textOf(e.message);
          const i = t.toLowerCase().indexOf(needle);
          if (i >= 0) out.push(`[e:${e.id}] ${e.message.role} ${e.timestamp ?? ""} (${path.basename(f)}): …${t.slice(Math.max(0, i - 160), i + 240).replace(/\s+/g, " ")}…`);
          if (out.length >= limit) return out;
        }
    return out;
  };

  pi.registerTool({
    name: "handoff_note",
    label: "Note for later",
    description:
      "Record something the next context window must not lose: a constraint the person set, a discovery, an approach tried and rejected (and why), or unfinished work. Short and specific. Notes ride along in every handoff. " +
      "When unfinished work is finished, end its note: kind done, text = the first words of that note, copied exactly.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("constraint"), Type.Literal("discovery"), Type.Literal("rejected"), Type.Literal("unfinished"), Type.Literal("done")]),
      text: Type.String({ description: "One or two sentences" }),
    }),
    async execute(_id, a) {
      const f = ctxRef?.sessionManager?.getSessionFile?.();
      if (!f) return { content: [{ type: "text", text: "No session file: notes need a saved session." }], details: {} };
      fs.mkdirSync(NOTES, { recursive: true, mode: 0o700 });
      fs.appendFileSync(notesFile(f), JSON.stringify({ at: new Date().toISOString(), kind: a.kind, text: a.text }) + "\n", { mode: 0o600 });
      return { content: [{ type: "text", text: "Noted." }], details: {} };
    },
  });

  pi.registerTool({
    name: "history_search",
    label: "Search earlier sessions",
    description: "Search the transcripts of the sessions this one was handed over from (newest first) for a literal phrase. Returns entry ids to read with history_read.",
    parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number()) }),
    async execute(_id, a) {
      const files = chain(ctxRef?.sessionManager?.getSessionFile?.() ?? "");
      if (!files.length) return { content: [{ type: "text", text: "This session has no earlier sessions." }], details: {} };
      const hits = findIn(files, a.query, Math.min(a.limit ?? 12, 40));
      return { content: [{ type: "text", text: hits.length ? hits.join("\n") : "No match." }], details: {} };
    },
  });

  pi.registerTool({
    name: "history_read",
    label: "Read an earlier entry",
    description: "Read an entry (and its neighbours) from the earlier sessions by its id, e.g. from a [e:id] citation in the handoff.",
    parameters: Type.Object({ id: Type.String(), around: Type.Optional(Type.Number()) }),
    async execute(_id, a) {
      const id = a.id.replace(/^\[?e:/, "").replace(/\]$/, "");
      for (const f of chain(ctxRef?.sessionManager?.getSessionFile?.() ?? "")) {
        const es = readJsonl(f).filter((e) => e.type === "message" && e.message);
        const i = es.findIndex((e) => e.id === id);
        if (i < 0) continue;
        const n = Math.min(a.around ?? 1, 5);
        const text = es
          .slice(Math.max(0, i - n), i + n + 1)
          .map((e) => `[e:${e.id}] ${e.message.role} ${e.timestamp ?? ""}\n${textOf(e.message).slice(0, 4000)}`)
          .join("\n\n---\n\n");
        return { content: [{ type: "text", text }], details: {} };
      }
      return { content: [{ type: "text", text: `No entry ${id} in the earlier sessions.` }], details: {} };
    },
  });
}
