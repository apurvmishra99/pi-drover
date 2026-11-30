---
schedule: 30 3 * * *
role: builder-opus
title: dream
---
Nightly memory consolidation for this project. Read memory/ (now.md, decisions/, preferences.md, lessons.md,
codebase.md), the tasks changed in the last 24 h with their reports, `git log --since=24.hours`, and the
coordinator's newest session files.

1. Rewrite memory/now.md: where things stand, what is in flight, what waits on the owner.
2. Merge duplicate lessons and preferences; drop what no longer holds; keep only durable knowledge (would it still be
   true, and change what an agent does, a month from now?). Task logs stay in tasks/ and git.
3. Note recurring friction you saw (the same correction twice, a routine that keeps failing) as at most three
   proposals in library/dreams/<date>.md. Propose; don't change AGENTS.md or code yourself.

Commit memory/ and library/dreams/ on main. Report the top three proposals in one line each.
