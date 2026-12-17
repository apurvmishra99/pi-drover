// drover health [folder]: one-shot checks of a project's coordinator, agents and routines. No model. Prints one line
// per concern ("OK" when none); exit 1 when there is a concern. Used by the owner's monitoring.
import fs from "node:fs";
import path from "node:path";
import { closedWorktrees, cronMatches, findCoordinator, freeGb, hc, lastWritten, listTasks, liveTerminals, loadProject, loadRoutines, quietLimit, readState, registeredProjects } from "./lib.ts";

export async function health(dirs: string[]) {
  const issues: string[] = [];
  const now = Date.now();
  for (const dir of dirs) {
    const p = loadProject(dir);
    const live = await liveTerminals(p);
    const c = await findCoordinator(p);
    const st = (t: any) => (t ? (typeof t.status === "string" ? t.status : t.status?.state) : undefined);
    if (!c) issues.push(`${p.name}: coordinator not running`);
    else if (c.agent !== "pi") issues.push(`${p.name}: coordinator terminal runs ${c.agent}, not pi`);
    // a running pi keeps the drover code it started with
    const src = path.dirname(new URL(import.meta.url).pathname);
    const code = Math.max(...["extension.ts", "lib.ts", "background.ts", "handoff.ts"].map((f) => fs.statSync(path.join(src, f)).mtimeMs));
    if (c && readState(p).coordinatorSince! < code) issues.push(`${p.name}: coordinator runs older drover code (drover restart when it is idle)`);
    const s = readState(p);
    if (s.coordinatorSession && fs.existsSync(s.coordinatorSession)) {
      const mb = fs.statSync(s.coordinatorSession).size / 2 ** 20;
      if (mb > 60) issues.push(`${p.name}: coordinator session is ${mb.toFixed(0)} MB (rotate)`);
    }
    const stale = closedWorktrees(p);
    if (stale.length) issues.push(`${p.name}: ${stale.length} worktrees of closed tasks (${stale.slice(0, 8).join(", ")}${stale.length > 8 ? ", ..." : ""})`);
    const tasks = listTasks(p);
    for (const t of tasks) {
      const term = t.terminal ? live[t.terminal] : undefined;
      const age = (now - lastWritten(t)) / 60e3;
      if (t.state === "working" && !term) issues.push(`${p.name}: ${t.key} is working but its terminal is gone`);
      if (t.state === "working" && st(term) === "blocked") issues.push(`${p.name}: ${t.key} is blocked on its screen`);
      if (["working", "needs-you"].includes(t.state) && st(term) === "error") issues.push(`${p.name}: ${t.key} stopped with an error: ${(await hc(["get", t.terminal!]).catch(() => ({})))?.status?.msg ?? "?"}`);
      if (t.state === "needs-you" && age > 15) issues.push(`${p.name}: ${t.key} needs attention for ${age.toFixed(0)} min`);
      if (t.state === "finished" && age > 30) issues.push(`${p.name}: ${t.key} finished ${age.toFixed(0)} min ago and is unread/unclosed`);
      if (t.state === "working" && age > quietLimit(p, t)) issues.push(`${p.name}: ${t.key} (${t.role}) has not written to its task file for ${age.toFixed(0)} min`);
    }
    for (const r of loadRoutines(p)) {
      if (r.paused || !r.schedule) continue;
      const last = s.routines[r.name];
      const file = path.join(p.dir, "routines", `${r.name}.md`);
      const since = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0; // schedule times before it existed don't count
      // the newest scheduled minute in the last 26 h: was it run (within 15 min)?
      for (let t = Math.floor(now / 60e3) * 60e3 - 15 * 60e3; t > now - 26 * 3600e3; t -= 60e3) {
        if (cronMatches(r.schedule, new Date(t))) {
          if (t > since && (!last || last < t - 60e3)) issues.push(`${p.name}: routine ${r.name} missed its ${new Date(t).toISOString().slice(11, 16)}Z run`);
          break;
        }
      }
    }
    const inbox = path.join(p.dir, "inbox");
    if (fs.existsSync(inbox))
      for (const f of fs.readdirSync(inbox).filter((f) => f.endsWith(".md")))
        if (now - fs.statSync(path.join(inbox, f)).mtimeMs > 10 * 60e3) issues.push(`${p.name}: inbox message waiting >10 min (${f})`);
    const lock = path.join(p.dir, ".drover", "state.json.lock");
    if (fs.existsSync(lock) && now - fs.statSync(lock).mtimeMs > 60e3) issues.push(`${p.name}: stale state lock`);
  }
  const free = freeGb();
  if (free < 6) issues.push(`host: ${free.toFixed(1)} GB memory available`);
  const load = Number(fs.readFileSync("/proc/loadavg", "utf8").split(" ")[1]);
  if (load > 14) issues.push(`host: 5-min load ${load}`);
  const df = fs.statfsSync?.(process.env.HOME!);
  if (df && (df.bavail * df.bsize) / 2 ** 30 < 15) issues.push(`host: ${((df.bavail * df.bsize) / 2 ** 30).toFixed(0)} GB disk free`);
  console.log(issues.length ? issues.join("\n") : "OK");
  return issues.length ? 1 : 0;
}
