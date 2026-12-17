# The product exercise — seams

The product exercise measures every user-reachable surface of Alethia against a fixed finish line.
The design is the signed-off wave spec in the management repository,
`spec/features/beta-2027-01-31/product-exercise.md` (founder sign-off 2026-12-15). This directory
holds the seams that every layer of the exercise reads and writes (unit PX-S1, #9378).

| Seam | File | Written by | Checked by |
|---|---|---|---|
| The inventory: the denominator of every layer | `docs/exercise/inventory.json` | `pnpm gen:exercise-inventory` | `pnpm check:exercise-inventory` (CI, guards job), `inventory.mjs --check-mcp-local` (CI, Go job) |
| The ceilings | `apps/console/perf-budgets.yaml` | `node scripts/exercise/lib/perf-budgets.mjs --record <id> <value>` | `pnpm check:exercise-budgets` (CI, guards job, against dev's copy) |
| The findings ledger line | `docs/exercise/findings.schema.json` | the exploratory run and every layer | `pnpm check:exercise-findings <ledger>` |
| From ledger to board | `scripts/exercise/file-findings.mjs` | — | its `--self-test` (CI, guards job) |
| The local MCP tool list | `alethia mcp -o json` | the CLI | the Go job's `--check-mcp-local` step |

`pnpm gen:exercise` and `pnpm check:exercise` are reserved for the scorecard (PX-L9). Until that
unit lands, both exit 1 and say so: a check that passes over nothing is worse than no check.

## The inventory

`scripts/exercise/inventory.mjs` reads the tree and writes `docs/exercise/inventory.json`. Every
count carries its method in `methods`. Every `covered_by` field is a fact read from a file, never a
value someone types. Never edit the JSON by hand. Run `pnpm gen:exercise-inventory` and commit the
result.

`pnpm check:exercise-inventory` fails in three ways:

- **No entry.** A route, API route, command, remote or local MCP tool, GitHub flow, state machine or
  project shape exists in the code and not in the committed file. The message names it.
- **Stale.** Anything else differs: a count, a `covered_by` fact, a flag. The message shows the lines
  and the command that fixes it.
- **Refused.** The scan read nothing, or less than its floor (`FLOORS` in
  `scripts/exercise/lib/declarations.mjs`). Or the copied CLI parsers disagree with the CLI census
  about how many runnable commands exist.

The file has no `generated_at` and no `app_commit`. A commit cannot name its own SHA, and a date
would make every run a diff. Two runs over one tree write the same bytes.

### What is declared by hand, and how it is held

Three tables in `scripts/exercise/lib/declarations.mjs` cannot be read off the code mechanically.
The generator checks each one against the tree in both directions:

- `GITHUB_FLOWS`: the 14 GitHub-integration flows. Every path a flow names must exist. Every
  `route.ts` under `apps/console/app/api/git` and `apps/console/app/api/webhooks/github` must be
  claimed by a flow. A new GitHub route with no flow is a refusal.
- `STATE_MACHINES`: one row per `pgEnum` whose name carries `status` or `state` in the console
  schema, plus the support case and three client machines. A new status enum with no row is a
  refusal. The states are always read from the code.
- `DIMENSION_SHAPES`: which project shapes each real-cloud e2e dimension builds. Every dimension in
  `scripts/e2e/resolve-dimension.sh` must have a row.

### CLI flags

`cli.commands[].flags` lists the flags the command declares itself; `*--name` marks a persistent
one. `cli.commands[].inherited_flags` lists the persistent flags of its ancestors below the root
(`--project` and `--env` of `addon`, for example), so a command accepts both lists.
`cli.global_flags` lists the root's persistent flags (`--output`, `--org`, …) once, rather than on
every command. The scan is `scripts/exercise/lib/go-flags.mjs`. A declaration whose receiver or name
it cannot resolve is counted in `cli.flag_declarations_with_computed_names`, so the lists are a
floor.

### How a layer flips its `covered_by` fact

A layer flips a fact by landing the file the generator looks for. The conventions:

| Fact | True when |
|---|---|
| `console_routes[].covered_by.audit_leg_R1_R8_T5_T7_B1_B6` | the route is in the audit's private seam, or a file under `apps/console/e2e/audit/` runs the public pass (`--scope public`, or `scope: "public"`) — PX-L1 |
| `console_routes[].covered_by.web_vitals_budget` | `perf-budgets.yaml` maps the route to a class in `route_classes`, and that class's `lab-lcp-<class>` row is MEASURED — PX-L1 |
| `console_routes[].covered_by.visual_baseline` | a file under `apps/console/e2e/audit/__screenshots__/` starts with `<stem>-`. The stem is `root` for `/`. Otherwise, take the route without its leading `/` and its brackets, and join the segments with `__` (`/[org]/projects` → `org__projects`) — PX-L1 |
| `cli.commands[].covered_by.matrix_valid_invalid_edge` | a file under `apps/cli/internal/matrix/` contains the quoted path `"alethia <path>"` — PX-L3 |
| `mcp_remote[].covered_by.schema_fuzz` / `scope_refusal_matrix` | a file under `apps/console/tests/exercise/mcp/` whose name contains `fuzz` / `refusal` names the tool in quotes, or iterates the whole surface (`listExternalTools(` or `EXTERNAL_TOOLS`) — PX-L4 |
| `state_machines[].covered_by.explicit_table` | the row in `STATE_MACHINES` declares a table file and marker, and the file still holds the marker. A machine in the census's `DECLARED` (`scripts/exercise/state-census.mjs`) whose row has no `declared` is a refusal — PX-L5, PX-L5a–d |
| `state_machines[].covered_by.model_based` | the row's `model_tests` lists a file that imports a value from one of the machine's table modules: its `declared` file, or the census's table file and `tableModule`. A file name is never read (#9495). A listed file that is missing, or that imports none of those modules, is a refusal — PX-L5 |
| `github_flows[].covered_by.real_github_e2e` | a file under `apps/console/e2e/exercise/github/` or `test/exercise/github/` names the flow id in quotes |
| `catalog.cells[].design_plan_exercise` | `scripts/exercise/plan-sweep.mjs` exists — PX-L7 |

### The local MCP tool list

`alethia mcp` with an explicit `--output` prints the catalog instead of serving. The catalog lists
every tool, the tool sets that offer it, and every runnable command that is never a tool, with the
reason. No MCP client passes `--output`.

```bash
alethia mcp -o json
```

This script never builds Go. `--check` carries the committed `mcp_local.tools` over unchanged. The
Go job of `ci.yml` builds the CLI, runs `alethia mcp -o json`, and checks the committed list against
it. It uploads the catalog as the `mcp-catalog` artifact. When the list moves, regenerate with:

```bash
node scripts/exercise/inventory.mjs --write --mcp-local <the catalog file>
```

### Differences from the spec's snapshot

The spec's companion file `product-exercise-inventory.json` was the first snapshot. Run
`node scripts/exercise/inventory.mjs --compare-snapshot <that file>` to list every count that differs.
At the commit that introduced this generator, these differ:

- `state_machines` is 27, not 23. The method is "every `pgEnum` named `*status*` or `*state*`", and
  the snapshot left out four enums: `connector_status`, `connector_health_status`, `invoice_status`
  and `approval_status`.
- `cli_flag_declarations` is larger than 216. This scan also reads the `Flag:` fields of the
  `spec.Spec` tables passed to `spec.RegisterFlags` (`apply`, `plan`, `init`, `project create`, `up`),
  and, since #9420, the flags a same-package helper registers on the command it is given
  (`addYesFlag`, `addJobSelectorFlags`, `registerOpsVerb`, …), the names those helpers take from
  spec tables and constants, and the `--dry-run` the command registry adds.
- `cli_real_binary_covered` is 23, not 13. Every runnable command that a `Reach: CLIDriven` beat of
  `CLIDemoSteps` names is counted. The snapshot listed only 13 of them.
- `public_routes_with_flow_spec` is 7, not 6. This count is a heuristic: a substring match.
- The scopes of the 20 access tools are the code's (`read` and `apply`, group `access`), not the
  snapshot's `access`. The three proposal tools are in group `design`, as `proposal-tools.ts`
  declares them.
- Three fields were dropped: `generated_at`, `app_commit`, and the hand-typed
  `real_client_matrix_6863` note. None of them can be read from a file.
- New fields: `api_routes` (one entry per handler), `cli.error_codes`, and counts for exit codes,
  error codes, job types, component kinds and gated knobs.

## The ceilings

`apps/console/perf-budgets.yaml` carries every §4.7 row. Each row is `PROPOSED` until its first
measurement. Ruling D4 sets the rule:

- The first measurement commits `ceiling = min(target, 1.2 × first_measurement)`, and the row
  becomes `MEASURED`.
- After that, the ceiling only falls: `min(ceiling, 1.2 × measured)`.
- A target missed on Jan 31 becomes `WAIVED`, with `waived_by` naming the person.

Record a measurement with `perf-budgets.mjs --record <id> <value>`. The command applies the rule.
CI refuses these changes against dev's copy:

- a ceiling or a target that rose;
- a `MEASURED` row sent back to `PROPOSED`;
- a row that was deleted.

## Findings

A finding is one JSON line, as `docs/exercise/findings.schema.json` defines it. The `fingerprint`
is sha256 over the surface kind and the normalised title. So one broken control on ten routes is one
finding: it names one `ref` and nine `also_refs`. Compute a fingerprint with
`node scripts/exercise/file-findings.mjs --fingerprint <surface> <title>`. The filer recomputes each
fingerprint and refuses a line whose fingerprint disagrees. It also refuses a `ref` that is not an
entry of the inventory.

`pnpm exercise:file-findings <ledger>` runs a dry run. Add `--file` to file. The filer:

- files `sev:1` and `sev:2` at once, one issue each, titled `[px] <ref>: <symptom>`, with the labels
  `qa:exercise`, the severity, `bug` and the finding's `wave`;
- batches `sev:3` and `sev:4` into one digest issue per ISO week, `[px] digest <YYYY-Www>`;
- dedupes by exact fingerprint against every `qa:exercise` issue, open or closed.

**Security findings never touch this public repository.** A ledger inside this checkout that holds a
`security: true` line is refused whole. A security finding is filed only to the private harness
repository, and only when that repository reads `PRIVATE` at the moment of filing. Nothing the filer
prints names a security finding's content.
