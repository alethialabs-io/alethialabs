<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# The MVP programme

**Read this first, every session.** It is the one file that answers _where is the programme, what is
proven, and what is next_ — so that nobody has to re-derive it by reading fifteen boards, and nobody
has to re-brief it after a context clear.

The programme is one sentence:

> Reach the public beta defined by the nine predicates B1–B9 in `docs/beta/README.md`, on every cloud
> the catalog offers, and prove each predicate from evidence a script reads.

The clouds are not a list kept in this file. They are the clouds `packages/core/catalog/catalog.json`
can provision and marks `available`, less any cloud parked in `docs/beta/parked-clouds.json`. Decision
D6 says what a `hidden` cloud keeps and how one comes back; decision D8 says what a parked cloud keeps.
Predicate B1 holds that set to the one the beta is defined on.

## How to rejoin it — four commands

```bash
git -C <the main checkout> pull --ff-only   # 1. hooks, CLAUDE.md AND this file load from app/,
                                            #    which is pinned to dev but never auto-pulled.
cat PROGRAMME.md                            # 2. intent, status, and the single mechanical next.
pnpm wt:who && scripts/coordinate.sh --report   # 3. who holds what; the live board delta.
scripts/claim-work.sh --issue <n>           # 4. claim. Never by hand.
```

Command 1 is first and it is not optional. A stale harness at least gets a SessionStart warning; a
stale **ledger** gets none, so reading this file out of an unpulled checkout means resuming the
programme as it stood days ago with nothing to tell you.

This file **ranks; it never claims.** The board claims, via `scripts/claim-work.sh`. If the
mechanical next names an issue that is closed or already claimed, that is a board fix — never a
reach-around to a different issue. If a cell has no issue at all, the first act is to decompose it
onto the board, because the ledger is not a work queue.

## §0 · What "beta reached" means

