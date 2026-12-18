// drover: shared code for the pi extension (coordinator) and the CLI.
// Node APIs only, so it runs both inside pi and under bun.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME = os.homedir();
export const PATH_ENV = [
  `${HOME}/.local/bin`,
  `${HOME}/.bun/bin`,
  `${HOME}/.nvm/versions/node/v22.19.0/bin`,
  process.env.PATH ?? "/usr/bin:/bin",
].join(":");
export const ENV = { ...process.env, PATH: PATH_ENV };
export const REGISTRY = path.join(HOME, ".config", "drover", "projects.json");

// ---------- project ----------

export type Role = { cmd: string[]; about: string; readOnly?: boolean; quietMin?: number }; // quietMin: see quietLimit
export type Routine = { name: string; every: string; prompt: string }; // inline inbox routines in drover.json
export type Project = {
  dir: string;
  name: string;
  prefix: string;
  repos: Record<string, string>;
  worktrees: string;
  branch: string; // e.g. "agent/{slug}-{key}"
  maxWorkers: number;
  minFreeGb: number;
  coordinator: string[];
  roles: Record<string, Role>;
  routines: Routine[];
  workerNotes: string;
};

const expand = (s: string) => s.replace(/^~(?=\/|$)/, HOME);

export function loadProject(dir: string): Project {
  dir = path.resolve(expand(dir));
  const file = path.join(dir, "drover.json");
  if (!fs.existsSync(file)) throw new Error(`no drover.json in ${dir}`);
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  return {
    dir,
    name: c.name,
    prefix: c.prefix,
    repos: Object.fromEntries(Object.entries(c.repos ?? {}).map(([k, v]) => [k, expand(String(v))])),
    worktrees: expand(c.worktrees ?? `~/.worktrees/${c.name}`),
    branch: c.branch ?? "agent/{slug}-{key}",
    maxWorkers: c.maxWorkers ?? 0, // 0: no count limit, only the memory gate
    minFreeGb: c.minFreeGb ?? 4,
    coordinator: c.coordinator,
    roles: c.roles ?? {},
    routines: c.routines ?? [],
    workerNotes: c.workerNotes ?? "",
  };
}

export function findProject(start: string): Project | null {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, "drover.json"))) return loadProject(d);
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

export function registeredProjects(): string[] {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
  } catch {
    return [];
  }
}

export function register(dir: string) {
  const all = new Set(registeredProjects());
  all.add(path.resolve(dir));
  fs.mkdirSync(path.dirname(REGISTRY), { recursive: true });
  fs.writeFileSync(REGISTRY, JSON.stringify([...all], null, 2) + "\n");
}

// ---------- state (.drover/state.json, not in git) ----------

type State = { next: number; routines: Record<string, number>; seen: Record<string, string>; coordinatorSession?: string; coordinatorSince?: number; herdrLabels?: Record<string, string>; rotate?: { asked: number; ready?: number } };

export function stateFile(p: Project) {
  return path.join(p.dir, ".drover", "state.json");
}

export function readState(p: Project): State {
  try {
    return { next: 1, routines: {}, seen: {}, ...JSON.parse(fs.readFileSync(stateFile(p), "utf8")) };
  } catch {
    return { next: 1, routines: {}, seen: {} };
  }
}

export function writeState(p: Project, s: State) {
  fs.mkdirSync(path.dirname(stateFile(p)), { recursive: true });
  const tmp = stateFile(p) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1) + "\n");
  fs.renameSync(tmp, stateFile(p));
}

