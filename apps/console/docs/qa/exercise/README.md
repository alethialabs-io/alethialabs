# The exploratory "break it" run (layer e) — charters and run records

This directory is the public half of layer (e) of the product exercise: the charters an agent runs,
and the record of each run. The design is the signed-off wave spec in the management repository,
`spec/features/beta-2027-01-31/product-exercise.md`, §4.5 and §11 (rulings D1, D3, D5). Unit PX-L6,
#9384.

The agent's procedure — how to pick a charter, drive the browser, the CLI and an MCP client, write
the ledger and file it — is the private harness skill `skills/product-exercise/SKILL.md` in the
harness repository. It is private because it names the production test organization, the test
mailbox and the box. Everything needed to READ a run is here.

| Path | What it is |
|---|---|
| `charters/C01-first-hour.md` … `charters/C12-copy-and-docs.md` | The twelve charters. Each states its goal, where it runs, its steps, its oracle (what counts as broken), its severity guide and the inventory refs its findings use. |
| `runs/<date>-<label>.md` | One record per run: what ran, what did not and why, and every finding with the issue it became. |
| `runs/<date>-<label>.findings.jsonl` | That run's public ledger, one finding per line (`docs/exercise/findings.schema.json`). |

## The denominator is twelve charters

The findings schema accepts `C1`..`C12` and nothing else, so the twelve below ARE the denominator
of predicate X6 (spec §2.3). A surface family is not a thirteenth charter; it is a row of this
table saying which charters exercise it.

| Surface family | Charters that exercise it |
|---|---|
| Sign-up → organization → project, every starting point, every cloud (plan only) | C1, C8 |
| The React Flow canvas | C5, C2 (two tabs), C4 (reload mid-save) |
| Filters and lists | C6, C4 (back/forward) |
| The CLI, every command | C12 (contract and docs), C9 (one truth), C3 (hostile input), C7 (refusals) |
| The MCP tools | C9, C7 (scope refusals), C12 (tool reference and server instructions) |
| GitHub flows | C10 |
| State and race probes | C2, C4, C9 |
| Performance observations | C11 (degraded), and every charter records the timings it saw against `apps/console/perf-budgets.yaml` |

| # | Charter | Runs on (D1) | Needs |
|---|---|---|---|
| C1 | [First hour](charters/C01-first-hour.md) | prod test org, fresh account | test mailbox, Chrome |
| C2 | [Wrong order](charters/C02-wrong-order.md) | **box** (destructive) | a box slot, Chrome |
| C3 | [Hostile input](charters/C03-hostile-input.md) | prod test org | Chrome, CLI |
| C4 | [Back, reload, offline](charters/C04-back-reload-offline.md) | **box** (destructive) | a box slot, Chrome |
| C5 | [Canvas abuse](charters/C05-canvas-abuse.md) | prod test org | Chrome |
| C6 | [Filters](charters/C06-filters.md) | prod test org | Chrome, a second org |
| C7 | [Permissions](charters/C07-permissions.md) | prod test org | member, viewer and operator accounts; MCP tokens per scope |
| C8 | [Limits](charters/C08-limits.md) | prod test org | test-org usage presets |
| C9 | [Three surfaces, one truth](charters/C09-three-surfaces.md) | prod test org | Chrome, CLI, an MCP client |
| C10 | [GitHub](charters/C10-github.md) | prod test org + test GitHub organization | the App installed on the test GitHub org |
| C11 | [Slow and broken](charters/C11-slow-and-broken.md) | **box** (destructive) | a box slot, Chrome devtools throttling |
| C12 | [Copy and docs](charters/C12-copy-and-docs.md) | repo + CI artifacts (static half); prod test org (live half) | nothing for the static half |

**Where it runs is a ruling, not a preference (D1).** Production carries what only production can
show, on a test organization whose `test_organization` flag is set at creation, with design-only
projects so nothing applies. The three destructive charters (C2, C4, C11) reload mid-mutation,
delete things mid-flight and starve the network: they run on the sandbox box, never on production.
No charter applies or deploys a cloud resource. Plans are free; an apply is not.

## Severity (the spec's §4.5 scale, ruling D3)

| Severity | Means | Filed |
|---|---|---|
| `sev:1` | data loss, security, money, or a dead golden path | at once; an open one **blocks a promotion** (D2) |
| `sev:2` | a journey blocked with no workaround, or a wrong state shown | at once; fixed or waived by the founder by name before Jan 31 |
| `sev:3` | a journey degraded, a ceiling missed, an accessibility "serious" | the weekly digest issue `[px] digest <YYYY-Www>` |
| `sev:4` | polish and copy | the weekly digest issue |

Three rules decide the hard cases:

- **When unsure between two, take the higher, and say why in the repro.** Triage can lower it; a
  `sev:3` that was really a `sev:2` waits a week in a digest.
- **"Wrong state shown" is `sev:2` even when the data is right.** A list that says `ACTIVE` for an
  environment that is `FAILED` sends a person the wrong way.
- **Security class is never written here.** A finding that discloses a weakness (an authz bypass, a
  secret in a response, a cross-org read) is `security: true`, goes to the private harness ledger
  and a private harness issue, and this directory records only that a private finding exists. The
  filer refuses a ledger in this checkout that holds one (`scripts/exercise/file-findings.mjs`).

## From a run to the board

```bash
node scripts/exercise/file-findings.mjs --validate apps/console/docs/qa/exercise/runs/<run>.findings.jsonl
pnpm exercise:file-findings apps/console/docs/qa/exercise/runs/<run>.findings.jsonl          # dry run
pnpm exercise:file-findings apps/console/docs/qa/exercise/runs/<run>.findings.jsonl --file   # file
```

The filer dedupes by fingerprint against every `qa:exercise` issue, open or closed, so running a
ledger twice files nothing new. After filing, set each line's `status` to `filed` and its `issue` to
the number, and commit the ledger with the run record. Every finding, once fixed, becomes a
deterministic test in layers (a)–(d), and the PR that adds that test closes the issue.

## Runs

| Run | Charters | Findings |
|---|---|---|
| [`px-2026-12-16-static`](runs/2026-12-16-static.md) | C12 static half and C7 step 5 only (no account, no prod, no box). It does not count toward X6. | 3 (2 × sev:3, 1 × sev:4), digest #9419; instrument gap #9420 |
