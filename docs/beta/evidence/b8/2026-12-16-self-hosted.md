---
schemaVersion: 1
predicate: B8
cloud: all
edition: self-hosted
date: "2026-12-16T13:12:00Z"
buildSha: "bcabdf3172502eb2bc7dcfb1afe3ae022164989d"
verdict: pass
instrument: .github/workflows/selfhost-nightly.yml
observer: agent
evidence:
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49800277315
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49800277315/job/153430450938
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49800277315/job/153430451024
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49797731482
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49797731488
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49689552125
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49692748528
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49689552118
  - .github/workflows/selfhost-nightly.yml
  - .github/workflows/selfhost-static.yml
  - .github/workflows/selfhost-compose.yml
  - .github/workflows/selfhost-helm.yml
---

# B8 editions — self-hosted — 2026-12-16

The editions spec (management repository, `spec/features/beta-2027-01-31/editions-ee-selfhost.md`) names
four verification legs for the self-hosted edition in its section 7. Each one has a green run for release
`v1.0.0-alpha.8`, whose tag commit `bcabdf3172502eb2bc7dcfb1afe3ae022164989d` is the build under test above.

| Leg | What the spec says it proves | Run that proves it |
|---|---|---|
| L1 static | Manifest completeness, overlay renders, shellcheck, `helm lint` and `helm template` | `selfhost-static.yml` run 49797731482 (push to `dev`), success |
| L2 compose live | Health, runner online, MCP discovery, idempotent re-run, no restarts | `selfhost-compose.yml` run 49797731488 (push to `dev`), success |
| L3 release install | `curl \| sh` at the tag → sign-in → Hetzner connector → one small cluster Ready → destroy → backup → restore → upgrade from the previous tag | `selfhost-nightly.yml` run 49800277315, dispatched with `tag=v1.0.0-alpha.8`, success. Details below |
| L4 Helm | Chart installs, runner online | `selfhost-helm.yml` run 49689552125 (push of tag `v1.0.0-alpha.8`) and run 49692748528 (dispatch), both success |

`selfhost-release.yml` run 49689552118 on the same tag push also succeeded.

## L3 in detail

Job "Release install, cluster round trip, backup and restore on Hetzner (v1.0.0-alpha.8)" (153430450938):

- Installed at `ALETHIA_VERSION=1.0.0-alpha.8` on a fresh Hetzner VM, served over HTTPS with a Let's Encrypt
  production IP-address certificate. Health 200, a runner online, the MCP discovery chain complete, no
  restarts beyond one.
- Signed in by email code, then the CLI acted for that user with a service token.
- Connected Hetzner from the instance. Planned and deployed one small cluster: the environment was ACTIVE
  after 270 s and the cluster Ready with its servers labelled.
- Destroyed it through a person's approval against the destroy plan. The DESTROY job succeeded, the
  environment read DESTROYED, nothing labelled with the cluster's name was left, and the independent
  label-scoped cleanup verified the same.
- Took a backup that verifies. A damaged archive and a tampered archive were refused (exit 2), as was a
  restore without `--force` (exit 3), and every refusal left the instance as it was. The restore onto a fresh
  clone of the tag came back healthy with its runner online, the probe row and object present, and the row
  written after the backup gone. A second backup wrote a second archive and left the first as it was.
- The VM was deleted and nothing labelled for it was left.

Job "Upgrade from v1.0.0-alpha.7 on Hetzner" (153430451024): upgraded `v1.0.0-alpha.7` → `v1.0.0-alpha.8`,
healthy, runner online, every image at `1.0.0-alpha.8`, data kept. Its VM was deleted, with nothing left.

The two steps the run skipped are the fallbacks for a missing public origin and a missing previous release.
Neither applied here.

## Earlier attempts

Two earlier L3 runs on the same tag failed in the test harness, not the product:

- Run 49762242596 approved one destroy plan, then let the CLI plan again and wait on a new approval.
  Fixed by #9432 (`--latest-plan`).
- Run 49781161505 completed the destroy, then read hcloud's blank line for an empty list as a leftover.
  The independent cleanup in the same run found nothing. Fixed by #9448.

## What this record does not cover

- **Restore on a second VM.** The spec's L3 row says "restore on a second VM". This run restores onto a fresh
  clone of the tag in a separate directory on the same VM. That proves the archive and the restore path,
  but not a restore onto different hardware.
- **Keyless connect from a public self-hosted instance.** The spec lists it as not automated: one manual
  AWS drill that needs a DNS action. No run in this record performs it.
- **Real-certificate issuance on a domain.** This run used a Let's Encrypt IP-address certificate, not a
  certificate for a test domain.
