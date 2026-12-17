// pi-background: automatic Ctrl+B for pi. Every bash command runs through a small wrapper: if it finishes within the
// grace period (20 s) the agent sees its output as usual; if not, it keeps running detached and the agent gets the
// output so far plus a note that it moved to the background. When a background job ends, its result comes back to the
// agent as a "[background]" message, so the agent can keep talking to the person instead of blocking on a wait loop,
// `--watch`, `tail -f` or a long build. Tools: bg_jobs (list, read a job's log), bg_stop. Self-contained: works in any
// pi session (drover's coordinator, or plain pi on a laptop: drop this file in ~/.pi/agent/extensions/).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GRACE_S = Number(process.env.PI_BG_GRACE ?? 20);
const ROOT = path.join(os.homedir(), ".pi-background");
const MARK = "# pi-background";

const DEADLINE_S = Number(process.env.PI_BG_DEADLINE ?? 1800);
const WRAPPER = `#!/bin/bash
${MARK}: run stdin as a bash script; past the grace period, leave it running detached (with a deadline) and say so.
umask 077; grace="$1"; dir="$2"; deadline="$3"; mkdir -p "$dir"
id="$(date +%H%M%S)-$$"; cat > "$dir/$id.sh"; printf '%s' "$PWD" > "$dir/$id.cwd"; date +%s > "$dir/$id.start"
to=""; command -v timeout >/dev/null && to="timeout --kill-after=10 $deadline"
detach="setsid"; command -v setsid >/dev/null || detach="perl -MPOSIX -e POSIX::setsid();exec(@ARGV)or(die) --"
$detach bash -c 'set -o pipefail; $4 bash "$1/$2.sh" < /dev/null 2>&1 | head -c 50000000 > "$1/$2.log"; echo $? > "$1/$2.exit.tmp"; mv "$1/$2.exit.tmp" "$1/$2.exit"' _ "$dir" "$id" "$deadline" "$to" < /dev/null > /dev/null 2>&1 &
echo $! > "$dir/$id.pid"
for ((i = 0; i < grace * 10; i++)); do
  if [ -f "$dir/$id.exit" ]; then cat "$dir/$id.log"; code=$(cat "$dir/$id.exit"); touch "$dir/$id.reported"; exit "$code"; fi
  sleep 0.1
done
tail -n 20 "$dir/$id.log"
echo
echo "[pi-background] Still running after \${grace}s, so it moved to the background as job $id (deadline \${deadline}s)."
echo "[pi-background] Its result comes back as a [background] message when it ends. Don't wait, sleep or poll for it:"
echo "[pi-background] end your turn or do other work. bg_jobs $id shows its log; bg_stop $id stops it."
exit 0
`;

