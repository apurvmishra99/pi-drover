#!/usr/bin/env bun
import { createHash } from "node:crypto";
// drover CLI: start a project's coordinator, talk to it, run routines, list tasks.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HOME, closedWorktrees, findCoordinator, handoffNotes, rememberPlacement, findProject, giveWorktree, hc, listTasks, liveTerminals, loadProject, loadRoutines, readState, readTask, register, setTimer, registeredProjects, routineDue, routineRunning, say, spawnTask, startCoordinator, updateState, wakeTask } from "./lib.ts";

const EXT = path.join(path.dirname(new URL(import.meta.url).pathname), "extension.ts");
const BIN = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "drover");
const argv = process.argv.slice(2);
// --help anywhere prints the usage: a command like restart must never run when someone only asked what it does
const [cmd, ...rest] = argv.some((a) => /^-(h|-help)$/.test(a)) ? ["help"] : argv;

function project(dirArg?: string) {
  const p = dirArg && fs.existsSync(path.join(dirArg, "drover.json")) ? loadProject(dirArg) : findProject(process.cwd());
  if (!p) throw new Error("not in a drover project (no drover.json here or above); pass its folder");
  return p;
}

const coordinator = findCoordinator;

async function main() {
  switch (cmd) {
    case "up": {
      // Start the coordinator, or say where it already runs. It resumes its own recorded session.
      const p = project(rest[0]);
      register(p.dir);
      const c = await coordinator(p);
      if (c) return console.log(`${p.name} coordinator is running in ${c.address}`);
      return console.log(`${p.name} coordinator started in ${await startCoordinator(p, EXT)}`);
    }
    case "restart": {
      // Load updated drover code: a running pi keeps the code it started with. Only when idle (a restart mid-turn would
      // cut the turn); it resumes its own session, so nothing is lost.
      const p = project(rest[0]);
      const c = await coordinator(p);
      if (!c) return console.log(`${p.name} coordinator is not running; drover up starts it`);
      const st = c.status?.state ?? c.status;
      if (!["done", "idle"].includes(st)) {
        process.exitCode = 1;
        return console.log(`${p.name} coordinator is ${st}: try again when it is idle`);
      }
      rememberPlacement(p, (await hc(["get", c.address]).catch(() => ({})))?.labels);
      await hc(["kill", c.address]).catch(() => {});
      await hc(["rm", c.address]).catch(() => {});
      return console.log(`${p.name} coordinator restarted in ${await startCoordinator(p, EXT)}, in its own session`);
    }
    case "say": {
      // drover say [folder] "message" [--from name]
      // inside a routine's script (DROVER_ROUTINE, set by routine-run) a message is the routine's, not the owner's
      const routine = process.env.DROVER_ROUTINE;
      const from = rest.includes("--from") ? rest.splice(rest.indexOf("--from"), 2)[1] : routine ? `routine ${routine}` : "owner";
      const hasFolder = rest.length > 0 && fs.existsSync(path.join(rest[0], "drover.json"));
      const p = project(hasFolder ? rest.shift() : undefined);
      const msg = rest.length ? rest.join(" ") : fs.readFileSync(0, "utf8");
      const file = say(p, msg, from);
      if (!routine) console.log(`queued for ${p.name}: ${file}`); // a routine's stdout is itself a message: print nothing
      return;
    }
    case "at": {
      // drover at [folder] KEY WHEN "text": wake task KEY's agent at WHEN (UTC HH:MM or YYYY-MM-DD HH:MM) with text
      const hasFolder = rest.length > 3 && fs.existsSync(path.join(rest[0], "drover.json"));
      const p = project(hasFolder ? rest.shift() : undefined);
      const [key, when, ...words] = rest;
      if (!key || !when || !words.length) throw new Error('usage: drover at [folder] KEY HH:MM "what to check"');
      if (!readTask(p, key.toUpperCase())) throw new Error(`no task ${key}`);
      return console.log(`Set: routines/${setTimer(p, when, words.join(" "), key.toUpperCase())}; ${key.toUpperCase()} is woken in its own session then.`);
    }
    case "wake": {
      // drover wake [folder] KEY "message": tell a task's agent, resuming its own session if it has stopped
      const hasFolder = rest.length > 0 && fs.existsSync(path.join(rest[0], "drover.json"));
      const p = project(hasFolder ? rest.shift() : undefined);
      const key = rest.shift();
      if (!key) throw new Error('usage: drover wake [folder] KEY "message"');
      const msg = rest.length ? rest.join(" ") : fs.readFileSync(0, "utf8");
      return console.log(await wakeTask(p, key.toUpperCase(), msg));
    }
    case "worktree": {
      // drover worktree [folder] KEY REPO: give a task started without a repo its own worktree and branch
      const hasFolder = rest.length > 2 && fs.existsSync(path.join(rest[0], "drover.json"));
      const p = project(hasFolder ? rest.shift() : undefined);
      if (rest.length !== 2) throw new Error("usage: drover worktree [folder] KEY REPO");
      return console.log(await giveWorktree(p, rest[0], rest[1]));
    }
    case "spawn": {
      // drover spawn [folder] --role R --title T (--brief "text" | --brief-file F) [--repo X] [--of KEY]
      const opt = (k: string) => (rest.includes(k) ? rest.splice(rest.indexOf(k), 2)[1] : undefined);
      const role = opt("--role"), title = opt("--title"), repo = opt("--repo"), of = opt("--of");
      const briefFile = opt("--brief-file");
      const brief = opt("--brief") ?? (briefFile ? fs.readFileSync(briefFile, "utf8") : undefined);
      if (!role || !title || !brief) throw new Error("need --role, --title and --brief or --brief-file");
      const p = project(rest[0]);
      const t = await spawnTask(p, { role, title, brief, repo, of }, (await coordinator(p))?.address);
      return console.log(`${t.key} started: ${t.role} in ${t.terminal}`);
    }
    case "tick": {
      // Every minute (systemd timer). Routines with a role start their agent here (one open run at a time); the
      // others go to the coordinator's inbox. Its news reaches the coordinator like any task's.
      // A full disk stops every agent in every project at once (8 Dec: 4.8 MB free, found only when a builder's
      // commands failed). Each running coordinator hears it once per drop under the floor, while there is room to act.
      const df = fs.statfsSync(HOME);
      const diskGb = (df.bavail * df.bsize) / 2 ** 30;
      const lowMark = path.join(HOME, ".cache", "drover-disk-low");
      const diskNews = diskGb < 10 && !fs.existsSync(lowMark);
      if (diskNews) fs.mkdirSync(path.dirname(lowMark), { recursive: true }), fs.writeFileSync(lowMark, "");
      if (diskGb >= 10) fs.rmSync(lowMark, { force: true });
      for (const dir of registeredProjects()) {
        let p;
        try {
          p = loadProject(dir);
        } catch {
          continue;
        }
        // A coordinator whose pi died was replaced by a shell (--keep): start pi again in its place. A kept coordinator
        // whose program ended without a shell taking over (seen 3 Dec: it sat "finished" for 7 hours) is revived too.
        // Only one stopped on purpose (no terminal at all) stays stopped. Either way the owner hears it in one line.
        let c = await coordinator(p);
        if (!c) {
          const all: any = await hc(["ls", "--all"]).catch(() => ({}));
          const dead = (all.terminals ?? all.result?.terminals ?? []).find((t: any) => t.name === `${p.name}-coordinator` && t.state !== "live");
          if (dead) c = { ...dead, agent: "sh" };
        }
        if (c && ["bash", "sh", "zsh"].includes(c.agent)) {
          rememberPlacement(p, (await hc(["get", c.address]).catch(() => ({})))?.labels);
          await hc(["kill", c.address]).catch(() => {});
          await hc(["rm", c.address]).catch(() => {});
          c = { address: await startCoordinator(p, EXT) };
          say(p, "Your pi process had died and was restarted by drover tick. Tell the owner in one line that you were down and are back, then check drover_tasks for anything you missed.", "drover");
        }
        if (diskNews && c) say(p, `The box has ${diskGb.toFixed(1)} GB of disk free (all projects share it). If your agents are the cause, find it and free space now (docker system df, du -sh ~/.worktrees/* /tmp); tell the owner in one line either way.`, "drover");
        const last = readState(p).routines;
        const parent = c?.address;
        for (const r of loadRoutines(p)) {
          if (!routineDue(r, last[r.name])) continue;
          updateState(p, (s) => void (s.routines[r.name] = Date.now()));
          if (r.role && (await routineRunning(p, r.name))) {
            console.log(`${p.name}: ${r.name} skipped, its last run is still open`);
            continue;
          }
          try {
            if (r.check || r.run) {
              // scripts run detached in their own terminal (`drover routine-run`), never inside the minute timer
              await hc(["run", "--bg", "--no-parent", "--no-notify", "--rm", "--name", `${p.name}-${r.name}`.slice(0, 32), "--cwd", p.dir,
                "--label", `drover.project=${p.name}`, "--label", `drover.routine=${r.name}`,
                "--", "env", `PATH=${process.env.PATH}`, BIN, "routine-run", p.dir, r.name]);
              console.log(`${p.name}: ${r.name} script started`);
            } else if (r.role) {
              const t = await spawnTask(p, { role: r.role, title: r.title, brief: r.body, routine: r.name }, parent);
              console.log(`${p.name}: ${r.name} started as ${t.key}`);
            } else if (r.wake) {
              const t = readTask(p, r.wake);
              if (t && !["done", "dropped"].includes(t.state)) await wakeTask(p, r.wake, `Timer you set: ${r.body}`);
              fs.rmSync(path.join(p.dir, "routines", `${r.name}.md`), { force: true });
            } else {
              say(p, r.body, `routine ${r.name}`);
              if (r.at && r.name.startsWith("at-")) fs.rmSync(path.join(p.dir, "routines", `${r.name}.md`), { force: true }); // a spent drover_at
            }
          } catch (e: any) {
            // a script still running from an earlier minute (a slow API): skip it like an open agent run; routine-run
            // stops a script after 20 minutes, so a hung one can't hold its routine for longer
            if (/name_taken/.test(e.message)) console.log(`${p.name}: ${r.name} skipped, its last run is still going`);
            else say(p, `Routine ${r.name} did not start: ${e.message}`, "drover");
          }
        }
      }
      return;
    }
    case "rotate": {
      // A fresh coordinator session (daily timer, after the dream): wait until it is idle, stop it, start a new session
      // that rebuilds from memory/now.md and the task files. Long sessions drift and cost: every call re-reads them.
      const targets = rest[0] ? [project(rest[0]).dir] : registeredProjects();
      for (const dir of targets) {
        const p = loadProject(dir);
        const c = await coordinator(p);
        if (!c) continue; // stopped on purpose: leave it
        await hc(["wait", c.address, "--timeout", "1800"], 1900e3).catch(() => {});
        // What the old session knew that memory may not: its handoff notes (#28) and the timers it set (#27)
        const old = readState(p).coordinatorSession;
        const notes = old ? handoffNotes(old).map((n) => `- (${n.kind}, ${String(n.at).slice(5, 16).replace("T", " ")}Z) ${n.text}`) : [];
        const stale = closedWorktrees(p);
        const timers = loadRoutines(p).filter((r) => r.at && !r.paused).map((r) => `- ${r.at}: ${r.body.replace(/\s+/g, " ").slice(0, 100)} (routines/${r.name}.md)`);
        rememberPlacement(p, (await hc(["get", c.address]).catch(() => ({})))?.labels);
        await hc(["kill", c.address]).catch(() => {});
        await hc(["rm", c.address]).catch(() => {});
        updateState(p, (s) => void delete s.coordinatorSession);
        const addr = await startCoordinator(p, EXT);
        say(p, "Fresh session (daily rotation, so context stays small). Read memory/now.md, memory/lessons.md and AGENTS.md, " +
          "check drover_tasks and the newest files in inbox/.done/, then carry on. Nothing needs saying to the owner unless something is waiting on him." +
          `\n\nTimers already set (don't set them again):\n${timers.join("\n") || "- none"}` +
          (notes.length ? `\n\nThe last session's handoff notes:\n${notes.join("\n")}` : "") +
          (stale.length ? `\n\nWorktrees of closed tasks still on disk (${stale.join(", ")}): remove each whose PR has merged or closed, or that has none, with drover_close <KEY> done remove_worktree; keep one whose PR is still open.` : ""), "drover");
        console.log(`${p.name}: coordinator rotated to ${addr}`);
      }
      return;
    }
    case "routine-run": {
      // drover routine-run <folder> <routine>: the script half of a routine (see lib.ts, routines).
      const p = loadProject(rest[0]);
      const r = loadRoutines(p).find((x) => x.name === rest[1]);
      if (!r) throw new Error(`no routine ${rest[1]}`);
      const sh = (cmd: string) => spawnSync("bash", ["-lc", cmd], { cwd: p.dir, encoding: "utf8", timeout: 20 * 60e3, env: { ...process.env, DROVER_ROUTINE: r.name } });
      const out = sh((r.check ?? r.run)!);
      const text = (out.stdout ?? "").trim();
      if (out.status !== 0 && !r.run) return; // check failed or nothing new
      if (r.run) {
        // A run that exits non-zero failed. A passing failure (a rate limit the next run clears) is not news: say it
        // only once it has failed failAfter runs in a row (#30). A run that exits 0 resets the count.
        let fails = 0;
        updateState(p, (s: any) => {
          const f = (s.routineFails ??= {});
          fails = f[r.name] = out.status === 0 ? 0 : (f[r.name] ?? 0) + 1;
          if (!fails) delete f[r.name];
        });
        if (fails && fails < Number(r.failAfter ?? 3)) return;
      }
      if (!text) return;
      if (r.run) {
        // the same message again within 6 h (a failure that repeats every run) is said once
        const sig = createHash("sha1").update(text).digest("hex");
        let repeat = false;
        updateState(p, (s: any) => {
          const last = (s.routineOut ??= {})[r.name];
          repeat = last?.sig === sig && Date.now() - last.at < 6 * 3600e3;
          if (!repeat) s.routineOut[r.name] = { sig, at: Date.now() };
        });
        if (!repeat) say(p, `${r.title}:\n\n${text.slice(0, 6000)}`, `routine ${r.name}`);
        return;
      }
      if (await routineRunning(p, r.name)) return;
      await spawnTask(p, { role: r.role!, title: r.title, brief: `${r.body}\n\n## What the check found\n\n${text.slice(0, 20000)}`, routine: r.name },
        (await coordinator(p))?.address);
      return;
    }
    case "health": {
      const { health } = await import("./health.ts");
      process.exitCode = await health(rest[0] ? [project(rest[0]).dir] : registeredProjects());
      return;
    }
    case "ls": {
      const p = project(rest[0]);
      const live = await liveTerminals(p);
      const c = await coordinator(p);
      console.log(`${p.name}: coordinator ${c ? `${c.address} (${c.status?.state ?? c.status ?? "?"})` : "not running"}`);
      for (const t of listTasks(p).filter((t) => rest.includes("-a") || !["done", "dropped"].includes(t.state))) {
        const term = t.terminal ? live[t.terminal] : null;
        const st = term ? term.status?.state ?? term.status ?? term.state : "gone";
        console.log(`${t.key.padEnd(7)} ${t.state.padEnd(9)} ${t.role.padEnd(15)} ${String(st).padEnd(8)} ${t.title}`);
      }
      return;
    }
    default:
      console.log(`drover: one pi coordinator per project, agents in herdr-core.

  drover up [folder]                 start the coordinator (or say where it runs)
  drover restart [folder]            restart an idle coordinator in its own session, to load updated drover code
  drover say [folder] "text" [--from who]   message the coordinator (queued in inbox/)
  drover at [folder] KEY HH:MM "text"  wake task KEY's agent at that UTC time (instead of waiting)
  drover ls [folder] [-a]            the coordinator and open tasks (-a: all)
  drover spawn [folder] --role R --title T --brief "..." | --brief-file F [--repo X] [--of KEY]
  drover worktree [folder] KEY REPO  give a running task its own worktree and branch from origin/main
  drover tick                        run due routines (the drover-tick timer runs this every minute)
  drover health [folder]             concerns about coordinators, agents, routines and the box ("OK" if none)
  drover rotate [folder]             fresh coordinator session once idle (the drover-rotate timer, daily)

Project: a folder with drover.json, AGENTS.md, memory/, tasks/, inbox/. See ${HOME}/drover/README.md.`);
  }
}

main().catch((e) => {
  console.error(`drover: ${e.message}`);
  process.exit(1);
});
