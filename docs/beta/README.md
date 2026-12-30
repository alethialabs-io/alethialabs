<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# The beta definition: predicates B1–B9

"Beta reached" means all nine predicates below are true at the same moment, on the same commit. This
file defines each one: what is measured, which instrument measures it, and what counts as a pass. It
also defines the evidence record that some predicates read, and where each record lives.

The public beta is planned for 2027-01-31. On that day all nine must be true.

This definition replaces the six predicates in §0 of `PROGRAMME.md` and the MVP definition in the
management repository's roadmap. Those still read a CLI-first order. Changing them, and
teaching `pnpm check:programme` to evaluate B1–B9, is board unit REL-L1. Until REL-L1 lands, nothing
evaluates these predicates automatically. This file is the definition the evaluator is built against.

Source: the release-and-billing spec for the 2027-01-31 beta (§4.2 and §5 S1), as amended by the
maintainer decisions of 2026-11-17, the founder ruling of 2026-12-10 that restored Alibaba Cloud to
the beta (superseding decision D6 in `PROGRAMME.md`), and the founder ruling of 2026-12-26 that parks it
out of the scored set (decision D8). They live in the management repository. Where they differ, the
decisions win; the places they change a predicate (B1, B3 and B5) are marked below.

## How a predicate is evaluated

A predicate is evaluated at an **instant** *T* (UTC) against a **commit** *C*, normally the head of
`main`. Every age limit below is measured back from *T*. "On `main`" means
`git merge-base --is-ancestor <sha> origin/main` exits 0.

A predicate is true only when its instrument returns a pass. A `fail`, a `not-measured`, a missing
record and an instrument that cannot run all make it false. Nothing is assumed from silence.

Some predicates read an artefact that already exists in the tree or in CI. Others read an **evidence
record**: a Markdown file written by a person or a skill at the moment of an observation. The table
says which.

| # | Predicate | Reads | Per cloud |
|---|---|---|---|
| B1 | The offered clouds are exactly the scored set | the offered set | no |
| B2 | Golden path observed on production | evidence records | yes |
| B3 | Same path from the CLI and through an outside agent | proof bundles and evidence records | yes |
| B4 | A full-bar real-apply proof | proof bundles | yes |
| B5 | Paid plans are open, with live evidence | the launch state and an evidence record | no |
| B6 | Legal set published at sealed versions, including beta terms | the legal-document register | no |
| B7 | Operations: backup, restore drill, public hosts | backup listing, an evidence record, the smoke report | no |
| B8 | Editions meet their own predicates | evidence records | no |
| B9 | Nothing left standing; nightly green | CI run history | yes |

"Per cloud" means the predicate is true only when it holds for each **scored** cloud: every cloud the
schema's cloud list names, less the clouds parked in [`parked-clouds.json`](parked-clouds.json). The
generated half of `PROGRAMME.md` prints the scored set and every parked cloud with its reason.

### Parked clouds

A **parked** cloud is offered by the catalog but not scored. Its templates, provider code, existing
connections and dispatch-only e2e leg keep working; it simply has no cell in any predicate. Parking
changes the denominator and nothing else: every other rule, window and record stays as written.

- **Where:** [`parked-clouds.json`](parked-clouds.json) is the one place a cloud is parked. Each entry
  names the cloud and carries `since` (a date), `reason` and `ruling`; `pnpm check:programme` refuses
  an entry without them, a cloud that is not offered, and a file that parks every cloud.
- **To bring a cloud back:** delete its line and run `pnpm gen:programme`.
- **Today:** Alibaba Cloud is parked since 2026-12-26 (founder ruling): its provider account is not
  yet approved. It returns to the scored set when the account is approved.

## The predicates

### B1 — the offered clouds are exactly the scored set

- **Measured:** the set of clouds the product offers.
- **Instrument:** the offered set from the capability switch. In Go that is
  `Catalog.OfferedProviders()` in `packages/core/catalog/catalog.go`. In TypeScript it is the generated
  catalog in `packages/cloud-catalog/src/generated.ts`, produced from the same source.
- **Pass:** the offered set on commit *C*, less the parked clouds, is exactly the schema's cloud list
  less the parked clouds. A cloud offered without being in the schema, a missing cloud, or the Go and
  TypeScript sets disagreeing is a fail. A parked cloud is taken out of both sides and of nothing else.