// The coordinator (pi) and `drover tick` both change state.json: a lock file keeps their read-modify-writes apart, so
// two tasks never get the same key and neither drops the other's routine clocks or news marks.
function withLock<T>(file: string, fn: () => T): T {
  const lock = file + ".lock";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const until = Date.now() + 10000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 15000) fs.rmSync(lock, { force: true }); // left by a crash
      } catch {}
      if (Date.now() > until) throw new Error(`state is locked (${lock})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function updateState(p: Project, fn: (s: State) => void): State {
  return withLock(stateFile(p), () => {
    const s = readState(p);
    fn(s);
    writeState(p, s);
    return s;
  });
}

// ---------- tasks (tasks/<KEY>.md: front matter, Brief, Log) ----------

export type Task = {
  key: string;
  title: string;
  role: string;
  state: string; // working | needs-you | finished | done | dropped
  repo?: string;
  branch?: string;
  worktree?: string;
  terminal?: string;
  of?: string; // the task a reviewer reviews
  created: string;
  file: string;
  body: string;
};

const FIELDS = ["key", "title", "role", "state", "repo", "branch", "worktree", "terminal", "of", "created"] as const;

export function taskFile(p: Project, key: string) {
  return path.join(p.dir, "tasks", `${key}.md`);
}

export function readTask(p: Project, key: string): Task | null {
  const file = taskFile(p, key.toUpperCase());
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const t: any = { file, body: m ? m[2] : text };
  for (const line of (m ? m[1] : "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) t[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return t as Task;
}

export function writeTask(t: Task) {
  const head = FIELDS.filter((f) => (t as any)[f]).map((f) => `${f}: ${(t as any)[f]}`);
  fs.mkdirSync(path.dirname(t.file), { recursive: true });
  fs.writeFileSync(t.file, `---\n${head.join("\n")}\n---\n${t.body.replace(/^\n+/, "")}`);
}

export function logTask(t: Task, line: string) {
  const stamp = new Date().toISOString().slice(5, 16).replace("T", " ");
  t.body = t.body.replace(/\n*$/, "\n") + `- ${stamp}Z ${line}\n`;
  writeTask(t);
}

// When the task file was last written (ms): by drover's log lines or the agent's own. Not the time in its last log
// line: agents write those too and get the date wrong (R-1207 logged yesterday's date and read as 1438 min quiet).
export function lastWritten(t: Task) {
  return fs.statSync(t.file).mtimeMs;
}

// Minutes a working agent may go without a log line before it is flagged (health) and told to the coordinator once
// (news): its role's quietMin in drover.json, else 180. One-shot reviewers that take minutes deserve a much lower one.
export function quietLimit(p: Project, t: Task) {
  return p.roles[t.role]?.quietMin ?? 180;
}

export function listTasks(p: Project): Task[] {
  const dir = path.join(p.dir, "tasks");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => readTask(p, f.slice(0, -3)))
    .filter((t): t is Task => !!t)
    .sort((a, b) => Number(a.key.split("-")[1]) - Number(b.key.split("-")[1]));
}

export function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "");
}

// ---------- hc ----------

export function hc(args: string[], timeoutMs = 30000): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile("hc", [args[0], "--json", ...args.slice(1)], { env: ENV, timeout: timeoutMs, maxBuffer: 32 << 20 }, (err, out, errOut) => {
      if (err && !out) return reject(new Error((errOut || err.message).trim().split("\n").pop()));
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve(out);
      }
    });
  });
}

export async function liveTerminals(p: Project): Promise<Record<string, any>> {
  const r = await hc(["ls"]);
  const out: Record<string, any> = {};
  for (const t of r.terminals ?? []) out[t.address] = t;
  return out;
}

// A terminal's status word as its program reported it (idle, working, done, blocked, error), undefined if none.
export const statusOf = (term: any): string | undefined => (typeof term?.status === "string" ? term.status : term?.status?.state);

// A routine's last run holds back its next one only while its agent is still at it. The task file can't tell: it says
// working until the coordinator's poll moves it on, which never happens while the coordinator is down (3 Dec), and a
// run that settled done, idle or in error (a provider limit, 4 Dec) is not at it any more.
export async function routineRunning(p: Project, name: string) {
  const live = await liveTerminals(p);
  return listTasks(p).some((t) => t.of === `routine:${name}` && ["working", "needs-you"].includes(t.state) && live[t.terminal!]?.state === "live" &&
    !["done", "idle", "error"].includes(statusOf(live[t.terminal!])!));
}

export function git(cwd: string, args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { env: ENV, encoding: "utf8", timeout: 120000 }).trim();
}

export function freeGb() {
  const m = fs.readFileSync("/proc/meminfo", "utf8").match(/MemAvailable:\s+(\d+)/);
  return m ? Number(m[1]) / 1024 / 1024 : os.freemem() / 2 ** 30;
}

// ---------- inbox (inbox/*.md, delivered to the coordinator, then moved to inbox/.done) ----------

export function say(p: Project, text: string, from = "owner") {
  const dir = path.join(p.dir, "inbox");
  fs.mkdirSync(dir, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, "")}-${slugify(from)}.md`;
  const tmp = path.join(dir, `.${name}.tmp`);
  fs.writeFileSync(tmp, `from: ${from}\n\n${text.trim()}\n`);
  fs.renameSync(tmp, path.join(dir, name));
  return name;
}

