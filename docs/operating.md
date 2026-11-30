# How we operate drover

The rules live in the project's `AGENTS.md`; the coordinator puts the relevant ones in every brief.

## Who does what

| Role | Model | Used for |
|---|---|---|
| Coordinator | Opus 5.5 | Talks to you, plans, briefs, reviews findings, merges. Coordinates only. |
| builder, runner | DeepSeek V4.1 Flash | The default: well-briefed builds, every routine, investigations |
| builder-opus, builder-fable | Opus 5.5, Fable 5.2 | Hard or delicate work, architecture, a second failure (reason in one line) |
| reviewer-astra | GPT-6.2 Astra | Plan challenges and every diff, using the Thermo-Nuclear code-quality skill |
| reviewer-fable | Fable (Claude Code, plan mode) | UI and design review of web changes, from pictures |
| reviewer-gemini | Gemini 4 Neon | A fresh view: high-stakes plans, tie-breaks, after two review rounds |

## A change, start to finish

```mermaid
flowchart LR
    plan[Plan with<br/>acceptance checks] --> challenge{Astra<br/>challenge}
    challenge --> build[Builder]
    build --> review{Astra diff review<br/>+ UI review}
    review -->|fix, max 2 rounds| build
    review -->|then| fresh{Gemini}
    review --> merge[Merge]
    fresh --> merge
    merge --> prod[Follow to prod<br/>and check it live]
```

- **Plan first** for anything non-trivial. DeepSeek builders follow the plan; Opus and Fable get the outcome and
  constraints.
- **Review cap**: two diff rounds, then one fresh reviewer. A rare or polish finding after that becomes a named limit
  or a follow-up, not round four.
- **Proof** is end to end on the real path, not just green CI. Agents check only the files they changed locally,
  and CI runs the rest. "Queued", "merged" and "seen on prod" are three different things.
- **PR descriptions** stand alone for an engineer with no context: before, why it was a problem, the change, then
  proof and pictures. No task keys, chat quotes or process.
- **The coordinator merges** on its own judgement. It asks you first for migrations and schema changes, data
  backfills or deletes, auth, outside infra, posts to colleagues, and new recurring spend.

## The action center

One Notion page holds everything that waits on you, so nothing is lost in chat.

| Section | Contents |
|---|---|
| Waits on you | W1, W2… numbered for good. Each item has the question, why it needs you, the coordinator's pick, and what happens if you say nothing ("I do my pick at 14:00Z unless you say otherwise"). Blocked items come first, with 3 to 5 at a time. |
| In flight | One line each |
| Landed (24 h) | One line each, with PR links |

Answer anywhere: terminal, Slack, or a comment ("W7 yes"). A watcher (`example/bin/notion-comments`) sends comments
to the coordinator within 5 minutes. It replies "W7: yes, doing X" and updates the page in the same turn. "status"
always gets the same 10-line shape from this page.

## PR comments and CI

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant W as pr-comments (every minute, no model)
    participant B as The PR's builder
    participant C as Coordinator
    GH->>W: notification: comment, review or failed check
    W->>B: drover wake (resumes its session if it stopped)
    B->>GH: fix in a small PR, or a one-line reply
    B-->>C: report (or QUIET if it only replied)
```

Comments are handled even after the PR has merged. Builders never reply to people and never merge.

## Memory

Durable knowledge only. Task logs go in `tasks/` and git.

| File | Holds |
|---|---|
| `memory/now.md` | Where things stand, rewritten nightly |
| `memory/decisions/` | One ADR per owner decision, with an index |
| `preferences.md`, `lessons.md`, `codebase.md` | How the owner likes things done, recurring mistakes, code facts |

A nightly `dream` routine merges duplicates and prunes what no longer holds.