Nine predicates, **B1–B9**, defined in `docs/beta/README.md` (REL-S1, #6773), with the evidence-record
format in `docs/beta/evidence-schema.json`. They replace the six MVP predicates this section used to
hold and the management roadmap's MVP definition. They are written to be **checked by a script, not
read as prose**: `scripts/programme-rollup.mjs` evaluates each one and renders the result first under
the marker. This file does not restate them, because a copy here would go stale and nothing would
report it.

The old predicates survive as inputs, not as a second definition: the proof grid (old 2) and the CLI
row (old 4) feed B3 and B4, and the orphan reaper (old 6) feeds B9. Capability parity (old 1),
`DeferredInProduct` (old 3) and the scenario set difference (old 5) are still rendered and still held
by the ratchets below.

Three rules decide how the rollup evaluates them, and each is stated in the definition:

- **Nothing is assumed from silence.** A missing record, an instrument not built yet, and a fact the
  tree and the snapshot do not carry all render `not measured`, and `not measured` is not met.
- **No clock.** Every age limit is measured back from the snapshot's `derived_at`, printed verbatim.
- **A record is one observation.** It is never edited to change its verdict; the newest by `date`
  decides.

**Declared ratchet ceilings** — human-set, machine-enforced, may only ever decrease:

| ratchet | ceiling | meaning |
| --- | --- | --- |
| `template_parity.baseline` | 301 | grandfathered asymmetric root variables |
| `cli_gap` | 0 | CLI debt is cleared and must stay cleared |
| `deferred_in_product` | 0 | no kind is chart-backed-but-unwired on any cloud |

## §1 · Ordering, and why this order

The phases below are **intent**. Their state is rendered under the marker; do not restate it here.

1. **Make the boards true.** A board that disagrees with the tree makes every later spend decision
   wrong, and correcting one costs nothing. This comes first even though it touches no cloud.
2. **Unblock the cadence.** Every later phase is a loop of _dispatch → read → fix_, so the loop's
   period is the programme's period. See decision D1.
3. **The floor, on every scored cloud.** Nothing above the floor is measurable until a cloud
   provisions and converges at all.
4. **Parity ratchets** — fully parallel with 3 and 5, because per-cloud template trees are disjoint
   and touch no credential and no migration. This is where N-way agent parallelism actually lives.
5. **The full bar, per cloud, by dispatch** — blocked on a durable ledger and on that cloud's floor.
6. **Scenario layers, then the CLI bar** — one gate per dispatch, then unset it.
7. **The beta predicates B1–B9.** The CLI-first order that ended in "then UI" is withdrawn by the
   2027-01-31 beta spec; decision D5's qualification of the UI wave is kept as history.

## §2 · Standing decisions

Dated and numbered. Superseded in place, never deleted — a decision whose reasoning has been
overtaken is more useful than a gap.

- **D1 · 2026-08-17 · Real applies may federate from `dev` via a branch-restricted Environment.**
  The nightly's OIDC subjects pin `refs/heads/main`, but the work happens on `dev`, so every
  iteration otherwise serialises on a maintainer promotion — and promoting to `main` to iterate on a
  _test_ also ships the _product_ (release-please, the console and fleet deploys, the CLI release all
  trigger there). So: a GitHub Environment restricted to `dev`, trusted additionally by the e2e
  roles. The platform account's aws-oidc stack (in the private alethialabs-io/ops repo since #7970)
  and `infra/azure-e2e` already support an `environment:` subject;
  `infra/alibaba-e2e`'s trust was verified live on 2026-08-27 and is ALREADY a list, admitting
  both `ref:refs/heads/main` and `environment:e2e-dev`; `infra/gcp-e2e` still needs its scalar
  subject widened.
  **The compensating control is load-bearing**: a branch-protection ruleset on `dev` requiring
  CODEOWNERS review for `.github/workflows/**` and `infra/**` only. Widening the trust is dangerous
  precisely because Mergify auto-lands PRs and CODEOWNERS is advisory off `main`; two globs remove
  that one path and leave every other lane autonomous. Required _reviewers_ stay off — that would
  reintroduce a human in every run, which is the thing being removed. The cron keeps its `main`-only
  ref subject, so scheduled spend does not widen at all.
  **Amended 2026-09-23 (#4942): that ruleset was never created.** No ruleset (`dev`, `staging`,
  `main`) sets `require_code_owner_review` to true (`main` sets false explicitly; `dev` and `staging`
  take the provider default) and all require 0 approvals, and CODEOWNERS is advisory on
  all three branches, not only off `main`. The maintainer ruled to correct the docs rather than add
  the control, so a PR editing `e2e-nightly.yml` can land on `dev` with no human review. What does
  bound the widening is listed at the `environment:` line of `.github/workflows/e2e-nightly.yml`.

- **D2 · 2026-08-17 · The parity axis is the 19 canvas `NodeKind`s; the proof axis is the 11
  provisionable kinds.** The 19 are what the product offers and what `alethia project component
  kinds` lists, with availability driven by one file
  (`apps/console/lib/cloud-providers/unsupported-kinds.ts`). The 11 are the subset a real apply can
  demonstrate in tofu state or as a named Application. The 18 marketplace add-ons are one dimension
  of the proof grid, not a third axis.

- **D3 · 2026-08-17 · All four cloud ceilings are in MVP scope.** Delegating a real DNS zone
  (registrar action) is the highest-leverage single action available: it is the only ceiling failing
  the CLI bar on every cloud, and it is what makes the certificate path provable at all. Hetzner's
  two deferred kinds close. The Azure full-bar quota is checked and raised if needed. Hetzner object
  storage keys and the GCP billing-budgets grant are obtained.

- **D4 · 2026-08-17 · The full bar is dispatch-only; no timer starts it.** The weekly cron fanned the
  whole 11-kind surface across five clouds while the pre-apply cost ceiling was wired for one, and
  bought a standing monthly prepaid resource on alibaba each week. A CI guard now fails the build if
  a scheduled cron resolves to the full bar unless every cloud in the matrix is priced — see #2385,
  which also tracks pricing the four unpriced clouds. Restoring a schedule is a per-cloud decision
  gated on that cloud being priced _and_ having a committed full-bar proof row.

- **D5 · 2026-09-01 · Console UI conformance runs as its own wave, in parallel — the phase ordering
  above is not amended, it is qualified.** §1 puts UI last, and the one-sentence intent says "then,
  and only then, UI". That ordering is about *spend and proof*: a UI phase that competes for the
  five-cloud dispatch budget, the single branch-env slot, or the maintainer's review attention would
  push the proof cells out, and that is still refused.

  `wave:console-ui` (epic #3613) competes for **no cloud dispatch budget** — that is the resource the
  ordering exists to protect, and the one this wave genuinely does not touch. Its recurring gate runs
  in CI rather than against a real cloud, and its instrument half is pure-Node static analysis. Note
  that gate is not free to wire: the config is `apps/console/playwright.config.ts` (there is no root
  copy), Postgres comes from a per-job `services:` block in `ci.yml` rather than from the config, and
  `assertNoDeadZone()` fails a run whose project has no CI job — so the wave needs a NEW ci.yml job,
  which is #3632's scope. "Already boots one" understated that.

  That is the whole of the argument; the two stronger claims an earlier draft made are not true and
  are recorded here as refused rather than quietly dropped:

  - **Its scopes are NOT disjoint from the rest of the tree.** They are mostly `apps/console/**`, but
    #3614 owns a route-manifest module in the shared `scripts` tree, #3617 owns the sandbox env
    scripts, and #3632 owns the CI workflow — and those last two are exactly the shared files a
    disjointness argument would need to exclude. `ci.yml` was edited by e2e/infra/coverage work three
    times last month (#3586, #3457, #3298) and the sandbox env driver (then `scripts/env.sh`, since removed to the private harness) by the isolation-ladder work (#3449).
    Collision is possible and the mitigation is the ordinary one — `scripts/claim-work.sh` refuses an
    overlapping claim — not a property of this wave.
  - **It DOES compete for the maintainer's review attention**, the third protected resource. Four of
    its units (#3628–#3631) carry `class:ui` + `needs:design`, which `.claude/COORDINATION.md`
    defines as human-in-the-loop with a human-gated merge. That is a real cost and it is the one to
    weigh when deciding whether to run this wave now.

  On the branch-env slot: #3633 needs it; #3632 does not (its own body says it costs CI minutes, not
  a sandbox box), so the `#3617 → #3632 → #3633` chain serialises correctly but its middle term is
  ordering, not contention. Those edges live on the board and are hand-maintained — read them there
  rather than trusting this paragraph, which is exactly the "this file ranks; it never claims"
  rule from the preamble.

  The decision is recorded here because the alternative is worse than the reordering: a ledger that
  reads "then, and only then, UI" while a UI wave is being built is a ledger disagreeing with the
  tree, which §1's own first phase exists to prevent. The ordering claim that remains true, and is
  the one worth keeping: **no cell of the proof grid may be deferred for it.**

- **D6 · 2026-11-16 · The exit criteria and the nightly are scored on the clouds the catalog offers,
  and Alibaba Cloud is hidden.** _Its second half — Alibaba Cloud hidden — is **superseded by D7**
  (2026-12-10, founder ruling). Its first half, and the rules below for what a hidden cloud keeps,
  still stand._ The scored set is every cloud
  `packages/core/catalog/catalog.json` can provision and marks `available`. Nothing downstream types
  it: `test/e2e` derives `DemoClouds` from the catalog, the mirror carries the result, the rollup
  renders it, and `scripts/check-e2e-spend-guard.mjs` holds the nightly's scheduled matrix to it in
  both directions.

  A `hidden` cloud is **retired, not deleted**. Its templates, tests and parity-board column stay, so
  its code keeps compiling and keeps being compared. Its proof-ledger rows stay, because the ledger
  is append-only; the rollup reads them and scores none. It stays a dispatch option of
  `.github/workflows/e2e-nightly.yml` with its spend control in force, and no timer runs it.
  Where D3, D4 and D5 say "five", they describe the programme on the day they were written.

  **To bring a cloud back:** mark it `available` in the catalog and run `pnpm gen:catalog`; regenerate
  the mirror (`TestProgrammeExport`) and this file (`pnpm gen:programme`); add it to the scheduled
  matrix literal and drop its override branch — the spend guard fails until the workflow and the
  catalog agree. Those steps are small. Meeting its proof cells again is the real cost, and for
  Alibaba Cloud that includes the prepaid registry purchase #2333 describes, which is a spend
  decision and therefore the maintainer's.

- **D7 · 2026-12-10 · Alibaba Cloud is offered again; the beta is five clouds.** Founder ruling,
  superseding the "Alibaba Cloud is hidden" half of D6. `packages/core/catalog/catalog.json` marks
  `alibaba` `available`, so everything D6 derives from the catalog follows without a list of its own:
  `AVAILABLE_CLOUDS` and `Catalog.OfferedProviders`, the console's cloud pickers, `DemoClouds`, the
  mirror and this file's grids. B1 in `docs/beta/README.md` is exactly `{aws, gcp, azure, hetzner,
  alibaba}`, and the evidence schema's `cloud` enum carries the fifth slug. Per-kind entries the
  catalog marks unsupported on Alibaba (the certificate kind, for one) stay unsupported; restoring the
  cloud does not restore a capability it never had.

  **The scheduled Alibaba leg is unarmed.** The spend guard puts `alibaba` back on the nightly's
  scheduled matrix, because an available cloud must be there. The Alibaba account's payment backstop
  is a personal card and the founder is never billed, so on a scheduled run the leg green-skips
  unless the repository variable `E2E_ALIBABA_NIGHTLY_ARMED` is `1` — the same inert pattern as a
  cloud whose gate variable is unset, and rule R7 of `scripts/check-e2e-spend-guard.mjs` keeps that
  gate in place. Arming waits for Alibaba credits and is the maintainer's decision. Until then the
  Alibaba cells are not met, which is the honest reading. A dispatch remains possible and keeps its
  prepaid refusal.

- **D8 · 2026-12-26 · Alibaba Cloud is parked: the beta is scored on four clouds.** Founder ruling
  ("score four clouds"). The Alibaba provider account is not approved, so Alibaba Cloud leaves the
  scored set until it is, without leaving the product. `docs/beta/parked-clouds.json` is the one place
  a cloud is parked, and every entry carries its date, reason and ruling. A parked cloud stays
  `available` in the catalog, so its templates, provider code, existing connections and dispatch-only
  e2e leg keep working; the connector picker stops listing it to new organizations separately (#10069).
  The programme rollup removes a parked cloud from the scored set and from nothing else: it gets no
  grid row and no cell in B2, B3, B4 or B9, B1 compares the offered set with the schema's clouds with
  the parked cloud taken out of both sides, and its ledger rows, demo steps and nightly REDs are read
  and not counted, as a retired cloud's are. No other predicate, window or rule changes. The generated
  half below names every parked cloud with its reason, so a count over four clouds cannot be read as
  one over five. The scheduled matrix, the spend guard and the evidence schema are unchanged.

  **To bring it back:** delete its line from `docs/beta/parked-clouds.json` and run
  `pnpm gen:programme`.

## §3 · Anti-patterns

Each one is a mistake this repo has already paid for.

- **Never hand-edit below the marker.** Status is derived. `pnpm gen:programme` regenerates it, and
  CI diff-gates the result — a typed number is a number that will rot.
- **Never write status into the intent half.** The rollup greps for verdict glyphs, derived counts and
  "is green"/"is proven" phrasing, and fails the build. If it trips on a _definition_ rather than a
  claim, reword the definition imperatively ("every cell must carry a proof") rather than loosening
  the guard — the phrasing is cheaper to change than the protection. That grep
  is the only structural reason a sixteenth hand-maintained board cannot re-emerge inside this file.
- **Never promote a cell by asserting it.** A proof is a surviving ledger claim plus a bundle that
  exists. Four rows once claimed PASS on runs that had skipped at the gate, and had to be retracted.
- **Never correct a ledger row in place.** Append a `RETRACTED` row naming what it supersedes and the
  evidence that invalidates it. History is not rewritten.
- **Never widen a ceiling to clear a red.** A ceiling is a fact about a cloud. If a chart in this
  repo backs the capability, it is our debt and must read as debt.
- **Never re-derive programme state by exploring the tree.** That burns the context this file exists
  to save, and produces a second, unreviewed answer that will disagree with this one.
- **Never turn a cloud gate on from an agent session.** Enabling real spend is the maintainer's.
  Surface it and stop.

## §4 · How the live half stays honest

Two things cannot be derived from the tree — **whether a gate variable is set**, and **whether a cited
issue is still open**. Both now come from `docs/testing/programme-snapshot.json`, refreshed by
`.github/workflows/programme.yml` (which opens a PR; it never pushes) and carrying variable and secret
**names only, never values**.

The snapshot is a *committed file*, so everything downstream stays a deterministic function of the
tree and the PR diff gate never depends on a live GitHub read. Three rules keep it from lying:

- **`unknown` never collapses.** With no snapshot, a gate is not "unwired" and a red is not "stale" —
  a cell may not be reclassified on the strength of a file nobody fetched.
- **A closed citation is information, not a lint.** A cell whose last verdict is FAIL but whose issue
  is closed has had its cause fixed and needs a **re-run**, so it renders `stale` and ranks first — a
  re-run is the cheapest action available. The ledger row is append-only and is never rewritten: it
  was true when written; what was wrong was reading it as open work.
- **Staleness is an error eventually.** A broken refresh produces no signal at all, so the age lives
  in the snapshot: it warns past 48 hours and **fails past 7 days**.

A gate the workflow *derives from the dimension* (`ALETHIA_E2E_MAX_CONFIG`, `_ALL_ADDONS`, `_SOAK`)
is never reported unwired — there is no variable to set, and a dispatch reaches it. Only a gate a
maintainer must actually wire can be `unwired`, and a gate the workflow never mentions is
`no vehicle`, which is a different remedy.

## §5 · The CLI programme — epic #3612

The CLI half of predicate B3 asks for a `cli-demo` proof row per cloud (it was MVP predicate #4). Reaching it is not one unit of work, so it
is decomposed as a programme, and **#3612** is the umbrella: the census it starts from, the rulings
the maintainer has made, the wave ordering, and the resume protocol.

Two things sit under that predicate, and only the first is obvious:

- **The CLI cannot be driven comfortably.** The bar asks whether `alethia <cmd> --help` exits 0,
  which the enterprise-demo tutorial satisfies while asking a reader to hand-assemble a four-field
  colon tuple three times and copy four opaque IDs between commands. So a `cli_ux` ratchet **will
  join** `cli_gap` — it is not declared yet, and §0's ceiling table is the place it becomes real,
  in the wave that implements it. Its intended numbers: copied placeholders in the golden-path
  docs, commands with no interactive path, entries in the CLI surface allowlist, and `Mirrors the
  Go X` claims with no mechanism behind them. Each may only decrease, and each must fail loudly at
  a zero census.
- **The CLI and the console are two implementations of one product.** A census of pure-logic pairs
  found rules written twice on both sides, several of them disagreeing — including both ends of a
  fail-closed gate and a path-traversal grammar looser than the shared one beside it. The tally
  lives on #3612, where closing a lane updates it; a number typed here would be stale the first
  time a wave lands and nothing would regenerate it.

Sharing is decided by what the thing *is*, not by which language reached it first. Data — enums,
vocabulary, regexes, limits, tokens — is codegen'd TS to Go and diff-gated. An algorithm gets a
generated conformance table both sides are tested against, because what must agree is the output.
A struct crossing the wire gets a fixture plus a strict decode in both directions.

**Direction follows authority.** The console owns formatting, so TypeScript generates the formatter
table; Go owns the apply gate, so Go generates the compat fixture. And the CLI's own validation is
a provable subset: it may only ever reject what the server would certainly reject, so drift can
make it too permissive — which the server catches — but never too strict.

Work is claimed from the board, never hand-picked: `scripts/coordinate.sh --report`, then
`scripts/claim-work.sh --class backend`.

<!-- BEGIN GENERATED: programme-rollup · tree-derived · DO NOT EDIT BELOW -->

## Beta predicates — B1 to B9

**4 of 9 beta predicates are met.** 5 not met · 0 not measured. Evaluated on this tree at the snapshot instant **2027-01-01T16:57:29Z**, over the 4 scored clouds: `aws`, `gcp`, `azure`, `hetzner`.

**Parked, not scored:** `alibaba` since 2026-12-26 — provider account pending; returns to the scored set when approved (founder ruling 2026-12-26: score four clouds). The catalog still offers it, so the organizations using it keep working, but it has no cell in any predicate below: a per-cloud predicate met on all 4 is not met on 5. It returns to the scored set when its line is deleted from `docs/beta/parked-clouds.json`.

The predicates are defined in `docs/beta/README.md`; this section only evaluates them. `not measured` is not met: it means the instrument does not exist yet, or reads something the tree and the snapshot do not carry. Evidence records read: **11**.

| # | predicate | state |
|---|---|:---:|
| B1 | The offered clouds are exactly the scored set | ✅ met |
| B2 | Golden path observed on production | ❌ not met |
| B3 | Same path from the CLI and through an outside agent | ❌ not met |
| B4 | A full-bar real-apply proof | ❌ not met |
| B5 | Paid plans are open, with live evidence | ❌ not met |
| B6 | Legal set published at sealed versions, including beta terms | ✅ met |
| B7 | Operations: backup, restore drill, public hosts | ✅ met |
| B8 | Editions meet their own predicates | ❌ not met |
| B9 | Nothing left standing; nightly green | ✅ met |

| cloud | B2 | B3 | B4 | B9 |
|---|:---:|:---:|:---:|:---:|
| **aws** | ❌ not met | ❌ not met | ✅ met | ✅ met |
| **gcp** | ❌ not met | ❌ not met | ❌ not met | ✅ met |
| **azure** | ❌ not met | ✅ met | ✅ met | ✅ met |
| **hetzner** | ✅ met | ✅ met | ✅ met | ✅ met |

<details><summary>Why, per predicate</summary>

- **B1** ✅ met
  - offered set: ✅ met — Go (`Catalog.OfferedProviders`, via the mirror) and TypeScript (`AVAILABLE_CLOUDS`) both offer {alibaba, aws, azure, gcp, hetzner}, less {alibaba} parked (alibaba since 2026-12-26, `docs/beta/parked-clouds.json`): exactly the scored set {aws, azure, gcp, hetzner}
- **B2** ❌ not met
  - aws: ❌ not met — no B2 record
  - gcp: ❌ not met — no B2 record
  - azure: ❌ not met — no B2 record
  - hetzner: ✅ met — `apps/console/docs/qa/prod-runs/2026-12-11-2212.md` (2026-12-11T22:12:00Z) passed inside the window; build `e5f803a711e6` is on `main`
- **B3** ❌ not met
  - aws CLI: ✅ met — `demos/proofs/aws/20260930T061330Z`
  - aws agent: ❌ not met — no agent-path record
  - gcp CLI: ✅ met — `demos/proofs/gcp/20260930T065516Z`
  - gcp agent: ❌ not met — no agent-path record
  - azure CLI: ✅ met — `demos/proofs/azure/20260930T095658Z`
  - azure agent: ✅ met — `docs/beta/evidence/b3/2026-12-10-azure-agent.md` (2026-12-10T20:34:10Z) · substrate `real` · approved by the operating agent, on the maintainer's instruction
  - hetzner CLI: ✅ met — `demos/proofs/hetzner/20260930T011519Z`
  - hetzner agent: ✅ met — `docs/beta/evidence/b3/2026-12-11-hetzner-agent.md` (2026-12-11T13:00:21Z) · substrate `real` · approved by the operating agent, on the maintainer's instruction
- **B4** ❌ not met
  - aws: ✅ met — `demos/proofs/aws/20261224T171100Z`
  - gcp: ❌ not met — no successful bundle with `dimension: full`
  - azure: ✅ met — `demos/proofs/azure/20261225T215844Z`
  - hetzner: ✅ met — `demos/proofs/hetzner/20261222T173711Z`
- **B5** ❌ not met
  - paid state: ❌ not met — `PAID_MARKETS` is empty, so `paidLaunchState()` is not `open` (announced for: no date); decision M15 counts `announced` as not met
  - live evidence: ❌ not met — no B5 live-billing record
- **B6** ✅ met
  - sealed register: ✅ met — `terms` is sealed at 2026-12-30; the hashes themselves are held by `pnpm check:legal-hashes` and `pnpm check:legal-set` in CI
  - beta terms: ✅ met — `terms` 2026-12-30 carries the beta and no-SLA wording; `pnpm check:legal-set` holds its quotes to the source
- **B7** ✅ met
  - off-box backup: ✅ met — newest complete copy `20270101T023636Z` finished 2027-01-01T02:36:43Z, 14.3 h before 2027-01-01T16:57:29Z (backup-status.yml run 53105972862 at 2027-01-01T07:19:51Z)
  - restore drill: ✅ met — `docs/beta/evidence/b7/2026-12-28-restore-drill.md` (2026-12-28T17:15:19Z) · 183s · tombstones replayed
  - public hosts: ✅ met — every check passed, including installer and status-page — 13/13 checks against https://alethialabs.io at 2027-01-01T16:52:46.228Z, 0 d before 2027-01-01T16:57:29Z (deploy-console.yml run 53166657902 at 2027-01-01T16:52:50Z, 6b033ac)
- **B8** ❌ not met
  - hosted: ❌ not met — derived from B2 and B7: B2 not met (clouds: aws unmet, gcp unmet, azure unmet)
  - enterprise: ✅ met — `docs/beta/evidence/b8/2026-12-15-enterprise.md` (2026-12-15T09:42:19Z)
  - self-hosted: ✅ met — `docs/beta/evidence/b8/2026-12-16-self-hosted.md` (2026-12-16T13:12:00Z)
- **B9** ✅ met
  - aws reaper: ✅ met — run 53161204595 at 2027-01-01T16:13:10Z reclaimed 2 orphan run(s) / 2 resource(s), then verified clean
  - gcp reaper: ✅ met — run 53161204595 at 2027-01-01T16:13:10Z found no orphan runs and verified clean
  - azure reaper: ✅ met — run 53161204595 at 2027-01-01T16:13:10Z found no orphan runs and verified clean
  - hetzner reaper: ✅ met — run 53161204595 at 2027-01-01T16:13:10Z found no orphan runs and verified clean
  - nightly 6 of 7: ✅ met — 7 of the last 7 scheduled run(s) green on aws, gcp, azure, hetzner

</details>

## Acceptance item A3 — five outside developers, unaided

**A3: ? not measured** — 0 run(s) recorded, 0 passed, median minutes to first plan none; A3 needs 5 runs. Not one of B1–B9 and in no count above. Read from the A3 records in `docs/beta/evidence/a3/` (docs/beta/README.md, "Where records live").

## Beta exit predicates — B10 to B19 (proposed)

**0 of 10 exit predicates are met.** 10 not met · 0 not measured. Proposed additions to B1–B9, one per line of the final-beta exit checklist; not in the B1–B9 count above. B10 and B18 are read from proof bundles accepted by `demos/proofs/check-proof-integrity.sh`, B14 from the A3 records, the rest from records in `docs/beta/evidence/`, one directory per predicate (b11, b12, …). Exit records read: **0**.

| # | line | predicate | state |
|---|---|---|:---:|
| B10 | E2 | The golden run passed on every beta cloud, on main, within 31 days | ❌ not met |
| B11 | E3 | The golden run passed through MCP and the CLI alone, approved by a person | ❌ not met |
| B12 | E5 | A 30-day soak passed on every beta cloud | ❌ not met |
| B13 | E6 | Nothing offered is unbuilt or unproven without saying so | ❌ not met |
| B14 | E13 | Five outside developers reached a running app unaided | ❌ not met |
| B15 | E16 | A cold agent and a shell-only agent each reached a running app without getting stuck | ❌ not met |
| B16 | E17 | Every change is recorded once, with who asked, who acted and who approved | ❌ not met |
| B17 | E18 | The release rule is a safe default the team controls | ❌ not met |
| B18 | E19 | Hetzner production keeps serving with one control-plane node down | ❌ not met |
| B19 | E20 | A second delivery engine is an integration, not a rewrite | ❌ not met |

| cloud | B10 | B11 | B12 |
|---|:---:|:---:|:---:|
| **aws** | ❌ not met | ❌ not met | ❌ not met |
| **gcp** | ❌ not met | ❌ not met | ❌ not met |
| **azure** | ❌ not met | ❌ not met | ❌ not met |
| **hetzner** | ❌ not met | ❌ not met | ❌ not met |

<details><summary>Why, per exit predicate</summary>

- **B10** (E2, the `golden` dimension of e2e-nightly.yml) ❌ not met
  - aws: ❌ not met — no successful bundle with `dimension: golden`
  - gcp: ❌ not met — the golden dimension does not run on gcp (it runs on aws, azure, hetzner); gcp is not a beta cloud until it is parked in `docs/beta/parked-clouds.json` or its golden run passes
  - azure: ❌ not met — no successful bundle with `dimension: golden`
  - hetzner: ❌ not met — no successful bundle with `dimension: golden`
- **B11** (E3, R-GOLDEN-AGENT records (#10730)) ❌ not met
  - aws: ❌ not met — no B11 record — R-GOLDEN-AGENT records (#10730)
  - gcp: ❌ not met — no B11 record — R-GOLDEN-AGENT records (#10730)
  - azure: ❌ not met — no B11 record — R-GOLDEN-AGENT records (#10730)
  - hetzner: ❌ not met — no B11 record — R-GOLDEN-AGENT records (#10730)
- **B12** (E5, R-SOAK records (#10734)) ❌ not met
  - aws: ❌ not met — no B12 record — R-SOAK records (#10734)
  - gcp: ❌ not met — no B12 record — R-SOAK records (#10734)
  - azure: ❌ not met — no B12 record — R-SOAK records (#10734)
  - hetzner: ❌ not met — no B12 record — R-SOAK records (#10734)
- **B13** (E6, the offer gate (#10732)) ❌ not met
  - offer gate: ❌ not met — no B13 record — the offer gate (#10732)
- **B14** (E13, A3 records with `minutesToApp`) ❌ not met
  - outside developers: ❌ not met — 0 A3 run(s), 0 reached a running app, median minutes to first plan none; B14 needs 5 runs
- **B15** (E16, R-COLD-AGENT records (#10730)) ❌ not met
  - cold-agent: ❌ not met — no B15 record — R-COLD-AGENT records (#10730)
  - shell-only: ❌ not met — no B15 record — R-COLD-AGENT records (#10730)
- **B16** (E17, the event census (#10665)) ❌ not met
  - event census: ❌ not met — no B16 record — the event census (#10665)
- **B17** (E18, release-rule tests (#10676)) ❌ not met
  - release rule: ❌ not met — no B17 record — release-rule tests (#10676)
- **B18** (E19, the Hetzner golden bundle's G-HA step (#10731)) ❌ not met
  - hetzner: ❌ not met — no successful bundle with `dimension: golden`
- **B19** (E20, the delivery conformance suite (#10703)) ❌ not met
  - delivery conformance: ❌ not met — no B19 record — the delivery conformance suite (#10703)

</details>

## Where the programme actually is

**28 of 32 proof cells are proven.** 0 failing · 1 contested (the ledger and the board disagree) · 0 stale (cause fixed, needs a re-run) · 0 blocked · 3 never run.

A cell is `proven` only when the proof ledger's surviving claim is PASS **and** its bundle is a committed path that exists. A PASS carrying an expiring CI run tag is not a proof — that is why every 2026-07-22 row was retracted, and the rule is enforced here rather than remembered.

### Proof grid — cloud × dimension

| cloud | floor | all kinds | 18 add-ons | GitOps repos | BYO-IaC | access | Starter templates | golden app | CLI-driven |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **aws** | ⚠️ | ✅ | ✅ | ✅ | ✅ | ✅ | — | · | ✅ |
| **gcp** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — | — | ✅ |
| **azure** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — | · | ✅ |
| **hetzner** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | · | ✅ |

Legend: ✅ proven · ❌ failing · ⛔ blocked · · never-run · ♻️ stale · ⚠️ contested · — ceiling · 🔶 deferred · 💰 cost

**Parked, not scored:** `alibaba` — parked 2026-12-26: provider account pending; returns to the scored set when approved (founder ruling 2026-12-26: score four clouds). The catalog still offers a parked cloud, so its connections, templates and dispatch-only e2e leg keep working; `docs/beta/parked-clouds.json` only takes it out of the count. It has no row above and no cell in any count below: every per-cloud figure in this file is out of 4 scored clouds, not the 5 the catalog offers. Ledger rows naming one: 2 · demo steps scoped only to one: 1 — read and checked, never counted. Deleting its line from that file and regenerating puts its row back.

<details><summary>Every cell that has any evidence at all</summary>

- `aws/floor` **contested** — ledger 2026-09-30, bundle `demos/proofs/aws/20260930T194843Z` — but #10777 is OPEN and was filed 2026-12-31, AFTER the 2026-09-30 run that proved it
- `aws/maxconfig` **proven** — ledger 2026-08-26, bundle `demos/proofs/aws/20260826T114712Z`
- `aws/addons` **proven** — ledger 2026-08-30, bundle `demos/proofs/aws/20260830T100243Z`
- `aws/gitops` **proven** — ledger 2026-08-28, bundle `demos/proofs/aws/20260828T142417Z`
- `aws/byo-iac` **proven** — ledger 2026-08-28, bundle `demos/proofs/aws/20260828T155743Z`
- `aws/day2` **proven** — ledger 2026-08-28, bundle `demos/proofs/aws/20260828T190408Z`
- `aws/templates` **ceiling** — Starter templates runs on hetzner only — proven once, as cheaply as possible, by #4113's decision — the tutorial does not change per cloud
- `aws/cli-demo` **proven** — ledger 2026-09-30, bundle `demos/proofs/aws/20260930T061330Z`
- `gcp/floor` **proven** — ledger 2026-09-30, bundle `demos/proofs/gcp/20260930T190822Z`
- `gcp/maxconfig` **proven** — ledger 2026-08-28, bundle `demos/proofs/gcp/20260828T124233Z`
- `gcp/addons` **proven** — ledger 2026-08-29, bundle `demos/proofs/gcp/20260829T093816Z` (⚠️ argocd counts unmeasured: pre-#3281 binary (A0.6's convergence loop wrote no summary); the assertion DID run and pass — run 33243600150 logs `all 20 asserted ArgoCD Applications are Healthy+Synced (1 withheld)`)
- `gcp/gitops` **proven** — ledger 2026-08-25, bundle `demos/proofs/gcp/20260825T200519Z`
- `gcp/byo-iac` **proven** — ledger 2026-08-28, bundle `demos/proofs/gcp/20260828T110456Z`
- `gcp/day2` **proven** — ledger 2026-08-26, bundle `demos/proofs/gcp/20260825T210602Z`
- `gcp/templates` **ceiling** — Starter templates runs on hetzner only — proven once, as cheaply as possible, by #4113's decision — the tutorial does not change per cloud
- `gcp/golden` **ceiling** — golden app runs on aws, azure, hetzner only — the beta clouds; Google Cloud is shown as coming until its golden run can pass
- `gcp/cli-demo` **proven** — ledger 2026-09-30, bundle `demos/proofs/gcp/20260930T065516Z`
- `azure/floor` **proven** — ledger 2026-09-29, bundle `demos/proofs/azure/20260929T103904Z`
- `azure/maxconfig` **proven** — ledger 2026-08-27, bundle `demos/proofs/azure/20260827T211849Z`
- `azure/addons` **proven** — ledger 2026-08-30, bundle `demos/proofs/azure/20260830T005214Z`
- `azure/gitops` **proven** — ledger 2026-08-26, bundle `demos/proofs/azure/20260825T210320Z`
- `azure/byo-iac` **proven** — ledger 2026-08-27, bundle `demos/proofs/azure/20260827T204358Z`
- `azure/day2` **proven** — ledger 2026-08-26, bundle `demos/proofs/azure/20260825T235236Z`
- `azure/templates` **ceiling** — Starter templates runs on hetzner only — proven once, as cheaply as possible, by #4113's decision — the tutorial does not change per cloud
- `azure/cli-demo` **proven** — ledger 2026-09-30, bundle `demos/proofs/azure/20260930T095658Z`
- `hetzner/floor` **proven** — ledger 2026-09-30, bundle `demos/proofs/hetzner/20260930T124805Z`
- `hetzner/maxconfig` **proven** — ledger 2026-08-29, bundle `demos/proofs/hetzner/20260829T105705Z`
- `hetzner/addons` **proven** — ledger 2026-08-29, bundle `demos/proofs/hetzner/20260829T085104Z`
- `hetzner/gitops` **proven** — ledger 2026-08-25, bundle `demos/proofs/hetzner/2026-08-25T175213Z`
- `hetzner/byo-iac` **proven** — ledger 2026-08-27, bundle `demos/proofs/hetzner/20260827T210204Z`
- `hetzner/day2` **proven** — ledger 2026-08-25, bundle `demos/proofs/hetzner/20260825T192100Z`
- `hetzner/templates` **proven** — ledger 2026-10-01, bundle `demos/proofs/hetzner/20261001T200301Z`
- `hetzner/cli-demo` **proven** — ledger 2026-09-30, bundle `demos/proofs/hetzner/20260930T011519Z`

</details>

### The mechanical next

**`aws/floor`** — contested. ledger 2026-09-30, bundle `demos/proofs/aws/20260930T194843Z` — but #10777 is OPEN and was filed 2026-12-31, AFTER the 2026-09-30 run that proved it

Failing cells rank above never-run ones: a red cell already has a diagnosed cause and costs nothing new to re-drive, where a never-run cell needs its gate enabled first. This RANKS; it never claims — `scripts/claim-work.sh` claims.

<details><summary>The next 10</summary>

1. `aws/floor` — contested
1. `aws/golden` — never_run
1. `azure/golden` — never_run
1. `hetzner/golden` — never_run

</details>

### Capability surface

**Proof grid (11 provisionable kinds × 4 clouds = 44 cells):** 37 carried by tofu · 7 carried in-cluster · 0 cloud ceilings · **0 deferred (our debt)** · 0 excluded by cost.

**Parity grid (19 canvas NodeKinds × 4 clouds):** every cloud backs every kind.

### Driven from the CLI

**28 steps CLI-driven · 0 CLI gaps (our debt) · 3 cloud ceilings · 1 console by design.**

The CLI debt is **zero** — every remaining blocker is a thing the cloud offers no API for, not a thing Alethia has not built. That distinction is the one worth carrying into a demo.

⚠️ Reachability only. The bar asserts the command surface resolves; it does **not** provision, and its real-binary half runs only when `E2E_CLI_DEMO` is set.

| step | verdict | clouds | issue |
|---|---|---|---|
| `hetzner-s3-keys` | cloud_manual | hetzner | #2332 |
| `dns-delegation` | cloud_manual | all | #1773 |
| `gcp-budget-publisher` | cloud_manual | gcp | #1871 |

### Gate reality

Whether a dimension can run at all. A gate the workflow never mentions cannot be turned on by setting a variable.

**Which clouds can provision at all.** A leg whose gate is unwired green-skips every night.

| cloud | gate | state | evidence |
|---|---|:---:|---|
| **aws** | `E2E_AWS_ROLE_ARN` | ✅ wired | a leg reached the gate — run 53168523563 |
| **gcp** | `E2E_GCP_WIF_PROVIDER` | ✅ wired | a leg reached the gate — run 53128902488 |
| **azure** | `E2E_AZURE_CLIENT_ID` | ✅ wired | a leg reached the gate — run 53168527851 |
| **hetzner** | `HCLOUD_TOKEN` | ✅ wired | a leg reached the gate — run 53168531971 |

**Which dimensions can run.** A gate the nightly never mentions has no vehicle — setting a variable would not turn it on.

| dimension | gate | state | what it proves |
|---|---|:---:|---|
| floor | `(the cloud gate alone)` | n/a | real apply → cluster_ready → ArgoCD Healthy+Synced over the derived app set |
| all kinds | `ALETHIA_E2E_MAX_CONFIG` | ✅ by dimension: `ALETHIA_E2E_MAX_CONFIG` | every kind this cloud offers lands in tofu state (or converges as its named Application) |
| 18 add-ons | `ALETHIA_E2E_ALL_ADDONS` | ✅ by dimension: `ALETHIA_E2E_ALL_ADDONS` | all 18 marketplace add-ons Healthy+Synced |
| GitOps repos | `E2E_ARGO_APPS_REPO + E2E_GIT_APP_CLIENT_ID + E2E_GIT_APP_PRIVATE_KEY` | ? unknown: `E2E_ARGO_APPS_REPO`<br>? unknown: `E2E_GIT_APP_CLIENT_ID`<br>? unknown: `E2E_GIT_APP_PRIVATE_KEY` | a customer apps-destination repo and a BYO Helm chart converge, and each manages at least one real resource |
| BYO-IaC | `ALETHIA_E2E_BYO_IAC` | ✅ by dimension: `ALETHIA_E2E_BYO_IAC` | a customer OpenTofu root module is refused when unsafe, applied through the state proxy, drifts, heals and destroys — with state cleared |
| access | `ALETHIA_E2E_SOAK (dimension) / E2E_DAY2_ACCESS` | ✅ by dimension: `ALETHIA_E2E_SOAK`<br>? unknown: `E2E_DAY2_ACCESS` | a real access path beyond the soak — kubeconfig / ArgoCD surface |
| Starter templates | `ALETHIA_E2E_TEMPLATES` | ✅ by dimension: `ALETHIA_E2E_TEMPLATES` | alethia-starter-apps, -chart and -ai each converge at their template commit through the documented path, on one cluster |
| golden app | `ALETHIA_E2E_GOLDEN` | ✅ by dimension: `ALETHIA_E2E_GOLDEN` | the golden app from its repository to https://web.<domain> through the product — scanned, priced, approved, applied, built, delivered, reached, shipped — every step passed |
| CLI-driven | `ALETHIA_E2E_CLI_DEMO_PROVISION` | ✅ by dimension: `ALETHIA_E2E_CLI_DEMO_PROVISION` | a floor-shaped cluster provisioned through the real `alethia` binary rather than a seeded job row — the ACTOR, not the surface area |

⚠️ **The gate inventory is stale.** It was observed **2026-09-08T16:35:27Z**, more than 7 days before this snapshot was derived, so every **declared** gate above reads `unknown` rather than asserting a variable that may since have been deleted. An **observed** gate — a leg that actually got past it — still wins in both directions. The nightly's token cannot list repo variables or secrets at all, so the inventory only refreshes on a run carrying a PAT.

### Open REDs

No cell is failing or blocked.
### ⚠️ Contested — proven by the ledger, contradicted by a red

A nightly that goes red files an **issue** and writes **no ledger row**. So from the ledger's point of view that failure never happened, and a cell proven earlier stays ✅ forever: PASS is durable, a later FAIL is invisible. That makes the grid a **high-water mark** presented as current state, in the one direction that overstates — which is the thing this whole file exists to prevent.

| cell | proven by a run dated | red | filed | red's state |
|---|:---:|---|:---:|---|
| `aws/floor` | 2026-09-30 | #10777 | 2026-12-31 | open |

`contested` takes **no side**. Whether a later red is a flake or a regression needs someone to read the run, and guessing either way is worse than naming the contradiction. It claims only what is derivable — the two sources disagree, so the ✅ is not trustworthy right now.

**Two human acts clear it, and either one is fine:** close the issue if that run was a flake, or append a `FAIL` row for it if it was not. The next derivation picks the answer up.

A row marked **closed … inside this refresh window** is a red that was filed and closed between two snapshots, so it was never in anybody's `open_issues` and no derivation ever saw it. It is shown once, here, and clears on the next refresh — the closing act has already happened. That is the whole of it: a red is evidence whether or not its issue is still open, and `0 failing` is a claim about **today**.


### Orphan reaper — nothing standing

**4 of 4 clouds are verified clean.** A real reclaim result stays current for 48 hours.

A run that reclaimed an orphan may still finish clean; the incident counts remain visible. Dry runs, skipped gates, failed or missing logs, unverifiable checks and unattributable resources never count as clean.

| cloud | state | durable evidence |
|---|:---:|---|
| **aws** | ✅ clean | run 53161204595 at 2027-01-01T16:13:10Z reclaimed 2 orphan run(s) / 2 resource(s), then verified clean |
| **gcp** | ✅ clean | run 53161204595 at 2027-01-01T16:13:10Z found no orphan runs and verified clean |
| **azure** | ✅ clean | run 53161204595 at 2027-01-01T16:13:10Z found no orphan runs and verified clean |
| **hetzner** | ✅ clean | run 53161204595 at 2027-01-01T16:13:10Z found no orphan runs and verified clean |

### Blocked on a human

- #9890 — e2e nightly: alibaba RED (floor)
- #9403 — e2e nightly: 1 of 5 clouds are not enabled
- #9114 — EDN-H10 follow-up: S3-hosted AWS Launch Stack button; release-please bumps the one-click page's tag
- #9059 — First plan on OpenTofu 1.13 for every live environment shows no changes (IAC-P1d, coordinator-run)
- #8788 — Self-hosted Alethia on the Azure, AWS and Google Cloud marketplaces: spec
- #8781 — Azure Marketplace SaaS listing: spec, then build
- #8780 — Publisher verification for Alethia's multi-tenant Entra apps
- #8779 — Entra app gallery: list Alethia for SSO now (SCIM added later)
- #8778 — Microsoft ISV Success: apply now that Partner Center is verified
- #8653 — EDN-E7c Entra gallery listing: tutorial page and submission
- #8275 — DMARC ramp: step 2 to p=reject on/after 2026-12-28 (quarantine live since 2026-12-14)
- #8072 — delete the hosted deploy from public: deploy/prod, deploy/analytics, infra/cp-hetzner, the assemble-env script, the key check and the fallback deploy job
- #8069 — publish-images: rename deploy-console, dispatch the ops deploy with the CI App token, keep the public deploy job dispatch-only as a two-week fallback
- #8066 — delete the in-tree фактура/NRA copy, the setup and operator scripts, packages/nra and @react-pdf/renderer; prune the ledger
- #8065 — flip prod to the console-hosted overlay image: publish-images dispatches the hosted overlay build and the prod compose pins console-hosted:<sha>
- #8057 — delete the private hooks and skills from public; settings.json registers only the public hooks; allowlist .gitignore for .claude/ and .agents/
- #8056 — delete the company-ops docs and the board, programme and credential tooling from public; pnpm entries become harness.sh shims
- #6947 — EA-8 Open the paid Early Access cells (maintainer's switch)
- #6916 — REL-L14 Full-bar proof refresh
- #6915 — REL-L18 Managed-runner proof on the four launch clouds in production
- #6863 — AGT-L6 Client matrix and conformance
- #5235 — test(fabric): prove the enterprise demo on azure — blocked on the e2e subscription's 10-vCPU regional quota
- #4923 — epic(ownership): ALETHIA LABS EDPK takes possession — chain of title, the notices that disagree, the ee/ repository boundary, and public-repo licensing
- #4903 — infra(e2e): all three e2e IAM stacks have NO remote state — one laptop holds the only copy, and their declared backends do not exist
- #2384 — e2e nightly: alibaba RED (full-bar)
- #2283 — probe(alibaba-cr): does an AUTO scan rule fire with no VPC endpoint? (#2265 shipped the wiring, not the proof)
- #1268 — test(e2e): cross-account keyless cloud-SM in-cluster read — AWS/GCP/Azure/Alibaba (main-gated)

### Debt ratchets

| board | recorded debt |
|---|---|
| `infra/offer-exclusions.yaml` | exclusions: 26 · baseline: 6 · wired: 2 · carried_in_cluster: 6 |
| `infra/config-carriage-exclusions.yaml` | exclusions: 38 · baseline: 1 · wired: 2 · carried_in_cluster: 6 |
| `infra/template-parity-exclusions.yaml` | exclusions: 0 · baseline: 313 · uniform: 40 |
| `apps/console/e2e/gate-baseline.json` | failed: 0 · fixme: 0 · skip: 0 |

### Provenance

Every number above is derived from these, and from nothing else:

- `test/e2e/generated/programme.json`
- `demos/proofs/provisioning-e2e-log.md`
- `.github/workflows/e2e-nightly.yml`
- `scripts/e2e/resolve-dimension.sh`
- `apps/console/lib/cloud-providers/unsupported-kinds.ts`
- `demos/proofs/<cloud>/<stamp>/`
- `docs/testing/programme-snapshot.json`
- `docs/beta/evidence-schema.json`
- `packages/cloud-catalog/src/generated.ts`
- `packages/legal/src/paid-markets.ts`
- `packages/legal/src/launch.ts`
- `docs/legal/legal-set.json`
- `apps/console/docs/qa/prod-runs/`
- `docs/beta/evidence/<record kind>/`

Live board snapshot: taken **2027-01-01T16:57:29Z** — refreshed by `.github/workflows/programme.yml`, which opens a PR rather than pushing. Warns past 48h, fails past 7 days.

The timestamp is printed VERBATIM from the snapshot, never as an age. An age is computed from the current clock, so it would drift with no change to any input and make this diff-gated region stale an hour after every refresh — redding CI for everyone. The clock is only ever used to FAIL on a snapshot older than 7 days, which is a deliberate exception: a refresh that has silently stopped produces no other signal.

Gate inventory observed: **2026-09-08T16:35:27Z** — carried forward on every refresh whose token cannot list repo variables or secrets. Past 7 days behind the snapshot it stops being a measurement of today, and every declared gate degrades to `unknown`.

Ledger rows read: **82** · surviving claims: **32** (a `RETRACTED` row voids a claim rather than replacing it, so surviving < rows is expected).

_Generated by `scripts/programme-rollup.mjs`. Do not edit below the marker — run `pnpm gen:programme`._

<!-- END GENERATED: programme-rollup -->