// ---------- routines ----------
// routines/<name>.md: front matter `schedule:` (cron, UTC: "*/30 * * * *", "40 8 * * *", "0 3,7 * * 6,0") or
// `at:` (once, "2026-11-27 17:05" UTC). What runs:
//   role:            starts that agent with the body as its brief;
//   check: <cmd>     (with a role) a script runs first, no model: exit non-zero or no output means nothing new, so no
//                    agent starts; otherwise the agent starts with the script's output under the brief;
//   run: <cmd>       (no role) only the script runs; anything it prints goes to the coordinator's inbox (and a
//                    `drover say` inside it is from "routine <name>", printing nothing);
//   neither          the body goes to the coordinator's inbox.
// Scripts run in the project folder through `drover routine-run`, in their own herdr-core terminal, so a slow one
// never holds up the minute timer. drover.json "routines" (name, every, prompt) are inbox routines too.

export type RoutineFile = { name: string; schedule?: string; at?: string; role?: string; check?: string; run?: string; failAfter?: string; wake?: string; title: string; body: string; paused: boolean };

export function loadRoutines(p: Project): RoutineFile[] {
  const out: RoutineFile[] = p.routines.map((r) => ({ name: r.name, schedule: everyToCron(r.every), title: r.name, body: r.prompt, paused: false }));
  const dir = path.join(p.dir, "routines");
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) continue;
    const fm: Record<string, string> = {};
    for (const line of m[1].split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    out.push({ name: f.slice(0, -3), schedule: fm.schedule, at: fm.at, role: fm.role, check: fm.check, run: fm.run, failAfter: fm.failAfter, wake: fm.wake, title: fm.title ?? f.slice(0, -3), body: m[2].trim(), paused: fm.paused === "true" });
  }
  return out;
}

function everyToCron(every: string) {
  const iv = every.match(/^(\d+)\s*(m|h)$/);
  if (iv) return iv[2] === "m" ? `*/${iv[1]} * * * *` : `0 */${iv[1]} * * *`;
  const daily = every.match(/^daily\s+(\d\d?):(\d\d)$/);
  if (daily) return `${Number(daily[2])} ${Number(daily[1])} * * *`;
  return every; // already cron
}

function field(spec: string, v: number, min: number, max: number): boolean {
  return spec.split(",").some((part) => {
    const [range, stepS] = part.split("/");
    const step = stepS ? Number(stepS) : 1;
    let [lo, hi] = range === "*" ? [min, max] : range.split("-").map(Number);
    if (hi === undefined) hi = stepS ? max : lo;
    return v >= lo && v <= hi && (v - lo) % step === 0;
  });
}

export function cronMatches(cron: string, d: Date): boolean {
  const [mi, h, dom, mon, dow] = cron.trim().split(/\s+/);
  const wd = d.getUTCDay();
  return (
    field(mi, d.getUTCMinutes(), 0, 59) &&
    field(h, d.getUTCHours(), 0, 23) &&
    field(dom, d.getUTCDate(), 1, 31) &&
    field(mon, d.getUTCMonth() + 1, 1, 12) &&
    (field(dow, wd, 0, 7) || (wd === 0 && field(dow, 7, 0, 7)))
  );
}

