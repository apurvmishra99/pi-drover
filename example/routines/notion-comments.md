---
schedule: */5 * * * *
run: bin/notion-comments
title: notion-comments
---
Sends the coordinator each new comment on the owner's action-center page (scratch/action-center.json `page`) as an
inbox message. No model runs. Comments by our own Notion bot are skipped.
