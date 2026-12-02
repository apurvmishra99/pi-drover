# Things we learned the hard way

| Problem | What we do now |
|---|---|
| `hc events` carries no agent status | Poll `hc ls` every 5 s |
| pi-claude-bridge only forwards user messages | News arrives as user turns |
| Two messages sent to pi at once: the second is lost | All extension messages go through one queue |
| Closing a task killed its terminal, and the exit reopened it as "finished" | A closing task's exit is ignored |
| `pi -c` resumed a worker's session instead of the coordinator's | The coordinator's own session is recorded and resumed |
| A background job was reported "lost" while it was still starting | Jobs are listed only once their pid is written |
| OpenCode Go rate-limits many parallel DeepSeek agents | pi retries up to 8 times with backoff of up to 2 min |
| Whole-repo typecheck and lint in several agents ran a 32 GB box out of memory | Agents check changed files only, and CI runs the rest |
| One-shot reviewers can hang without a sound | A role's `quietMin` (default 180): past it, `drover health` flags the task and the coordinator gets one news line |
| A told agent's finish wasn't announced | A tell makes the next finish news again |
| A one-shot reviewer's report vanished with its terminal | Each finish's screen is saved in the task file |
| Tailscale SSH `check` mode blocks unattended check-ins | Use `accept` for the box |
| A running coordinator kept the drover code it started with | `drover health` says so; `drover restart` when it is idle |