// Due now: the schedule matches this minute (or a minute missed since the last run, up to 10 minutes back).
export function routineDue(r: RoutineFile, last: number | undefined, now = Date.now()): boolean {
  if (r.paused) return false;
  if (r.at) {
    const t = Date.parse(r.at.replace(" ", "T") + ":00Z");
    // a run before this date (a routine re-dated for a new shift) doesn't count: only a run at or after it does
    return (!last || last < t) && now >= t && now - t < 86400e3;
  }
  if (!r.schedule) return false;
  const minute = Math.floor(now / 60e3) * 60e3;
  for (let t = minute; t > minute - 10 * 60e3; t -= 60e3) {
    if (last !== undefined && t <= last) break;
    if (cronMatches(r.schedule, new Date(t))) return true;
  }
  return false;
}

// ---------- spawning (shared by the coordinator's drover_spawn and `drover spawn` / routines) ----------

export type SpawnArgs = { role: string; title: string; brief: string; repo?: string; of?: string; routine?: string };

// A fresh worktree and branch from origin/main for a task.
function newWorktree(p: Project, repoName: string, key: string, title: string) {
  const repo = p.repos[repoName];
  if (!repo) throw new Error(`no repo "${repoName}" (repos: ${Object.keys(p.repos).join(", ")})`);
  const branch = p.branch.replace("{slug}", slugify(title)).replace("{key}", key);
  const worktree = path.join(p.worktrees, key);
  git(repo, ["fetch", "-q", "origin", "main"]);
  git(repo, ["worktree", "add", "-q", "-b", branch, worktree, "origin/main"]);
  return { repo: repoName, branch, worktree };
}

// Give a task started without a repo its own worktree (it turned out to need one), and tell its agent if it runs.
export async function giveWorktree(p: Project, key: string, repo: string): Promise<string> {
  const t = readTask(p, key);
  if (!t) throw new Error(`no task ${key}`);
  if (t.worktree) throw new Error(`${t.key} already works in ${t.worktree}`);
  Object.assign(t, newWorktree(p, repo, t.key, t.title));
  logTask(t, `given worktree ${t.worktree} on ${t.branch}`);
  const msg = `You now have your own worktree: ${t.worktree} (${repo}, branch ${t.branch}, from origin/main). Work there from now on.`;
  const live = await liveTerminals(p);
  if (!t.terminal || live[t.terminal]?.state !== "live") return `${t.key} has worktree ${t.worktree} on ${t.branch}; its agent isn't running, so it wasn't told.`;
  await hc(["send", t.terminal, msg], 120000);
  return `${t.key} told: ${msg}`;
}

