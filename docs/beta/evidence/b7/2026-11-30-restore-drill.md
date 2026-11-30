---
schemaVersion: 1
predicate: B7
cloud: all
date: "2026-11-30T19:44:26Z"
buildSha: "73dfd9a34e000e35abbf7b2cde82791e6d30f217"
verdict: pass
instrument: scripts/ops/restore-drill.sh
observer: agent
check: restore-drill
tombstonesReplayed: true
durationSeconds: 165
evidence:
  - docs/beta/evidence/b7/2026-11-30-restore-drill.log
  - scripts/ops/restore-drill.sh
  - docs/ops/restore-runbook.md
---

# B7 restore drill — 2026-11-30

- Backup restored: daily `20261130T023459Z` (manifest finishedAt 2026-11-30T02:35:02Z)
- Console image: `73dfd9a34e000e35abbf7b2cde82791e6d30f217`
- Tables restored from the dump: 169
- Newest tombstone export merged: 2026-11-30T19:01:38Z
- Tombstone replay: `{"mode":"apply","tombstones":0,"replayed":0,"nothingToReplay":0,"rowsErased":0,"rowsPseudonymized":0,"remaining":0}`
- Readiness body: `{"status":"healthy","mode":"readiness","ts":"2026-11-30T19:44:26.519Z"}`
- Clock: started 2026-11-30T19:41:41Z, serving 2026-11-30T19:44:26Z (clock started by --started-at, before the script)
- Outcome: restored, replayed and serving in 165s

Steps, in order, are in [`2026-11-30-restore-drill.log`](2026-11-30-restore-drill.log). Commit both files.
