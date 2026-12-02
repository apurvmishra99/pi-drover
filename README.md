# drover

One long-lived coordinator agent per project that you talk to, and the agents it starts, each in its own terminal.
The coordinator plans, briefs, reviews and merges; builders, runners and reviewers do the work. It tells you only
what needs you. A pi extension, a CLI and plain files.

```mermaid
flowchart LR
    you([You]) -->|terminal · Slack · Notion · drover say| inbox[(inbox/)]
    inbox --> coord[Coordinator<br/>pi · Opus]
    coord -->|spawn · tell · close| agents
    subgraph agents [Agents in herdr-core]
        b[builders<br/>DeepSeek · Opus · Fable]
        r[runners<br/>DeepSeek]
        v[reviewers<br/>Astra · Fable · Gemini]
    end
    agents -->|finished · blocked · exited| coord
    gh[GitHub comments & CI] -->|drover wake| b
    cron[routines/] --> inbox
    cron --> agents
```

## What's in it

| Piece | What it does | Where |
|---|---|---|
| Coordinator | One pi session per project that resumes across restarts and rebuilds daily from `memory/now.md` | `drover up`, `rotate` |
| Tasks | A brief and log per task, a worktree and branch per build, reviewers working in the same worktree | `tasks/<KEY>.md` |
| News | Agent finished, blocked or exited, sent to the coordinator once and batched, with its last message (pi agents) or screen saved to the task | `src/extension.ts` |
| Inbox | Messages from you, Slack, routines and watchers, delivered one at a time when the coordinator is free | `inbox/` |
| Routines | Cron files that start an agent, or run a script first and start an agent only if there's news; `QUIET` runs close themselves | `routines/*.md` |
| Wake | Messages a task's own agent, resuming its session if it stopped | `drover wake` |
| Background | Commands running past 20 s move to the background, and foreground `sleep` is refused | `src/background.ts` |
| Handoff | Past 450k tokens, distils in the background and switches to a fresh, linked session | `src/handoff.ts` |
| Health | No-model checks of the coordinator, tasks, routines, inbox, disk and memory | `drover health` |

`background.ts` and `handoff.ts` are also standalone pi extensions: copy them to `~/.pi/agent/extensions/`.

## Talking to it

- **Terminal**: the coordinator's pane in the Herdr app.
- **Slack**: one thread, relayed to the inbox; replies go back to that thread.
- **Notion action center**: one page with everything waiting on you, numbered W1, W2… Answer anywhere, or comment
  on the page. [How it works](docs/operating.md#the-action-center)
- **CLI**: `drover say "text"`.

## Commands

    drover up [folder]                start the coordinator, or show where it runs
    drover restart [folder]           restart it when idle, in its own session, to load new drover code
    drover say [folder] "text"        queue a message for it
    drover wake [folder] KEY "text"   message a task's own agent
    drover worktree [folder] KEY REPO give a running task its own worktree
    drover ls [folder]                the coordinator and open tasks
    drover health [folder]            problems, one per line, or OK
    drover tick | rotate              timers: routines every minute, a fresh session daily

## Install

    ln -s ~/drover/bin/drover ~/.local/bin/drover
    (cd ~/drover/deps && npm install)
    cp ~/drover/systemd/drover-* ~/.config/systemd/user/
    systemctl --user enable --now drover-tick.timer drover-rotate.timer
    mkdir myproject && cp ~/drover/example/drover.json myproject/ && $EDITOR myproject/drover.json
    drover up myproject

`example/` has routines (heartbeat, status, dream) and two watchers: PR comments and CI failures go to the builder
that made the PR, and Notion comments go to the coordinator.

## More

- [How we operate](docs/operating.md): the action center, the PR flow, models, reviews and rules.
- [Things we learned the hard way](docs/lessons.md)