export async function spawnTask(p: Project, a: SpawnArgs, parent?: string): Promise<Task> {
  const role = p.roles[a.role];
  if (!role) throw new Error(`no role "${a.role}" (roles: ${Object.keys(p.roles).join(", ")})`);
  const live = listTasks(p).filter((t) => t.state === "working").length;
  if (p.maxWorkers > 0 && live >= p.maxWorkers) throw new Error(`${live} agents are working (limit ${p.maxWorkers}); close or wait for one`);
  const free = freeGb();
  if (free < p.minFreeGb) throw new Error(`${free.toFixed(1)} GB free (need ${p.minFreeGb}); wait or stop an agent`);
  const n = updateState(p, (s) => void s.next++).next - 1;
  const key = `${p.prefix}-${n}`;
  const t: Task = { key, title: a.title, role: a.role, state: "working", created: new Date().toISOString().slice(0, 16) + "Z", file: taskFile(p, key), body: "" };
  if (a.routine) t.of = `routine:${a.routine}`;
  let cwd = p.dir;
  if (a.of) {
    const base = readTask(p, a.of);
    if (!base) throw new Error(`no task ${a.of}`);
    cwd = base.worktree ?? p.dir;
    Object.assign(t, { of: base.key, repo: base.repo, branch: base.branch, worktree: base.worktree });
  } else if (a.repo) {
    Object.assign(t, newWorktree(p, a.repo, key, a.title));
    cwd = t.worktree!;
  }
  t.body = `## Brief\n\n${a.brief.trim()}\n\n## Log\n`;
  writeTask(t);
  const prompt =
    `You are the ${a.role} on task ${key} of project ${p.name}. Your brief is ${t.file}; read it first. ` +
    `The project's rules are in ${p.dir}/AGENTS.md (the parts for agents apply to you). ` +
    (t.branch && !role.readOnly ? `Work in ${cwd} on branch ${t.branch}; commit as you go. ` : `Work in ${cwd}. `) +
    (role.readOnly ? "You are read-only: change nothing, report findings with a level (blocker, major, minor). " : "") +
    `${p.workerNotes} When you are done, end with a short report: what you did, how you checked it, links, open questions. ` +
    `To check something later (a load, a deploy, a set time), never sleep or poll: run \`drover at ${key} HH:MM "what to check"\` (UTC), say so, and end your turn; drover wakes you in this session then. ` +
    "Leave the front matter of your task file alone (drover keeps it): your last message is your report. " +
    "A line you add to its Log starts with the output of `date -u '+%m-%d %H:%MZ'`, run as you write the line (never a time from memory).";
  let cmd = role.cmd.map((x) => (x === "{prompt}" ? prompt : x.replace(/^~(?=\/)/, HOME)));
  // pi agents keep their sessions apart from the coordinator's (same folder otherwise: they would mix).
  if (cmd[0] === "pi" && !cmd.includes("--no-session") && !cmd.includes("--session-dir"))
    cmd = ["pi", "--session-dir", path.join(p.dir, ".drover", "sessions"), ...cmd.slice(1)];
  // pi titles its terminal "π - <session name>" (else the folder): name it after the task, so the Herdr tab bar and
  // agent list say what each agent is doing.
  if (cmd[0] === "pi" && !cmd.includes("--name") && !cmd.includes("-n")) cmd = ["pi", "--name", `${key} ${a.title}`.slice(0, 60), ...cmd.slice(1)];
  const argv = ["env", `PATH=${PATH_ENV}`, ...cmd];
  try {
    const r = await hc([
      "run", "--bg", "--no-notify", "--outlive-parent", "--name", `${key.toLowerCase()}-${slugify(a.title)}`.slice(0, 32).replace(/-$/, ""), "--cwd", cwd,
      ...(parent ? ["--parent", parent] : ["--no-parent"]),
      "--label", `drover.project=${p.name}`, "--label", `drover.task=${key}`, "--label", `drover.role=${a.role}`,
      ...herdrPlacement(p, t, a),
      "--", ...argv,
    ]);
    t.terminal = r.address;
  } catch (e: any) {
    t.state = "dropped";
    logTask(t, `failed to start: ${e.message}`);
    throw e;
  }
  logTask(t, `started ${a.role} in ${t.terminal}${t.branch ? ` on ${t.branch}` : ""}`);
  return t;
}

