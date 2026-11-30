---
"console": minor
---

Self-hosted installs no longer run the company blog. The `blog` (News) service is hosted-only: the self-host overlay never starts it, and the self-host Caddyfile has no `/news` or `/blog` route, so both reach the console and answer not-found. An instance installed earlier can remove its old container with `dc rm --stop --force blog` (see Upgrade and back up) (#7969).
