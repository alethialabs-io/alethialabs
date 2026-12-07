---
schemaVersion: 1
predicate: B7
cloud: all
date: "2026-12-07T20:13:19Z"
buildSha: "5ff284974d5f1a7024801123f00940ee2bc4c6d1"
verdict: pass
instrument: scripts/ops/restore-drill.sh
observer: agent
check: restore-drill
tombstonesReplayed: true
durationSeconds: 216
evidence:
  - docs/beta/evidence/b7/2026-12-07-restore-drill.log
  - scripts/ops/restore-drill.sh
  - docs/ops/restore-runbook.md
---

# B7 restore drill — 2026-12-07

- Backup restored: daily `20261207T023548Z` (manifest finishedAt 2026-12-07T02:35:51Z)
- Console image: `5ff284974d5f1a7024801123f00940ee2bc4c6d1`
- Tables restored from the dump: 192
- Newest tombstone export merged: 2026-12-07T20:03:48Z
- Tombstone replay: `{"mode":"apply","tombstones":0,"replayed":0,"nothingToReplay":0,"rowsErased":0,"rowsPseudonymized":0,"remaining":0}`
- Readiness body: `{"status":"healthy","mode":"readiness","ts":"2026-12-07T20:13:19.815Z"}`
- Clock: started 2026-12-07T20:09:43Z, serving 2026-12-07T20:13:19Z (clock started by --started-at, before the script)
- Outcome: restored, replayed and serving in 216s

Steps, in order, are in [`2026-12-07-restore-drill.log`](2026-12-07-restore-drill.log). Commit both files.