// A task's own session: the newest one whose first prompt says it is this task's agent. pi agents keep theirs in the
// project's .drover/sessions; a claude -p agent's is its Claude Code transcript (#25, #33).
export function taskSession(p: Project, t: Task): string | undefined {
  const claude = path.join(HOME, ".claude", "projects");
  const dirs = [path.join(p.dir, ".drover", "sessions"), ...(fs.existsSync(claude) ? fs.readdirSync(claude).map((d) => path.join(claude, d)) : [])]
    .filter((d) => fs.existsSync(d) && fs.statSync(d).isDirectory());
  const mark = `on task ${t.key} of project ${p.name}.`;
  const head = (f: string) => {
    const fd = fs.openSync(f, "r");
    try {
      const b = Buffer.alloc(1 << 20); // the first prompt comes after the session header (about 90 KB in)
      return b.toString("utf8", 0, fs.readSync(fd, b, 0, b.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  };
  const since = Date.parse(t.created) || 0; // older sessions can't be this task's
  return dirs.flatMap((dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)))
    .map((f) => [f, fs.statSync(f).mtimeMs] as const).filter(([, m]) => m >= since).sort((a, b) => b[1] - a[1])
    .map(([f]) => f).find((f) => head(f).includes(mark));
}

// The text of the last assistant message in a pi session (an agent's report), "" if it has none.
export function lastReply(session: string): string {
  const lines = fs.readFileSync(session, "utf8").trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let m;
    try {
      m = JSON.parse(lines[i]).message;
    } catch {
      continue; // a line still being written
    }
    if (m?.role === "assistant") return (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
  }
  return "";
}

// What a pi session cost, for a task's log: "57 steps, 4.6M tokens read, 25 min" (steps are assistant messages,
// tokens read are input plus cache reads, minutes from its first entry to its last).
export function sessionCost(session: string): string {
  let steps = 0, read = 0, first = 0, last = 0;
  const seen = new Set<string>(); // Claude Code writes one line per content block of a message, each with its usage
  for (const line of fs.readFileSync(session, "utf8").split("\n")) {
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(d.timestamp);
    if (at) [first, last] = [first || at, at];
    const m = d.message;
    if (m?.role !== "assistant" || (m.id && seen.has(m.id))) continue;
    if (m.id) seen.add(m.id);
    const u = m.usage ?? {};
    [steps, read] = [steps + 1, read + (u.input ?? u.input_tokens ?? 0) + (u.cacheRead ?? u.cache_read_input_tokens ?? 0)];
  }
  return `${steps} steps, ${(read / 1e6).toFixed(1)}M tokens read, ${Math.round((last - first) / 60e3)} min`;
}

// Wake a task's agent with a message (PR comments, CI): passed to a newer task working in its worktree if there is one;
// else typed into its terminal if it is still running; otherwise its
// own pi session is resumed (so it remembers the work) in its worktree, or in a fresh one from origin/main on a new
// branch if the worktree is gone. The task is working again, so its next finish is news for the coordinator.
export async function wakeTask(p: Project, key: string, message: string): Promise<string> {
  const t = readTask(p, key);
  if (!t) throw new Error(`no task ${key}`);
  const role = p.roles[t.role];
  if (!role || role.readOnly || t.of?.startsWith("routine:")) throw new Error(`${key} is a ${t.role}${t.of ? ` (${t.of})` : ""}: it can't be woken`);
  const live = await liveTerminals(p);
  // One writer per worktree: if a newer task's agent is live in this worktree (a follow-up started with of=KEY), the
  // message goes to it, since waking this one would put two writers in one folder.
  const holder = t.worktree
    ? listTasks(p).filter((o) => o.worktree === t.worktree && o.terminal && live[o.terminal]?.state === "live" && !p.roles[o.role]?.readOnly && !o.of?.startsWith("routine:")).pop()
    : undefined;
  if (holder && holder.key !== t.key) {
    await hc(["send", holder.terminal!, `For ${key}, whose worktree you hold: ${message}`], 120000);
    updateState(p, (s) => void delete s.seen[holder.key]);
    holder.state = "working";
    logTask(holder, `woken for ${key}: ${message.split("\n")[0].slice(0, 120)}`);
    logTask(t, `wake passed to ${holder.key}, which holds the worktree`);
    return `sent to ${holder.key} (${holder.terminal}), which holds ${key}'s worktree`;
  }
  updateState(p, (s) => void delete s.seen[key]); // its next finish is news again
  if (t.terminal && live[t.terminal]?.state === "live") {
    await hc(["send", t.terminal, message], 120000);
    t.state = "working";
    logTask(t, `woken: ${message.split("\n")[0].slice(0, 120)}`);
    return `sent to ${key} (${t.terminal})`;
  }
  const free = freeGb();
  if (free < p.minFreeGb) throw new Error(`${free.toFixed(1)} GB free (need ${p.minFreeGb}); wait or stop an agent`);
  let cwd = t.worktree && fs.existsSync(t.worktree) ? t.worktree : p.dir;
  let fresh = "";
  if (t.repo && t.worktree && !fs.existsSync(t.worktree) && p.repos[t.repo]) {
    const repo = p.repos[t.repo];
    git(repo, ["fetch", "-q", "origin", "main"]);
    let branch = `${t.branch}-2`;
    for (let i = 3; git(repo, ["branch", "--list", branch]).trim(); i++) branch = `${t.branch}-${i}`;
    git(repo, ["worktree", "add", "-q", "-b", branch, t.worktree, "origin/main"]);
    cwd = t.worktree;
    fresh = `Your old worktree was gone: ${cwd} is a fresh one from origin/main on branch ${branch}. `;
    t.branch = branch;
  }
  const dir = path.join(p.dir, ".drover", "sessions");
  const session = taskSession(p, t);
  const prompt = (session ? "" : `You are the ${t.role} on task ${key} of project ${p.name}. Your brief is ${t.file}; read it first. The project's rules are in ${p.dir}/AGENTS.md. `) +
    `${fresh}${message}`;
  let cmd = role.cmd.map((x) => (x === "{prompt}" ? prompt : x.replace(/^~(?=\/)/, HOME)));
  if (cmd[0] !== "pi") throw new Error(`${key}'s role ${t.role} is not pi: wake it by hand`);
  cmd = ["pi", "--session-dir", dir, "--name", `${key} ${t.title}`.slice(0, 60), ...(session ? ["--session", session] : []), ...cmd.slice(1)];
  const a: SpawnArgs = { role: t.role, title: t.title, brief: "", of: t.of };
  const r = await hc([
    "run", "--bg", "--no-notify", "--outlive-parent", "--name", `${key.toLowerCase()}-${slugify(t.title)}`.slice(0, 32).replace(/-$/, ""), "--cwd", cwd,
    "--no-parent", "--label", `drover.project=${p.name}`, "--label", `drover.task=${key}`, "--label", `drover.role=${t.role}`,
    ...herdrPlacement(p, t, a), "--", "env", `PATH=${PATH_ENV}`, ...cmd,
  ]);
  t.terminal = r.address;
  t.state = "working";
  logTask(t, `woken in ${t.terminal}${session ? " (its own session)" : " (no session found: fresh)"}: ${message.split("\n")[0].slice(0, 120)}`);
  return `woke ${key} in ${t.terminal}`;
}

// ---------- the coordinator ----------

export async function findCoordinator(p: Project) {
  const live = await liveTerminals(p);
  return Object.values(live).find((t: any) => t.state === "live" && t.name === `${p.name}-coordinator`) as any;
}

// Start the coordinator: pi in the project folder, continuing its last session (`pi -c`), with the drover extension.
export async function startCoordinator(p: Project, extension: string) {
  // Resume the coordinator's own session (recorded by the extension), never "the newest session in this folder":
  // agents run pi here too, and `pi -c` once resumed a routine's session instead.
  const own = readState(p).coordinatorSession;
  const session = own && fs.existsSync(own) ? ["--session", own] : [];
  // The coordinator also loads pi-background: a command still running after 20 s moves to the background and reports
  // back as a message, so the owner's conversation is never held by a wait loop.
  const bg = path.join(path.dirname(extension), "background.ts");
  const ho = path.join(path.dirname(extension), "handoff.ts"); // hands off to a fresh session at 450k
  const argv = ["env", `PATH=${PATH_ENV}`, ...p.coordinator.map((x) => x.replace(/^~(?=\/)/, HOME)), ...session, "-e", extension, "-e", bg, "-e", ho];
  const r = await hc([
    "run", "--bg", "--keep", "--no-parent", "--name", `${p.name}-coordinator`, "--cwd", p.dir,
    "--label", `drover.project=${p.name}`, "--label", "drover.role=coordinator", "--", ...argv,
  ]);
  // Keep it where the owner put it in the Herdr app (its space and tab labels), across restarts and rotations.
  const herdr = readState(p).herdrLabels ?? {};
  const labels = Object.entries(herdr).map(([k, v]) => `${k}=${v}`);
  if (labels.length) await hc(["label", r.address, ...labels]).catch(() => {});
  return r.address as string;
}

// Remember the coordinator's Herdr placement before it is replaced.
export function rememberPlacement(p: Project, labels: Record<string, string> | undefined) {
  const herdr = Object.fromEntries(Object.entries(labels ?? {}).filter(([k]) => k === "where" || k === "herdr.space" || k === "herdr.tab"));
  if (Object.keys(herdr).length) updateState(p, (s) => void (s.herdrLabels = herdr));
}

// Where an agent shows in the Herdr app: the coordinator's space, a tab per task (a reviewer joins the tab of the task
// it reviews; routine runs share one "routines" tab). A tab label the app hasn't seen makes it open that tab.
function herdrPlacement(p: Project, t: Task, a: SpawnArgs): string[] {
  const space = readState(p).herdrLabels?.["herdr.space"];
  if (!space) return [];
  const group = a.routine ? "routines" : (a.of && !a.routine ? readTask(p, a.of)?.key : undefined) ?? t.key;
  const tab = `tbdrover${p.name}${group}`.toLowerCase().replace(/[^a-z0-9]/g, "");
  return ["--label", `herdr.space=${space}`, "--label", `herdr.tab=${tab}`, "--label", `where=${p.name} / ${group}`];
}

// A session's handoff_note entries. The path rule is handoff.ts's notesFile (that extension stands alone, so it is
// repeated here): ~/.pi/handoff/notes/<session path, non-word characters as _, last 120>.jsonl
export function handoffNotes(session: string): { at: string; kind: string; text: string }[] {
  const f = path.join(HOME, ".pi", "handoff", "notes", session.replace(/[^\w.-]/g, "_").slice(-120) + ".jsonl");
  if (!fs.existsSync(f)) return [];
  const ns = fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // a "done" note ends the earlier notes whose text starts with its text (#32), as in handoff.ts notesOf
  const ends = ns.filter((n) => n.kind === "done").map((n) => String(n.text).trim()).filter((e) => e.length >= 8);
  return ns.filter((n) => n.kind !== "done" && !ends.some((e) => String(n.text).trim().startsWith(e)));
}

// Worktrees still on disk whose task is closed (done or dropped) or unknown (#29): a builder closed while its PR was open
// keeps its worktree for comment wakes, and nothing brings it back up once the PR merges. Each costs 1 to 3 GB.
export function closedWorktrees(p: Project): string[] {
  if (!fs.existsSync(p.worktrees)) return [];
  // a follow-up task may work on in a closed task's worktree (R-2114 in R-2087's): that one is still in use
  const inUse = new Set(listTasks(p).filter((t) => !["done", "dropped"].includes(t.state) && t.worktree).map((t) => path.resolve(t.worktree!)));
  return fs.readdirSync(p.worktrees).filter((k) => fs.statSync(path.join(p.worktrees, k)).isDirectory())
    .filter((k) => !inUse.has(path.resolve(p.worktrees, k)))
    .filter((k) => { const t = readTask(p, k); return !t || ["done", "dropped"].includes(t.state); }).sort();
}

// The text of the last user message in a session ("" if none or no session).
export function lastUserText(session: string): string {
  if (!session || !fs.existsSync(session)) return "";
  const lines = fs.readFileSync(session, "utf8").trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let m;
    try {
      m = JSON.parse(lines[i]).message;
    } catch {
      continue;
    }
    if (m?.role !== "user") continue;
    const c = m.content;
    return (typeof c === "string" ? c : (c ?? []).filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n")).trim();
  }
  return "";
}

// A one-off timer (routines/at-*.md): at that minute drover tick puts its text in the coordinator's inbox, or, with
// wake, sends it to that task's agent (resuming its session) so a worker can check something later without waiting.
// when: HH:MM (the next one) or YYYY-MM-DD HH:MM, UTC. Returns the file name, or throws with the reason.
export function setTimer(p: Project, when: string, text: string, wake?: string): string {
  const short = /^\d\d?:\d\d$/.test(when.trim());
  let at = short ? `${new Date().toISOString().slice(0, 10)} ${when.trim().padStart(5, "0")}` : when.trim();
  let t = Date.parse(at.replace(" ", "T") + ":00Z");
  if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(at) || isNaN(t)) throw new Error("when is HH:MM or YYYY-MM-DD HH:MM (UTC)");
  if (short && t + 60e3 <= Date.now()) at = new Date((t += 86400e3)).toISOString().slice(0, 16).replace("T", " ");
  if (t + 60e3 <= Date.now()) throw new Error(`${at}Z has passed`);
  const name = `at-${at.replace(/\D/g, "")}-${slugify((wake ? wake + " " : "") + text).slice(0, 30)}`.replace(/-$/, "");
  fs.mkdirSync(path.join(p.dir, "routines"), { recursive: true });
  fs.writeFileSync(path.join(p.dir, "routines", `${name}.md`), `---\nat: ${at}\n${wake ? `wake: ${wake}\n` : ""}---\n${text.trim()}\n`);
  return `${name}.md (at ${at}Z)`;
}
