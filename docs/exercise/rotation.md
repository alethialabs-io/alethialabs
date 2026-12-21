# Real-cloud rotation and the plan sweep (PX-L7)

This page is layer (f) of the product exercise (#9385). The design is the signed-off wave spec in the
management repository, `spec/features/beta-2027-01-31/product-exercise.md`, sections 3.2.1, 4.6 and
5.2. It has two halves:

- **The rotation.** A fixed calendar that keeps the real-cloud beta predicates B2, B3, B4 and B9
  (`docs/beta/README.md`) inside their windows without bursts of spend.
- **The plan sweep.** A free, weekly run that creates and plans every project shape on the
  production test organization, and never applies.

## The rotation, 21 December 2026 to 31 January 2027

The beta is evaluated on 31 January (*T*). B2 and B4 count only evidence from the 31 days before *T*,
so each cloud needs its runs on or after 31 December. One `full` bar a week (ruling D5) fits five
clouds into weeks 2 to 6. Week 1 is the shake-down: it proves the rotation on the cheapest cloud
before the weeks that count.

| Week | Dates | `full` bar (B4) and B2 golden path | B3 | Plan sweep |
|---|---|---|---|---|
| 1 | 21–27 Dec | hetzner (shake-down; does not count for *T*) | agent path, hetzner | first dispatch, after the merge |
| 2 | 28 Dec – 3 Jan | aws, on or after 31 Dec | CLI grid (`cli-demo`, four clouds) | Sunday 3 Jan |
| 3 | 4–10 Jan | azure | agent path, azure | Sunday 10 Jan |
| 4 | 11–17 Jan | gcp | agent path, gcp | Sunday 17 Jan |
| 5 | 18–24 Jan | alibaba | agent path, alibaba | Sunday 24 Jan |
| 6 | 25–31 Jan | hetzner (counts for *T*) | CLI grid again, if the CLI changed since week 2 | Sunday 31 Jan |

Every day, on their crons and with no dispatch: the nightly floor (`e2e-nightly.yml`, 03:17 UTC) and
the orphan reaper (`e2e-orphan-reaper.yml`, 07:17 UTC). Together they are B9.

**Rules that keep the calendar true.**

- **A week's B2 run uses the same cloud as its `full` bar.** One cloud account is connected and
  checked once, and both records carry the same week.
- **A cloud that cannot run in its week is skipped, not squeezed.** If its e2e leg is not armed, or
  its account cannot pay for the run, its slot goes to the cloud whose newest `full` bundle is
  oldest. Record the swap in the week's run notes. Do not run two `full` bars in one week to catch up:
  that is the burst this calendar exists to prevent.
- **A red `full` bar is re-run only after its cause is fixed**, and the re-run takes the next week's
  slot. A re-run of the same failure buys nothing.
- **The spec's "one cloud a night" for the floor is not what the cron does.** The scheduled floor
  runs every armed cloud each night. The scheduled Alibaba leg stays green-skipped until
  `vars.E2E_ALIBABA_NIGHTLY_ARMED` is `1`. B9 reads those runs as they are.

### How each run is started

| Predicate | Command | Who |
|---|---|---|
| B4 | `gh workflow run e2e-nightly.yml --ref dev -f provider=<cloud> -f full_bar=true` | an operator; one cloud at a time, watched |
| B2 | the production QA run with jobs allowed (`console-prod-qa golden-path`), from a new account | an operator at the console |
| B3, CLI | `gh workflow run e2e-nightly.yml --ref dev -f dimension=cli-demo -f cli_demo_grid=true` | an operator |
| B3, agent | `pnpm b3:agent-path --cloud <cloud> --cloud-identity <id> --approved-by <who> --login` | an operator, with a person approving in the console |
| B9 | nothing: the crons | — |

### What it costs

The spend guard prices each dispatch an agent runs (`pnpm spend:status` shows the window).

| Line | Guard price | Per week |
|---|---|---|
| `full` bar, one cloud | EUR 15.50 | EUR 15.50 |
| Box bring-up for the destructive exploratory charters | EUR 1 | EUR 1–2 |
| B2 golden path | free (a production run) | EUR 0 |
| Nightly floor and reaper | not charged: the guard prices commands, not crons | EUR 0 |
| Plan sweep | free: plans create nothing | EUR 0 |
| **Total** | | **about EUR 17.50** |

The `full` bar is the only line you can choose to skip. Pausing it pauses B4's freshness and nothing
else.

## The plan sweep

`scripts/exercise/plan-sweep.mjs` takes the 210 project shapes from `docs/exercise/inventory.json`
(5 clouds × 7 starting points × 3 placements × 2 management modes). For each one it creates the
project on one organization and plans it on a managed runner. It never deploys, destroys or approves:
every command passes a guard that refuses those before anything runs, and the self-test proves that
the guard refuses them. At most four shapes are in flight, and the first refusal for want of runner
capacity stops new plans.

### What a shape must show

A shape passes when its plan succeeds **and** the plan carries a priced estimate **and** the verify
gate's report. It also passes when a step is refused with a sentence a person can act on, because
that is an answer too. Every shape ends with one outcome:

| Outcome | Meaning | Counts as |
|---|---|---|
| `planned` | the plan job succeeded; `checks_failed` names a missing estimate or verify report | pass when nothing is missing |
| `refused` | a step was refused with a reason a person can act on | pass |
| `failed` | the plan failed, a step timed out, or a refusal gave no reason | a finding |
| `driver_error` | the CLI refused the sweep's own invocation | a defect in the sweep, kept out of the ledger |
| `blocked` | the run was not given what the shape needs | not measured, and named |
| `not_run` | the sweep stopped first (runner capacity, or authentication) | not measured, and named |

### How each shape is built

| Starting point | Surface |
|---|---|
| `standard` | `alethia project create` (the cluster preset) |
| `custom` | `project create`, then `project component add` (a storage bucket) |
| `blank` | `project create`, then the preset's cluster and network removed |
| `ai` | `validate_design` and `create_project` over MCP, as an outside agent |
| `byo-helm` | `project create`, then `chart attach` and `chart scan --wait` |
| `byo-iac` | `project create`, then `iac attach` and `iac scan --wait` |
| `import` | **none** — always `blocked` |

The shape rules change how a shape is built:

- **R1.** A `namespace` or `vcluster` shape is a project whose default environment is the
  `dedicated` host, plus an environment `px-ns` or `px-vc` added with that placement. The sweep plans
  the placed environment.
- **R2.** The wizard asks no cloud for `blank`, `byo-helm` and `byo-iac`. `project create` requires
  one, so the cloud is bound at creation. It is still bound before the plan, which is what R2 needs.
- **R3.** `import` has no surface a script can drive. The wizard's import is a browser action, the CLI
  has no import command, and MCP's `scan_repo` makes a scan but does not attach it to a project. The
  30 import shapes are recorded as `blocked` with that reason, so the gap is counted rather than
  hidden behind a stand-in. Closing it needs an import surface in the CLI or MCP.
- **R4.** A `git` shape asks `project update --manage-in git` to switch to the fixture repository.
  The switch flips only when its first pull request merges, and the sweep does not merge it. The
  answer is recorded in the shape's `git` field, and the environment is planned as it stands.

The `validate_design` step runs for the `ai` shapes only. The CLI shapes are validated by the control
plane when they are created.

### Running it

Dispatch the workflow; it has no schedule yet.

```
gh workflow run exercise-plan-sweep.yml --ref dev -f url=https://alethialabs.io
```

The workflow needs:

| Name | Kind | What it is | Without it |
|---|---|---|---|
| `EXERCISE_SWEEP_TOKEN` | secret | a CLI service token of the production test organization | nothing is measured |
| `EXERCISE_SWEEP_ACCOUNTS` | variable, or the `accounts` input | `cloud=<cloud account id>,…` of that organization | that cloud's shapes are `blocked` |
| `EXERCISE_SWEEP_MCP_TOKEN` | secret | an MCP access token with the `read` and `design` scopes; it lives an hour, so set it just before a dispatch | the 30 `ai` shapes are `blocked` |
| `EXERCISE_SWEEP_CHART_REPO`, `EXERCISE_SWEEP_CHART_PATH` | variables | the BYO Helm fixture | the `byo-helm` shapes are `blocked` |
| `EXERCISE_SWEEP_IAC_REPO`, `EXERCISE_SWEEP_IAC_PATH` | variables | the BYO OpenTofu fixture | the `byo-iac` shapes are `blocked` |
| `EXERCISE_SWEEP_GIT_REPO` | variable | `owner/name` in the test GitHub organization (charter C10) | the `git` shapes are `blocked` |
| `EXERCISE_SWEEP_URL` | variable | the default target | a dispatch without `url` only self-tests |

To narrow a run, pass `-f only=cloud=hetzner` (or any of `cloud`, `source`, `placement`,
`management`). To run from a laptop, use
`node scripts/exercise/plan-sweep.mjs --url <origin> --accounts … --binary <alethia>`, with the
service token in `ALETHIA_TOKEN` and `--login` for the `ai` shapes. `--list` prints every shape and
its surface without touching the network.

The run uploads `plan-sweep-report.json` (one record per shape, with its steps), the step summary,
and `plan-sweep-findings.jsonl`. File the findings with `pnpm exercise:file-findings
plan-sweep-findings.jsonl`. Exit codes: 0 all 210 passed, 1 findings, 2 blind, 3 incomplete.
