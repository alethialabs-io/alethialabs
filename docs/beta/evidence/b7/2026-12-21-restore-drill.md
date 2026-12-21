---
schemaVersion: 1
predicate: B7
cloud: all
date: "2026-12-21T16:09:50Z"
buildSha: "e6d015b83e39b2eb254f268f196f7b63cf4c1cb7"
verdict: pass
instrument: scripts/ops/restore-drill.sh
observer: agent
check: restore-drill
tombstonesReplayed: true
durationSeconds: 187
evidence:
  - docs/beta/evidence/b7/2026-12-21-restore-drill.log
  - scripts/ops/restore-drill.sh
  - docs/ops/restore-runbook.md
---

# B7 restore drill — 2026-12-21

- Backup restored: daily `20261221T023239Z` (manifest finishedAt 2026-12-21T02:32:42Z)
- Console image: `e6d015b83e39b2eb254f268f196f7b63cf4c1cb7`
- Tables restored from the dump: 198
- Newest tombstone export merged: 2026-12-21T16:05:07Z
- Tombstone replay: `{"mode":"apply","tombstones":0,"replayed":0,"nothingToReplay":0,"rowsErased":0,"rowsPseudonymized":0,"remaining":0}`
- Readiness body: `{"status":"healthy","mode":"readiness","ts":"2026-12-21T16:09:50.251Z"}`
- Clock: started 2026-12-21T16:06:43Z, serving 2026-12-21T16:09:50Z (clock started by --started-at, before the script)
- Outcome: restored, replayed and serving in 187s

Steps, in order, are in [`2026-12-21-restore-drill.log`](2026-12-21-restore-drill.log). Commit both files.
