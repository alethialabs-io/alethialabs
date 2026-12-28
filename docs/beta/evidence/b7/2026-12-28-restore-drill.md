---
schemaVersion: 1
predicate: B7
cloud: all
date: "2026-12-28T17:15:19Z"
buildSha: "2201557cf313bd1a758f8b7fb42779e29f40f916"
verdict: pass
instrument: scripts/ops/restore-drill.sh
observer: agent
check: restore-drill
tombstonesReplayed: true
durationSeconds: 183
evidence:
  - docs/beta/evidence/b7/2026-12-28-restore-drill.log
  - scripts/ops/restore-drill.sh
  - docs/ops/restore-runbook.md
---

# B7 restore drill — 2026-12-28

- Backup restored: daily `20261228T023459Z` (manifest finishedAt 2026-12-28T02:35:03Z)
- Console image: `2201557cf313bd1a758f8b7fb42779e29f40f916`
- Tables restored from the dump: 200
- Newest tombstone export merged: 2026-12-28T17:03:36Z
- Tombstone replay: `{"mode":"apply","tombstones":0,"replayed":0,"nothingToReplay":0,"rowsErased":0,"rowsPseudonymized":0,"remaining":0}`
- Readiness body: `{"status":"healthy","mode":"readiness","ts":"2026-12-28T17:15:19.084Z"}`
- Clock: started 2026-12-28T17:12:16Z, serving 2026-12-28T17:15:19Z (clock started by --started-at, before the script)
- Outcome: restored, replayed and serving in 183s

Steps, in order, are in [`2026-12-28-restore-drill.log`](2026-12-28-restore-drill.log). Commit both files.