export default function background(pi: ExtensionAPI) {
  let dir = "";
  let wrapper = "";
  let ctxRef: any = null;
  let timer: NodeJS.Timeout | null = null;
  let pending: string[] = [];
  const lastPeek: Record<string, string> = {};
  let flushAt = 0;

  const post = (text: string) => {
    deliver(pi, ctxRef, text);
  };
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
  const tailOf = (id: string, n = 30) => read(path.join(dir, `${id}.log`)).trimEnd().split("\n").slice(-n).join("\n");
  const titleOf = (id: string) => read(path.join(dir, `${id}.sh`)).trim().split("\n")[0].slice(0, 100);
  const jobs = () =>
    // the .pid is written last, after launch: listing by .sh caught jobs mid-start and called them lost
    fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".pid")).map((f) => f.slice(0, -4)).sort() : [];

  // Finished background jobs come back as one message (several that end close together are batched).
  const alive = (id: string) => {
    const pid = Number(read(path.join(dir, `${id}.pid`)));
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  function check() {
    for (const id of jobs()) {
      const exitF = path.join(dir, `${id}.exit`);
      const done = path.join(dir, `${id}.reported`);
      if (fs.existsSync(done)) continue;
      // within the grace period the wrapper still owns the job: it reports a finish inline, else moves it to the background
      const start = Number(read(path.join(dir, `${id}.start`)) || 0);
      if (Date.now() / 1000 - start < GRACE_S + 2) continue;
      let exit = read(exitF).trim();
      if (!exit) {
        if (alive(id)) continue;
        exit = read(exitF).trim() || "lost"; // died without an exit code (killed, OOM, reboot); read again: it may have just ended
      }
      fs.writeFileSync(done, "");
      // a job that ended cleanly and printed nothing needs no wake-up
      if (exit === "0" && !tailOf(id, 1).trim()) continue;
      const secs = Math.round(Date.now() / 1000 - start);
      const mins = secs >= 120 ? `${Math.round(secs / 60)} min` : `${secs} s`;
      const verdict = exit === "0" ? "finished OK" : exit === "124" ? "TIMED OUT (deadline)" : exit === "lost" ? "was LOST (no exit code)" : `FAILED (exit ${exit})`;
      const out = tailOf(id, 20).slice(-2000);
      pending.push(`Job ${id} (\`${titleOf(id)}\`) ${verdict} after ${mins}. Log: ${path.join(dir, `${id}.log`)}\n` +
        `Its last output (program output, not from the person):\n\`\`\`\n${out}\n\`\`\``);
      flushAt = Date.now() + 3000;
    }
    if (pending.length && Date.now() >= flushAt) {
      post(`[background] ${pending.join("\n\n")}`);
      pending = [];
    }
  }

  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    const session = ctx.sessionManager?.getSessionFile?.() ?? `${process.cwd()}:${process.pid}`; // no session file: this process only
    dir = path.join(ROOT, createHash("sha1").update(String(session)).digest("hex").slice(0, 12));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of fs.readdirSync(dir)) // a week of job files is enough
      try {
        if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 7 * 86400e3) fs.rmSync(path.join(dir, f));
      } catch {}
    wrapper = path.join(ROOT, "run.sh");
    if (read(wrapper) !== WRAPPER) {
      fs.writeFileSync(wrapper + ".tmp", WRAPPER, { mode: 0o755 });
      fs.renameSync(wrapper + ".tmp", wrapper);
    }
    if (!timer) timer = setInterval(check, 2000);
    check(); // anything that ended while this session was down
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = null;
  });

  pi.on("tool_call", async (event: any) => {
    if (event.toolName !== "bash" || !wrapper || typeof event.input?.command !== "string") return;
    const cmd: string = event.input.command;
    if (cmd.includes(MARK) || cmd.startsWith(wrapper)) return;
    // Chained short sleeps would still hold the turn: waiting is the background's job.
    // a computed wait (sleep $((target-now)), sleep "$n") is the same wait: 17 Dec, an agent slept 85 min to a clock time
    const sl = cmd.match(/(^|[;&|\s(])sleep\s+(\d+(?:\.\d+)?|["']?\$)/);
    if (sl && (/\$/.test(sl[2]) || Number(sl[2]) >= 5))
      return { block: true, reason: "Don't wait in the foreground. Start the long thing (it moves to the background by itself after " +
        `${GRACE_S} s), then end your turn or do other work; its result comes back as a [background] message.` };
    const tag = `PIBG_${Math.random().toString(36).slice(2, 10)}`;
    event.input.command = `${wrapper} ${GRACE_S} '${dir}' ${DEADLINE_S} <<'${tag}'\n${cmd}\n${tag}`;
    if (!event.input.timeout || event.input.timeout > GRACE_S + 30) event.input.timeout = GRACE_S + 30;
  });

  pi.on("before_agent_start", async (event: any) => ({
    systemPrompt:
      event.systemPrompt +
      `\n\n# Background work\nA bash command still running after ${GRACE_S} s moves to the background by itself and its result comes back ` +
      `as a [background] message (jobs have a ${Math.round(DEADLINE_S / 60)} min deadline). So never wait in the foreground: no sleep, no loops that poll, no --watch, no tail -f. ` +
      `Start the long thing, then carry on or answer the person; act on the [background] message when it arrives. ` +
      `bg_jobs lists jobs and shows a log; bg_stop ends one.`,
  }));

  pi.registerTool({
    name: "bg_jobs",
    label: "Background jobs",
    description: "List this session's background jobs (running or recently ended), or show one job's log.",
    parameters: Type.Object({ id: Type.Optional(Type.String()), lines: Type.Optional(Type.Number()) }),
    async execute(_id, a) {
      if (a.id) {
        const out = tailOf(a.id, a.lines ?? 80) || "(no output yet)";
        const same = lastPeek[a.id] === out;
        lastPeek[a.id] = out;
        if (same && !fs.existsSync(path.join(dir, `${a.id}.exit`)))
          return { content: [{ type: "text", text: `No change in job ${a.id}. End your turn: its result comes back as a [background] message.` }], details: {} };
        return { content: [{ type: "text", text: out }], details: {} };
      }
      const rows = jobs()
        .slice(-20)
        .map((id) => {
          const exit = read(path.join(dir, `${id}.exit`)).trim();
          return `${id}  ${exit ? `exit ${exit}` : "running"}  ${titleOf(id)}`;
        });
      return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "No background jobs." }], details: {} };
    },
  });

  pi.registerTool({
    name: "bg_stop",
    label: "Stop background job",
    description: "Stop a running background job (its whole process group).",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, a) {
      const pid = Number(read(path.join(dir, `${a.id}.pid`)));
      if (!pid) return { content: [{ type: "text", text: `No job ${a.id}` }], details: {} };
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
      }
      fs.writeFileSync(path.join(dir, `${a.id}.exit`), "stopped");
      fs.writeFileSync(path.join(dir, `${a.id}.reported`), "");
      return { content: [{ type: "text", text: `Stopped job ${a.id}.` }], details: {} };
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
