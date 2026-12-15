---
schemaVersion: 1
predicate: B7
cloud: all
date: "2026-12-15T02:38:36Z"
buildSha: "e5f803a711e6088409161da0a91509339d1bc919"
verdict: pass
instrument: scripts/ops/restore-drill.sh
observer: agent
check: restore-drill
tombstonesReplayed: true
durationSeconds: 176
evidence:
  - docs/beta/evidence/b7/2026-12-15-restore-drill.log
  - scripts/ops/restore-drill.sh
  - docs/ops/restore-runbook.md
---

# B7 restore drill — 2026-12-15

- Backup restored: daily `20261214T023248Z` (manifest finishedAt 2026-12-14T02:32:52Z)
- Console image: `e5f803a711e6088409161da0a91509339d1bc919`
- Tables restored from the dump: 197
- Newest tombstone export merged: 2026-12-15T02:00:53Z
- Tombstone replay: `{"mode":"apply","tombstones":0,"replayed":0,"nothingToReplay":0,"rowsErased":0,"rowsPseudonymized":0,"remaining":0}`
- Readiness body: `{"status":"healthy","mode":"readiness","ts":"2026-12-15T02:38:36.136Z"}`
- Clock: started 2026-12-15T02:35:40Z, serving 2026-12-15T02:38:36Z (clock started by --started-at, before the script)
- Outcome: restored, replayed and serving in 176s

Steps, in order, are in [`2026-12-15-restore-drill.log`](2026-12-15-restore-drill.log). Commit both files.