- **Changed by the founder ruling of 2026-12-10:** the set was four clouds, with Alibaba Cloud hidden
  (decision D6, 2026-11-16). Alibaba Cloud is offered again, so the set is five.
- **Changed by the founder ruling of 2026-12-26:** Alibaba Cloud is parked (see "Parked clouds"). The
  catalog still offers five clouds; the scored set is `{aws, gcp, azure, hetzner}`.

### B2 — the golden path, observed on production

- **Measured:** one person, starting from a new account on production, signs up, connects a cloud
  account, designs a project, deploys it, sees the cluster running, and destroys it.
- **Instrument:** a production QA run with jobs allowed, by `.claude/skills/console-prod-qa/SKILL.md`.
  Teaching the skill to write this record format is board unit REL-L13.
- **Evidence:** one record per cloud, in `apps/console/docs/qa/prod-runs/`, with `predicate: B2`.
- **Pass**, for each scored cloud, from the newest B2 record for that cloud:
  - `verdict: pass`, `freshAccount: true`, and `steps` lists all six steps;
  - `date` is no more than 31 days before *T*;
  - `buildSha` is on `main`.

The B2 run is also where the managed-runner records of board unit REL-L18 are taken. Those carry
`predicate: B2`, `aspect: managed-runner`, and live in their own directory (see
[Where records live](#where-records-live)). They support B2 but do not decide it.

### B3 — the same path from the CLI, and through an outside agent

- **Measured:** the B2 path completes in two more ways, per cloud: driven by the `alethia` CLI, and
  driven by an outside agent whose deploy a human approved.
- **Instrument, CLI half:** the `cli-demo` dimension of `.github/workflows/e2e-nightly.yml`, which
  writes a proof bundle under `demos/proofs/<cloud>/<stamp>/`. The bar it holds is described in
  `docs/testing/cli-demo-bar.md`.
- **Instrument, agent half:** an agent-path run, recorded by hand or by the agent-surface wave's
  evaluation, as an evidence record with `predicate: B3` and `path: agent`. The evaluation is
  `scripts/e2e/agent/b3-agent-path.mjs` (`pnpm b3:agent-path`): a scripted MCP client that drives
  the path through the public MCP endpoint while a person approves each apply and destroy in the
  console, and writes the record.
- **Pass**, for each scored cloud:
  - **CLI:** a bundle whose `provision-summary.json` has `dimension` equal to `cli-demo` and
    `outcome` equal to `success`, which `demos/proofs/check-proof-integrity.sh` accepts.
  - **Agent:** the newest agent-path record for that cloud has `verdict: pass` and names who approved
    (`approvedBy`).
  - **Ruled by the maintainer (2026-12-12):** `approvedBy: operator-on-instruction` counts. It records
    that the operating Claude session clicked the approvals in the maintainer's own signed-in console,
    on their explicit instruction. The value exists so a record never says a person decided when none
    did. The agent driving the MCP path still cannot approve through MCP.
  - **Changed by decision M35 (2026-11-17):** the agent path is real on Hetzner and stubbed on the other
    clouds, and is stated as such. So a passing Hetzner agent record must have
    `substrate: real`. For `aws`, `gcp`, `azure` and `alibaba`, `substrate: stub` is accepted, and the status
    output must print it next to the verdict.

The spec sets no age limit for B3. This file does not add one. If one is wanted, it is a decision for
the maintainer, not for the evaluator.

### B4 — a full-bar real-apply proof per cloud

- **Measured:** the full bar: maximum configuration plus every add-on, applied to a real cloud
  account and converged.
- **Instrument:** a dispatch of `.github/workflows/e2e-nightly.yml` with `full_bar: true`, which
  resolves to the `full` dimension (`scripts/e2e/resolve-dimension.sh`) and writes a proof bundle under
  `demos/proofs/<cloud>/<stamp>/`. The full bar has no cron; a dispatch is the only way to run it.
- **Pass**, for each scored cloud: at least one bundle where
  - `provision-summary.json` has `dimension` equal to `full` and `outcome` equal to `success`;
  - `demos/proofs/check-proof-integrity.sh` accepts it;
  - `captured_at` is no more than 31 days before *T*.

A bundle with no `dimension` (older captures record `null`) does not count. Nothing infers a full bar
from a directory name or a log line.

### B5 — paid plans are open, with live evidence

- **Measured:** whether a customer can pay, and whether a real payment cycle has been seen working.
- **Instrument:** `paidLaunchState()` in `packages/legal/src/launch.ts`, evaluated on commit *C*; and
  one evidence record with `predicate: B5`.
- **Pass:**
  - `paidLaunchState().paid.status` is `open`; and
  - the newest B5 record has `verdict: pass` and `events` lists `purchase`, `failed-renewal`, `cancel`,
    `refund` and `tax-invoice`. These were observed on live Stripe, on production. The tax invoice is
    the "correct tax invoice" of the release-candidate exit test.
- **Changed by decision M15 (2026-11-17):** a paid no-go moves the launch. The spec's table allowed
  `announced` with a date as a pass. It no longer does. `announced` and `closed` both make B5 false.

The trial needs no separate check. `paidLaunchState()` returns the same value for `trial` as for `paid`,
cell by cell, and its tests hold it to that.

### B6 — the legal set is published at sealed versions, including beta terms

- **Measured:** every public legal document is published at a version whose text is fixed by a hash,
  and the Terms include the beta and no-SLA wording.
- **Instrument:** `LEGAL_DOCUMENTS` in `packages/legal/src/documents.ts`, checked by
  `pnpm check:legal-hashes`; and the register `docs/legal/legal-set.json`, checked by
  `pnpm check:legal-set`.
- **Pass:**
  - both checks exit 0 on commit *C*;
  - every entry in `LEGAL_DOCUMENTS` has a `contentHash` that matches its `source`;
  - the `terms` entry is at a version sealed with the beta and no-SLA wording: its `betaTerms.version`
    is its own `version`. `pnpm check:legal-set` holds each `betaTerms` quote to the sealed source.
    Board unit LEG-L2 wrote the text (Terms 2026-12-07). With no `betaTerms`, B6 is false.

### B7 — operations

B7 has three parts. All three must pass.

- **Off-box backup**
  - **Measured:** the age of the newest backup copy held at a second provider: a logical Postgres dump
    and a copy of the tofu-state bucket.
  - **Instrument:** the backup job and its listing, built by board unit REL-L7.
  - **Pass:** the newest complete copy is less than 26 hours older than *T*.
- **Restore drill**
  - **Measured:** a restore of that backup onto a throwaway box, timed, with erasure tombstones
    replayed before the restored console serves.
  - **Instrument:** the restore script from REL-L7, written up as an evidence record with
    `predicate: B7`, `check: restore-drill`.
  - **Pass:** the newest drill record has `verdict: pass`, `tombstonesReplayed: true`, a
    `durationSeconds`, and a `date` no more than 45 days before *T*.
- **Public hosts**
  - **Measured:** the status page and the public hosts answer, and the health check reads the response
    body, not only the status code.
  - **Instrument:** the "Post-deploy smoke" job in `.github/workflows/deploy-console.yml`. Board unit
    REL-L8 adds the CLI installer host and the status host to it. This file reads "both public hosts"
    in the spec as those two hosts; the console host is already in the smoke.
  - **Pass:** the newest production deploy's smoke passed every check, including the installer and
    status hosts, and it ran no more than 14 days before *T*. Fourteen days is how long the
    `post-deploy-smoke` artifact is kept. A deploy whose smoke ran but left no readable report does
    not pass. The snapshot holds a summary of the report: the check counts and the ids of failed
    checks.

### B8 — editions

- **Measured:** the hosted, enterprise and self-hosted editions each meet the predicates of the
  editions spec for the 2027-01-31 beta (management repository). This file does not restate them. A
  copy here would go stale, and nothing would report it.
- **Instrument:**
  - **`hosted`** has no B8 record. By the founder's ruling of 2026-12-15, the hosted edition's
    predicates are this file's B2 and B7. These are the production golden path on every scored cloud,
    the off-box backup, the restore drill and the public hosts. B8 reads their results and takes no
    record of its own. The schema refuses a B8 record with `edition: hosted`.
  - **`enterprise` and `self-hosted`** each have one evidence record, with `predicate: B8` and
    `edition` set, citing the editions spec's verification legs that produced it.
- **Pass:**
  - `hosted`: B2 is met and B7 is met. When either is not, the hosted part names the clouds or the
    B7 parts that are not met.
  - `enterprise` and `self-hosted`: the newest B8 record for that edition has `verdict: pass`, and
    its `evidence` points at the runs that the editions spec names.

### B9 — nothing left standing

B9 has two parts. Both must pass.

- **Orphan reaper clean**
  - **Measured:** cloud resources left behind by tests.
  - **Instrument:** the scheduled run of `.github/workflows/e2e-orphan-reaper.yml` (daily at 07:17
    UTC). A manual dispatch defaults to a dry run and does not count.
  - **Pass:** the newest scheduled run before *T* concluded `success`, and its summary reports nothing
    left standing on each scored cloud.
- **Nightly green**
  - **Measured:** the scheduled floor nightly.
  - **Instrument:** the scheduled runs of `.github/workflows/e2e-nightly.yml` (daily at 03:17 UTC), with
    per-cloud verdicts derived by `scripts/e2e/nightly-rollup.sh`.
  - **Pass:** of the last 7 scheduled runs before *T*, at least 6 are green on every scored cloud. A
    cancelled run counts as not green. A manual dispatch is not one of the 7.
  - **Carried legs:** a scheduled run provisions a cloud only when a path that can affect that cloud
    changed since its last green run, or when that green run is about a week old (the weekly canary;
    `scripts/e2e/change-gate.sh`). A leg the change gate did not run reads `CARRIED` and counts as
    green: the code under test is the code that was proven green on that cloud within the week.

## Acceptance item A3 — five outside developers (not a predicate)

The beta plan's acceptance item A3 is not one of B1–B9 and does not change any of them. It is
recorded here because its evidence uses the same record format.

- **Measured:** five people unconnected to the company take the product from sign-up to a running
  cluster without help, each observed in one session.
- **Instrument:** `manual`. The observer writes one record per run, with `predicate: A3`. The record
  names the tester's role only: never a name, employer, e-mail address or account id.
- **Met** when there are at least five runs, at most one of them failed, and the median
  `minutesToFirstPlan` over all runs is 15 or less. A run with no first plan counts as over 15. Every
  recorded run counts: none is dropped to improve the result. Fewer than five runs is not measured.
- `scripts/programme-rollup.mjs` reports A3 on its own line in `PROGRAMME.md`, outside the B1–B9 count.

## The evidence record

An evidence record is a Markdown file. It starts with YAML front matter and continues with prose that
says what was done, step by step. The front matter must validate against
[`evidence-schema.json`](evidence-schema.json) (JSON Schema, draft 2020-12).

One record is one observation: one predicate, one cloud (or `all`), one moment, one build and one
verdict. A record is never edited to change its verdict. A new observation is a new file. The newest
record by `date` decides, per predicate and cloud, and per `path`, `edition` or `check` where the
predicate has one.

### Fields every record has

| Field | Value |
|---|---|
| `schemaVersion` | `1` |
| `predicate` | `B1` to `B9`, or `A3` for an outside developer's run |
| `cloud` | `aws`, `gcp`, `azure`, `hetzner`, or `all`. B2, B3, B4 and A3 name one cloud. B1, B5, B6, B7 and B8 use `all` |
| `date` | When the observation was made, in UTC, for example `2026-12-14T10:32:00Z` |
| `buildSha` | The full 40-character commit SHA of the build under test |
| `verdict` | `pass`, `fail` or `not-measured` |
| `instrument` | The repository path of the skill, script or workflow that made the observation, or `manual` |

A record with `verdict: pass` must also have `evidence`: a list of repository paths or `https` URLs where
the observation can be checked. `observer` (`agent`, `maintainer` or `cohort`) is optional.

### Fields that belong to one predicate

The schema refuses each of these on any other predicate.

| Predicate | Field | Value | Required on a pass |
|---|---|---|---|
| B2 | `freshAccount` | `true` when the run began from a new account | `true` |
| B2 | `steps` | from `sign-up`, `connect`, `design`, `deploy`, `running-cluster`, `destroy` | all six |
| B2 | `aspect` | `managed-runner` for a REL-L18 record; such a record skips the two fields above | — |
| B3 | `path` | `cli` or `agent` | always required |
| B3 | `substrate` | `real` or `stub` (agent path only, where it is required) | `real` on `hetzner` |
| B3 | `approvedBy` | `maintainer`, `cohort` or `operator-on-instruction` (agent path only) | required on the agent path |
| B5 | `events` | from `purchase`, `failed-renewal`, `cancel`, `refund`, `tax-invoice` | all five |
| B7 | `check` | `restore-drill` | always required |
| B7 | `tombstonesReplayed` | `true` or `false` | `true` |
| B7 | `durationSeconds` | whole seconds from an empty box to a serving console | required |
| B8 | `edition` | `enterprise` or `self-hosted` (`hosted` is derived from B2 and B7) | always required |
| A3 | `testerRole` | the tester's role and company size, for example `backend developer, 6-person company`; no `@`, `:` or `/` | always required |
| A3 | `connected` | `true` when the tester has a tie to the company | `false` |
| A3 | `unaided` | `true` when nobody helped on any step | `true` |
| A3 | `consentGiven` | `true`: the tester agreed in writing to a role-only record | always required, always `true` |
| A3 | `minutesToFirstPlan` | whole minutes from the organisation's creation to the first plan | required |
| A3 | `minutesToRunning` | whole minutes from the organisation's creation to a running cluster | required |

The cloud list in the schema is B1's offered set, parked clouds included: a record may still name a
parked cloud, and it is read and not counted. If B1's set changes, the schema changes in the same pull
request. Parking or unparking a cloud does not change the schema.

### An example

```markdown
---
schemaVersion: 1
predicate: B2
cloud: hetzner
date: "2026-12-14T10:32:00Z"
buildSha: "703d40d946914ab0dafdb4ed643a2c2437fa7def"
verdict: pass
instrument: .claude/skills/console-prod-qa/SKILL.md
observer: maintainer
freshAccount: true
steps: [sign-up, connect, design, deploy, running-cluster, destroy]
evidence:
  - apps/console/docs/qa/prod-runs/README.md
---

# B2 golden path — hetzner — 2026-12-14

1. Signed up with a new address at 10:32 UTC. ...
```

The example values are illustrative. They do not describe a real run.

Quote `date` and `buildSha`. Some YAML parsers turn an unquoted timestamp into a date object, and a SHA
made only of digits into a number. The schema expects both as strings.

## Where records live

| Predicate | Records live in | File name |
|---|---|---|
| B2 | `apps/console/docs/qa/prod-runs/` | the QA run's own name, `<date>-<time>.md` |
| B2, `aspect: managed-runner` | `docs/beta/evidence/managed-runner/` | `<YYYY-MM-DD>-<cloud>.md` |
| B3, agent path | `docs/beta/evidence/b3/` | `<YYYY-MM-DD>-<cloud>-agent.md` |
| B5 | `docs/beta/evidence/b5/` | `<YYYY-MM-DD>-live-billing.md` |
| B7, restore drill | `docs/beta/evidence/b7/` | `<YYYY-MM-DD>-restore-drill.md` |
| B8 | `docs/beta/evidence/b8/` | `<YYYY-MM-DD>-<edition>.md` |
| A3 | `docs/beta/evidence/a3/` | `<YYYY-MM-DD>-tester-<n>.md` |

The `docs/beta/evidence/` directories do not exist yet. The first record in each creates it.

B1, B4, B6 and B9 take no record. Their instruments read artefacts that already exist: the catalog, the
proof bundles, the legal register and the CI run history. The CLI half of B3 reads proof bundles too. A
hand-written record for any of those would be a second copy of the truth.

## What this file does not do

- It does not evaluate anything. REL-L1 builds the evaluator and the five-cloud, nine-predicate status in
  `PROGRAMME.md`.
- No check in CI validates records against the schema yet. The first unit that writes records (REL-L13
  for B2) is expected to add one with them.
- It does not restate the editions predicates (B8), and it does not decide whether B3 has an age limit.

## The live copy

`PROGRAMME.md` carries the evaluation as of its daily refresh. The same evaluation is also published
every hour, and after each e2e nightly, orphan reaper and console deploy, as JSON:

<https://github.com/alethialabs-io/alethialabs/releases/download/programme-live/beta-programme.json>

It is described by `docs/beta/programme-live.schema.json`, written by
`node scripts/programme-rollup.mjs --beta-json <file>` and uploaded over a fixed release asset by
`.github/workflows/programme-live.yml`, so a refresh makes no commit. The URL is the contract:
<https://alethialabs.io/beta> reads it, and it stays the same wherever the evaluator's source lives.
