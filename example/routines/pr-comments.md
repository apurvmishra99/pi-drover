---
schedule: * * * * *
run: bin/pr-comments
title: pr-comments
---
Wakes the builder of one of our PRs within a minute of any comment or review on it, open or merged, and when a check
on its open PR fails (GitHub notifications; `drover wake` resumes the builder's own session if it stopped). PRs with no
drover task go to the coordinator. No model runs here. Set PR_COMMENTS_REPOS and PR_COMMENTS_LOGIN.
