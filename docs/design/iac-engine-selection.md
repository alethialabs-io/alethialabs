# IAC-P2 design spec: per-environment OpenTofu engine selection, catalog, resolver, ratchet and engine source

Issue #9060. Design: management `spec/research/2026-12-08-iac-engine-versions.md` §5 and §6 (the decided
technical design) and §9 (the founder's rulings of 2026-12-08, management#54). Where this spec and §9
disagree, §9 wins and this spec is the defect.

Grounded on `origin/dev` at `2222e69bd`. Every "today" statement names the file it was read from. What
P0 and P1 already shipped is the starting point, not something this spec re-decides:

| Unit | What exists | Where |
|---|---|---|
| IAC-P0a (#9068) | `tofu.Engine` {requested, ran, source, reason}; `ensureBinary` reads the PATH engine's version and records a mismatch instead of hiding it; the runner writes it, unsigned, to `execution_metadata.iac_engine` | `packages/core/tofu/engine.go`, `tofu.go:582`; `apps/runner/internal/agent/runner.go:1100,1251` |
| IAC-P0b (#9075) | The console's default engine comes from the matrix's `tofu` static coupling (`DEFAULT_IAC_VERSION`) | `apps/console/lib/compat/iac-engine.ts` |
| IAC-P0e (#9093) | The signed receipt carries `tofu_version` (ran, from the plan JSON), `tofu_version_requested` and `tofu_version_note` | `packages/core/verify/receipt.go:36-49,146-164` |
| IAC-P1a (#9080) | One baked engine, OpenTofu 1.13.11, coupled in the Go const, the Dockerfile ARG and three workflows | `packages/core/compat/matrix.json` `static_couplings[tofu]`; `packages/core/tofu/tofu.go:43` |
| IAC-P1b (#9092) | The image build verifies the SUMS file's keyless cosign signature, then the asset's line in it, and self-tests the verifier | `scripts/verify-opentofu-release.sh`; `apps/runner/Dockerfile.base:106-148` |

This spec is the contract for the P2 implementation units. §9 of this file names, for each unit, the
interface it owns. What this spec could not decide on its own was listed in §10 as open questions, each
with a recommended answer; §10 now records the decision taken on each (2026-12-09).

---

## 0. Rulings that bind this design

| Ruling (management#54, 2026-12-08) | What it forces here |
|---|---|
| **Q1. OpenTofu only.** No Terraform of any version on Alethia's behalf, MPL ≤ 1.5.7 included. Counsel before any Terraform ≥ 1.6 path, including a customer-supplied binary. | The catalog has exactly one engine id, `opentofu`. The schema keeps `engines` an array so a second family is a data change, but no code path may select an engine whose id is not `opentofu` (§1.3). A `.terraform-version` file is **not** read (§2.2). |
| **Q2. Out-of-support or flagged engines are allowed** on hosted runners, with a visible warning and an audit entry. Only the catalog's known-broken denylist refuses. | Warnings never block (§4). The denylist is the only refusal that comes from the catalog (§1.2, §4.4). |
| **Q3. Never move applied environments automatically.** A new default applies to new environments only. An applied environment keeps its engine until its owner opts in. | The resolver **holds** an applied environment at its last-applied engine wherever the choice is the platform's rather than the owner's (§2.3). The ratchet only ever raises (§3). |
| **Q4. Air-gapped stays a beta non-goal.** The mirror settings are designed and built in P2 and tested after the beta. | `ALETHIA_ENGINE_SOURCE` and the provider `TF_CLI_CONFIG_FILE` pass-through are specified and unit-tested here; no air-gapped end-to-end test is a P2 exit criterion (§6). |

Two rules from the research note that are technical decisions, not rulings, and are binding here:

- **Never downgrade an environment.** Upstream promises upgrades within 1.x and does not promise
  downgrades (`opentofu.org/docs/language/v1-compatibility-promises`). The ratchet enforces it (§3).
- **Honour the customer's lock file.** On BYO-IaC, never `init -upgrade`, never rewrite
  `.terraform.lock.hcl`. Nothing in P2 changes that.

---

## 1. The catalog (compat matrix)

### 1.1 Where it lives

`packages/core/compat/matrix.json` gains a top-level `engines` array. It is the single source of truth for
which engines exist, which is the default, which are baked, which are refused, and how a release is
verified. `matrix.go` embeds it for Go; `apps/console/scripts/gen-matrix.mjs` generates the TypeScript copy
in `apps/console/lib/compat/generated/matrix.ts`.

The existing `static_couplings[tofu]` entry **stays**, with one meaning changed: its `value` is the
catalog's `default`, and the drift test asserts that equality. The three workflows it lists (`ci.yml`,
`e2e-nightly.yml`, `infra-templates.yml`) keep running the default; `infra-templates.yml` additionally runs
the gate over every supported minor (§7.2).

### 1.2 Schema

```jsonc
"engines": [
  {
    "id": "opentofu",
    "title": "OpenTofu",
    // The exact release a new environment resolves to when nothing else decides. Always the
    // newest patch of the newest minor that is both supported and baked.
    "default": "1.13.11",
    // Every 1.x minor Alethia knows, newest first. A minor that upstream no longer supports is
    // still listed, so a pin to it can resolve and be warned about rather than be unknown.
    "minors": [
      {
        "minor": "1.13",
        "latest": "1.13.11",          // newest patch Alethia has recorded for this minor
        "support_ends": "2027-08-01", // upstream end of support, from CHANGELOG.md on branch v1.13
        "supported": true,            // Alethia supports it: the template gate runs it
        "baked": true                 // the runner image carries it under /opt/alethia/engines
      },
      { "minor": "1.12", "latest": "1.12.13", "support_ends": "2027-02-01", "supported": false, "baked": false },
      { "minor": "1.11", "latest": "1.11.x",  "support_ends": "2026-08-01", "supported": false, "baked": false }
      // … down to 1.6, the first OpenTofu minor
    ],
    // Releases known to be broken for plan or apply. The only catalog-driven refusal.
    "deny": [
      { "versions": "= 1.2.3", "reason": "…", "upstream": "opentofu/opentofu#NNNN", "fixed_in": "1.2.4" }
    ],
    // Releases that run, but carry a warning beyond end of support (for example a published
    // security advisory). Same shape as deny.
    "flagged": [],
    // How every engine binary is authenticated, baked or downloaded.
    "verify": {
      "method": "cosign-keyless",
      "certificate_identity_prefix": "https://github.com/opentofu/opentofu/.github/workflows/release.yml@refs/heads/",
      "prerelease_ref": "main",
      "certificate_oidc_issuer": "https://token.actions.githubusercontent.com"
    },
    // Where releases are fetched from when ALETHIA_ENGINE_SOURCE=upstream (§6).
    "release_base_url": "https://github.com/opentofu/opentofu/releases/download"
  }
]
```

The `"1.11.x"` above is a placeholder in this document, not a value: the implementing unit records the real
latest patch of each listed minor from upstream's GitHub releases.

Field rules, enforced by the loader (Go) and by `gen-matrix.mjs` (fail-fast, the way it already guards
`k8s_cloud`):

| Field | Rule |
|---|---|
| `id` | Exactly one entry, and it is `opentofu` (Q1). |
| `default` | An exact `MAJOR.MINOR.PATCH`. It equals the `latest` of a minor with `supported: true` and `baked: true`. It equals `static_couplings[tofu].value`. It is not matched by any `deny` entry. |
| `minors[].minor` | `MAJOR.MINOR`, unique, sorted newest first. |
| `minors[].latest` | An exact version inside its minor. |
| `minors[].support_ends` | An ISO date (`YYYY-MM-DD`). Required: a minor without a known end date cannot be warned about honestly. |
| `minors[].supported` | At least one minor is supported. Every supported minor is baked. |
| `minors[].baked` | Every baked minor is supported. (So today `supported` and `baked` are the same set; they are separate fields because §10 O6 may separate them.) |
| `deny[]`, `flagged[]` | `versions` is a constraint in OpenTofu's constraint syntax (`= 1.2.3`, `>= 1.2.0, < 1.2.4`). `reason` is one plain sentence. `upstream` and `fixed_in` are optional. |
| `verify` | `method` is `cosign-keyless`. The two URLs are the values `scripts/verify-opentofu-release.sh` hard-codes; the drift test asserts they are equal (§7.1). |

**This repository is public.** A `flagged` or `deny` reason states the effect and the way out ("A security
advisory affects this release. Use 1.13.11 or later."), never an advisory identifier or an affected package.

### 1.3 Initial content

The catalog ships with what P1 made true: `default: "1.13.11"`, one supported and baked minor (`1.13`), the
older minors listed as unsupported with their upstream end dates, and **empty** `deny` and `flagged` lists.
The hetzner `tofu test` crash on 1.9.0 (opentofu#2993) does not qualify for `deny`: it breaks `tofu test`,
not plan or apply, and the compat matrix's own rule is to refuse only what is known broken.

### 1.4 Go and TypeScript types

```go
// packages/core/compat/matrix.go
type Matrix struct {
	// … existing fields …
	Engines []EngineCatalog `json:"engines"`
}

// EngineCatalog is one IaC engine family's releases, default, refusals and trust root.
type EngineCatalog struct {
	ID             string        `json:"id"`
	Title          string        `json:"title,omitempty"`
	Default        string        `json:"default"`
	Minors         []EngineMinor `json:"minors"`
	Deny           []EngineRule  `json:"deny"`
	Flagged        []EngineRule  `json:"flagged"`
	Verify         EngineVerify  `json:"verify"`
	ReleaseBaseURL string        `json:"release_base_url"`
}

// EngineMinor is one MAJOR.MINOR line of an engine.
type EngineMinor struct {
	Minor       string `json:"minor"`
	Latest      string `json:"latest"`
	SupportEnds string `json:"support_ends"`
	Supported   bool   `json:"supported"`
	Baked       bool   `json:"baked"`
}

// EngineRule matches releases by constraint and says why (deny or flag).
type EngineRule struct {
	Versions string `json:"versions"`
	Reason   string `json:"reason"`
	Upstream string `json:"upstream,omitempty"`
	FixedIn  string `json:"fixed_in,omitempty"`
}

// EngineVerify is the keyless cosign identity every engine binary is verified against.
type EngineVerify struct {
	Method                    string `json:"method"`
	CertificateIdentityPrefix string `json:"certificate_identity_prefix"`
	PrereleaseRef             string `json:"prerelease_ref"`
	CertificateOIDCIssuer     string `json:"certificate_oidc_issuer"`
}

// OpenTofu returns the opentofu engine catalog. It errors when the matrix has none.
func (m *Matrix) OpenTofu() (EngineCatalog, error)

// Minor returns the catalog's entry for the minor of version v ("1.13.4" → "1.13").
func (c EngineCatalog) Minor(v string) (EngineMinor, bool)

// Denied returns the first deny rule matching v.
func (c EngineCatalog) Denied(v string) (EngineRule, bool)

// FlaggedFor returns every flagged rule matching v.
func (c EngineCatalog) FlaggedFor(v string) []EngineRule

// Baked returns the exact versions the runner image carries (each baked minor's latest).
func (c EngineCatalog) Baked() []string
```

The generated TypeScript mirrors these as `EngineCatalog`, `EngineMinor`, `EngineRule`, `EngineVerify` and
`Matrix.engines`. `apps/console/lib/compat/iac-engine.ts` keeps `DEFAULT_IAC_VERSION` but reads it from
`MATRIX.engines` (the `opentofu` entry's `default`) instead of the static coupling; the existing test
`apps/console/tests/lib/compat/iac-engine-default.test.ts` keeps guarding against a hard-coded default.

---

## 2. The resolver

### 2.1 Where it runs, and on what

The resolver runs **on the runner**, per job, against the root module the job is about to run: the rendered
template directory for an Alethia template, or the cloned, path-resolved module directory for BYO-IaC
(`resolveByoModuleDir`, `packages/core/provisioner/byo_iac.go:165`). It runs before `NewTofuCLI`. It is a
pure function of its input plus a parse-only read of the module directory: it never evaluates HCL, never
runs `tofu`, never touches the network.

It needs two per-environment values the runner does not have today. They travel on the job's frozen
`config_snapshot` as one new key:

```jsonc
// config_snapshot
"iac_engine": {
  "pin": "1.12.13",          // project_environments.engine_pin, or null
  "last_applied": "1.13.11"  // project_environments.engine_last_applied, or null
}
```

```go
// packages/core/types/project_config.go
type ProjectConfig struct {
	// … existing fields …
	// IacEngine is the environment's engine selection input (IAC-P2). Nil on a snapshot written
	// before P2, which the resolver treats as "no pin, never applied".
	IacEngine *EngineSelection `json:"iac_engine,omitempty"`
}

// EngineSelection is what the console knows about one environment's engine.
type EngineSelection struct {
	Pin         *string `json:"pin"`
	LastApplied *string `json:"last_applied"`
}
```

Two existing rules constrain how this key ships:

- The runner **rejects** a snapshot key that `types.ProjectConfig` does not model
  (`assertNoUnknownSnapshotKeys`, `apps/runner/internal/agent/runner.go:1612`). So the runner that models
  `iac_engine` must be released before any console writes it.
- Customer-run runners lag the console. The console already gates a job on a runner capability
  (`jobs.required_capabilities`, derived by `job_required_capabilities` in `lib/db/programmables.sql` and
  `refusalForRunner` in `lib/runners/snapshot-capabilities.ts`, #6458). P2 adds the capability
  **`iac-engine-select`** (`types.RunnerCapabilityIacEngineSelect`, `RUNNER_CAPABILITY_IAC_ENGINE_SELECT`).
  A snapshot carrying `iac_engine` requires it. It is **not** served stripped to an old runner: an old runner
  would run its baked engine, which can be below `last_applied`, and that is the downgrade §3 forbids. With
  no capable runner live, the job fails through the existing "update the runner" refusal.

`projects.iac_version` is **not** an input. P0 decided it was requested and never honoured, and since #9075
every new project stores the matrix default in it; reading it as a pin would freeze every project created
since then at 1.13.11 and defeat steps 2–4 below. Its future is §10 O1.

### 2.2 Precedence

Evaluated in order. The first step that yields a version **chooses**; later steps are not consulted.

| Step | `step` value | Source | How it yields a version |
|---|---|---|---|
| 1 | `pin` | `iac_engine.pin` | The pin, exactly. |
| 2 | `version_file` | `.opentofu-version` in the root module directory | Its content, which must be one exact version (`1.12.13`, an optional leading `v`, surrounding whitespace ignored). Anything else is a scan finding (§2.6). `.terraform-version` and `.tool-versions` are **not** read (Q1). |
| 3 | `required_version` | Every `terraform { required_version = "…" }` in the root module's `*.tf` and `*.tofu` files, and the OpenTofu engine constraint of the 1.12 `language` block (opentofu#3300) | The intersection of every constraint found, resolved to a version by §2.4. Child modules are not read (Scalr's rule; the research note §5). |
| 4 | `default` / `held` | The catalog and `iac_engine.last_applied` | If `last_applied` is set: `last_applied` (`held`). Otherwise the catalog's `default` (`default`). |

How the files are read in step 3: parse-only, with `hashicorp/hcl/v2` (already a direct dependency of
`packages/core`), the same discipline as `iacsafety.Scan`. A `.tofu` file shadows the `.tf` file of the same
basename, exactly as OpenTofu 1.8+ does (`byo_iac.go:31`), so a customer's Terraform-only constraint in
`versions.tf` is replaced by an OpenTofu one in `versions.tofu`. Override files (`*_override.tf`,
`*_override.tofu`) are read after the others and replace a `required_version` they set, as OpenTofu merges
them. The platform's own `zzz_alethia_backend_override.*` carries no `required_version` and changes nothing.

### 2.3 Q3: an applied environment is held, not moved

Steps 3 and 4 are the platform's choice; steps 1 and 2 are the owner's. So, for an environment whose
`last_applied` is set:

- **Step 4** yields `last_applied`, never the catalog default. When the default moves from 1.13 to 1.14,
  this environment stays on 1.13 (`held`).
- **Step 3** yields `last_applied` **if it satisfies the constraint**. Only when it does not (the owner
  raised the floor in their code) does §2.4 pick the newest allowed version. Adding a release to the
  catalog therefore never moves an applied environment whose constraint already admits its engine.
- **Steps 1 and 2** are the owner's explicit choice and are taken as written. Moving a pin or
  `.opentofu-version` up is how an owner opts in. Moving it down is handled by the ratchet (§3).

A never-applied environment (`last_applied` null) follows the catalog as it is at each run. That is Q3's "a
new default applies to new environments only".

### 2.4 Choosing a version from a constraint

Given the intersected constraint `C`:

1. If `C` is a single exact version (`= X` or `X`), the candidate is `X`.
2. Otherwise the candidates are the `latest` of every catalog minor, newest first. Supported minors are
   tried before unsupported ones, so a constraint that admits a supported release never resolves to an
   unsupported one.
3. The first candidate that satisfies `C` and is not denied is chosen.
4. If none does, the constraint is **unsatisfiable** (§2.6).

Constraint syntax and matching are OpenTofu's, through `hashicorp/go-version` (in `packages/core/go.mod`
today as an indirect dependency; the implementing unit promotes it to direct). A prerelease never satisfies a
range, only an exact match, which is go-version's and OpenTofu's rule.

### 2.5 The result

```go
// packages/core/tofu/resolve.go

// ResolveInput is everything the resolver reads besides the module directory's files.
type ResolveInput struct {
	// ModuleDir is the root module the job will run.
	ModuleDir string
	// Selection is the snapshot's iac_engine (nil on a pre-P2 snapshot).
	Selection *types.EngineSelection
	// Catalog is the opentofu engine catalog (compat.MustLoad().OpenTofu()).
	Catalog compat.EngineCatalog
	// Now decides end of support; injected so tests are deterministic.
	Now time.Time
}

// Resolution is the resolver's answer for one job.
type Resolution struct {
	// Requested is the version the deciding step yielded, before the ratchet.
	Requested string `json:"requested"`
	// Resolved is the version the job runs: Requested, or last_applied when the ratchet raised it.
	Resolved string `json:"resolved"`
	// Step is the deciding step: pin | version_file | required_version | default | held.
	Step string `json:"step"`
	// Reason is the one-line why, shown on the run page, over MCP and sealed in the receipt (§2.7).
	Reason string `json:"reason"`
	// Raised is true when the ratchet moved Requested up to last_applied.
	Raised bool `json:"raised,omitempty"`
	// Warnings are the non-blocking findings of §4, in a stable order.
	Warnings []EngineWarning `json:"warnings,omitempty"`
}

// Resolve applies §2.2–§2.4 and the ratchet (§3). It returns a *ResolveError for every refusal.
func Resolve(in ResolveInput) (Resolution, error)

// ResolveError is a refusal the resolver can explain; Code is stable, Message is the user-facing text.
type ResolveError struct {
	Code    string // engine_denied | engine_unsatisfiable | engine_version_file | engine_ratchet_conflict
	File    string // module-relative file, when one is to blame
	Message string
}
```

`NewTofuCLI(ctx, version, workDir, stdout, stderr)` keeps its signature and receives `Resolution.Resolved`.
The `tofu.Engine` it returns grows, keeping every P0 field and its JSON name:

```go
type Engine struct {
	Requested string `json:"requested"`          // unchanged name; now Resolution.Requested
	Resolved  string `json:"resolved,omitempty"` // new: Resolution.Resolved
	Ran       string `json:"ran,omitempty"`      // unchanged: what the binary reports
	Path      string `json:"-"`
	Source    string `json:"source"`             // baked | path | cache | download (baked is new)
	Step      string `json:"step,omitempty"`     // new: Resolution.Step
	Reason    string `json:"reason,omitempty"`   // now always Resolution.Reason (was: mismatch only)
	Raised    bool   `json:"raised,omitempty"`   // new
	Warnings  []EngineWarning `json:"warnings,omitempty"` // new
}
```

A job whose snapshot predates the resolver (no `iac_engine`, or a runner-own lifecycle job that has no
environment) resolves with `Selection == nil`: steps 1–3 still apply to the module directory, and step 4
yields the catalog default. The runner-own infra path (`ResolvedIaCVersion`, `ALETHIA_IAC_VERSION`) is not
an environment and is unchanged: it passes its version straight to `NewTofuCLI`.

**An apply that consumes a saved plan does not resolve again.** OpenTofu refuses to apply a plan file
written by a different version, and the approval was given for that plan. The apply job runs the plan job's
`execution_metadata.iac_engine.resolved`, exactly, and records `step: "plan"` with the reason
`from the plan this apply carries out (job <plan job id>)`.

### 2.6 Refusals, and where each surfaces

Every refusal names the file and the fix. These are the exact texts; `<…>` is substituted.

| Code | When | Message |
|---|---|---|
| `engine_unsatisfiable` | §2.4 finds no candidate | `No OpenTofu release satisfies required_version "<C>" in <file>. The newest OpenTofu Alethia knows is <max>. If this constraint was written for Terraform, add a .tofu file with the same name that states an OpenTofu constraint (OpenTofu reads it instead of the .tf file), or, on OpenTofu 1.12 and later, state the engine constraint in a language block.` |
| `engine_version_file` | `.opentofu-version` is not one exact version | `.opentofu-version in <dir> must hold one exact OpenTofu version, such as <default>. It holds "<content>".` |
| `engine_denied` | the chosen version matches `deny` | `OpenTofu <v> is refused: <reason> Choose another version; Alethia's default is <default>.` |
| `engine_ratchet_conflict` | step 3 decided, `last_applied` is set, and the constraint admits no version at or above it | `This environment was last applied with OpenTofu <last>, and required_version "<C>" in <file> allows no version at or above it. Alethia never applies an environment with an older engine than the one that last applied it. Change required_version to allow <last> or later.` |

**Scan time first.** A BYO-IaC module is scanned before it is ever planned (`runIacScanStage`,
`apps/runner/internal/agent/stage.go:459`; and again inline by `scanByoIacFailClosed`, `byo_iac.go:214`).
Both call one function:

```go
// packages/core/tofu/resolve.go

// CheckModuleEngine runs the parse-only half of the resolver over a module (steps 2 and 3, the
// denylist, and the unsatisfiable check) and returns its refusals as scan findings. It needs no
// environment: it answers "can any OpenTofu run this module at all?".
func CheckModuleEngine(moduleDir string, catalog compat.EngineCatalog) []types.IacScanFinding
```

Each refusal becomes an `IacScanFinding` with `severity: "error"`, `rule` equal to the code, `file` the
module-relative file and `detail` the message. An error-severity finding already blocks the module
(`report.OK = false`), so an unsatisfiable constraint fails at scan time and never reaches a plan.
`engine_ratchet_conflict` depends on the environment, so it can only surface at plan time, where the job
fails with the message as its error.

### 2.7 The reason string

`Resolution.Reason` is one line, in this form per step. It is the "why" the founder's principle asks for.

| Step | Reason |
|---|---|
| `pin` | `pinned on this environment` |
| `version_file` | `from .opentofu-version in <dir>` |
| `required_version` | `from required_version "<C>" in <file>: newest allowed is <v>` — or, when held, `from required_version "<C>" in <file>: keeps <v>, the engine that last applied this environment` |
| `default` | `Alethia's default for new environments` |
| `held` | `the engine that last applied this environment; Alethia's default is now <default>` (the second clause only when they differ) |
| `plan` | `from the plan this apply carries out (job <id>)` |

When the ratchet raised the version, ` — raised from <requested>: this environment was last applied with <last>, and Alethia never applies an older engine` is appended.

---

## 3. The ratchet

### 3.1 Columns

`project_environments` gains three nullable columns:

| Column | Type | Meaning |
|---|---|---|
| `engine_pin` | `text` | The owner's explicit OpenTofu version for this environment. Null means no pin. |
| `engine_last_applied` | `text` | The newest OpenTofu version that has written this environment's state. Null means never applied (or applied before any engine was recorded, §3.3). |
| `engine_last_applied_job_id` | `uuid`, FK `jobs(id)` `ON DELETE SET NULL` | The job whose engine set `engine_last_applied`: the evidence behind the hold. |

Both version columns carry `CHECK (col IS NULL OR col ~ '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$')`. (The
pattern has no bounded repeat, so it does not hit Postgres's lazily validated repeat cap.) The existing
row-level policies on `project_environments` cover the new columns; no new policy is needed.

### 3.2 When `engine_last_applied` moves

It is written by the console when a **state-writing** job reaches a terminal status: `DEPLOY` (apply,
including any import it runs), `DESTROY` and `STATE_SURGERY` (`provision_job_type`,
`apps/console/lib/db/schema/enums.ts`). A plan, a refresh-only drift check and a scan do not write state and do not
move it. A **failed** or **cancelled** state-writing job moves it too: an apply that failed part-way may
already have written state with that engine, and the downgrade hazard is about what wrote the state, not
about whether the job succeeded.

The version it records is, in order: the signed receipt's `tofu_version`
(`execution_metadata.verify_receipt.receipt.tofu_version`), else `execution_metadata.iac_engine.ran`. If
neither is present, nothing is written.

It only ever rises. The write is `max(current, recorded)` by semantic version, done in TypeScript (no SQL
semver), under the row lock the status update already holds:

```ts
// apps/console/lib/iac-engine/ratchet.ts

/** The engine a terminal state-writing job proves wrote state, or null when it recorded none. */
export function engineThatWroteState(metadata: JobExecutionMetadata | null): string | null;

/** Compare two exact OpenTofu versions: negative, zero or positive. Throws on a non-version. */
export function compareEngineVersions(a: string, b: string): number;

/**
 * Raise project_environments.engine_last_applied to the job's engine when it is newer, and record the
 * job. A no-op for a job that does not write state, records no engine, or recorded an older one.
 */
export async function recordEngineApplied(
	tx: Tx,
	job: { id: string; job_type: JobType; environment_id: string | null; execution_metadata: JobExecutionMetadata | null },
): Promise<{ raised: boolean; from: string | null; to: string | null }>;
```

### 3.3 Back-fill

The migration that adds the columns back-fills `engine_last_applied` (and `engine_last_applied_job_id`) for
every environment from its **latest** terminal state-writing job that recorded an engine, by `created_at`,
reading the receipt's `tofu_version` first and `execution_metadata->'iac_engine'->>'ran'` second. Every such
value today is 1.9.0 or 1.13.x. Latest-by-time rather than max-by-version is deliberate: a SQL migration
cannot compare versions without parsing them, and before P2 no engine ever went down, so the latest is the
newest.

`engine_pin` is **not** back-filled. `projects.iac_version` is never used as a pin (P0, research note §6
phase 0 step 3).

An environment applied before any engine was recorded back-fills to null and is treated as never applied.
That is safe: its state was written by 1.9.0, and anything the resolver picks is newer, which upstream
supports.

### 3.4 The raise

After §2.2–§2.4 yield `Requested`, and `last_applied` is set and newer:

- From steps 1 or 2 (pin, version file) and from step 3 when `last_applied` satisfies the constraint:
  `Resolved = last_applied`, `Raised = true`, and the notice `engine_raised` (§4.1) is added. The run
  continues. It is **never refused** for this, and **never applied with the lower version**.
- From step 3 when the constraint excludes every version at or above `last_applied`: OpenTofu itself
  would refuse to run the module on `last_applied`, so the resolver refuses first with
  `engine_ratchet_conflict` (§2.6), which says how to fix it. This is the only case where the ratchet ends a
  run, and it is OpenTofu's refusal stated early, not a new one.

---

## 4. Warnings, notices and the audit entry

### 4.1 What the resolver reports

```go
// packages/core/tofu/resolve.go

// EngineWarning is one non-blocking finding about the resolved engine.
type EngineWarning struct {
	// Code is stable: engine_eol | engine_flagged | engine_unlisted | engine_raised.
	Code string `json:"code"`
	// Level is "warning" (shown with a warning badge, audited) or "notice" (shown, not audited).
	Level string `json:"level"`
	// Message is the user-facing sentence.
	Message string `json:"message"`
}
```

| Code | Level | When | Message |
|---|---|---|---|
| `engine_eol` | warning | the resolved version's minor has `support_ends` on or before `Now` | `OpenTofu <v> is past upstream support: the <minor> line ended on <date>. It runs, but it no longer gets fixes. Alethia's default is <default>.` |
| `engine_flagged` | warning | the resolved version matches a `flagged` rule | `OpenTofu <v> is flagged: <reason> It runs. Use <fixed_in or default> or later.` |
| `engine_unlisted` | warning | the resolved version's minor is not in the catalog (only reachable through a pin or `.opentofu-version`) | `Alethia has not tested OpenTofu <v>. It runs, and its release signature was verified.` (see §10 O4) |
| `engine_raised` | notice | the ratchet raised the version (§3.4) | `Asked for OpenTofu <requested>; running <resolved>, the engine that last applied this environment. Alethia never applies an environment with an older engine.` |

A job may carry several. None of them blocks (Q2).

The runner prints each one to the job log as `Warning: <message>` or `Notice: <message>`, beside the existing
`Engine.LogLine()`.

### 4.2 The audit entry

For every job whose `iac_engine.warnings` holds at least one `warning`-level entry, the console writes **one**
`audit_log` row when the job reaches a terminal status, in the same transaction as the status update:

```ts
// apps/console/types/jsonb.types.ts
/** audit_log.changes for a job that ran on an out-of-support, flagged or untested engine (IAC-P2f). */
export interface IacEngineWarningAuditChanges extends AuditChanges {
	event: "iac_engine.warning";
	job_id: string;
	environment_id: string | null;
	requested: string;
	resolved: string;
	step: IacEngineStep;
	codes: ("engine_eol" | "engine_flagged" | "engine_unlisted")[];
}
```

Row: `project_id` the job's project, `user_id` the job's requesting user, `action: "UPDATED"` (the existing
enum; a new value would need a migration for no reader, §10 O7), `changes` as above. Written by:

```ts
// apps/console/lib/iac-engine/audit.ts

/** Write the iac_engine.warning audit row for a terminal job, once. A no-op without warnings. */
export async function auditEngineWarnings(tx: Tx, job: TerminalJob): Promise<void>;
```

It is idempotent per job (the status route already ignores a duplicate terminal update: it acts only when
`update_job_status` applied).

### 4.3 What the run page shows

The job page (`app/(private)/[org]/~/jobs/[id]/`) gets an **Engine** block in its job details, rendered by
`components/jobs/engine-version.tsx` from `execution_metadata.iac_engine`:

| Label | Value |
|---|---|
| Requested | `iac_engine.requested` |
| Running | `iac_engine.resolved` (or `ran` on a pre-P2 job), and, when `ran` differs from it, the `ran` value with "reported by the binary" |
| Why | `iac_engine.reason` |
| Source | `Baked into the runner` / `Downloaded and verified` / `From the runner's engine cache` / `From the runner's PATH` |

Each `warning`-level entry renders as a `StatusBadge` with an explicit warning tier plus its message; each
`notice` as plain text under the block. A pre-P2 job with only `requested`, `ran` and `reason` renders the
same block with no Why line beyond the stored reason. Labels are sentence case; no `<h*>` (it sits inside
the existing "Job details" section).

### 4.4 What MCP `get_plan_result` returns

The tool's output gains one object. It is `null` for a job that recorded no engine.

```ts
// apps/console/lib/ai/mcp/surface.ts — get_plan_result.outputSchema
iac_engine: z
	.object({
		requested: z.string(),
		resolved: z.string(),
		ran: nullableString,
		step: z.enum(["pin", "version_file", "required_version", "default", "held", "plan"]).nullable(),
		reason: z.string(),
		raised: z.boolean(),
		warnings: z.array(z.object({ code: z.string(), level: z.enum(["warning", "notice"]), message: z.string() })),
	})
	.nullable()
	.describe("The OpenTofu engine this plan asked for, the one it ran, and why."),
```

`readPlanFacts` (`lib/ai/mcp/plan-facts.ts`) fills it from `execution_metadata.iac_engine` through a parser
in `lib/iac-engine/`; `PlanFacts` (`lib/ai/mcp/reads.ts`) gains the field. A pre-P2 job maps `resolved` from
`ran` and `step` to null.

### 4.5 The receipt

The signed receipt adds two fields under the canonical rule (additive, no `version` bump; see "Receipt
versions" in `packages/core/verify/README.md`):

| Field | Meaning |
|---|---|
| `tofu_version` | Unchanged: the engine that ran, from the plan JSON. |
| `tofu_version_requested` | Unchanged name and meaning — the version the run asked for — now `Resolution.Requested`. Its source changes from "the project's `iac_version` or the runner default" to the resolver's deciding step. |
| `tofu_version_resolved` | **New.** `Resolution.Resolved`: what Alethia chose to run, after the ratchet. |
| `tofu_version_reason` | **New.** `Resolution.Reason`. |
| `tofu_version_note` | Unchanged rule (`engineNote`): why `tofu_version` is not `tofu_version_requested`. After a raise it carries the raise reason. |

So a receipt answers "was this the engine the customer asked for, and if not, why?" without the job
metadata. Warnings are not sealed: they are judgements about time (end of support moves), not facts of the
run.

---

## 5. Getting the binary: baked, cached, downloaded

### 5.1 `ensureBinary` resolves by version

`ensureBinary(ctx, version)` no longer returns "whatever `tofu` is on PATH". In order:

1. **Denied?** Refuse (`engine_denied` text). Defence in depth: the resolver refused first.
2. **Baked.** `$ALETHIA_ENGINE_DIR/<version>/tofu` (default `/opt/alethia/engines/tofu`). Source `baked`.
3. **PATH, exact match only.** A `tofu` on PATH whose probed version equals `version` exactly. Source
   `path`. This keeps CI's Go suites (which install the default with `setup-opentofu`) and a native dev
   runner working; a PATH engine of any other version is ignored.
4. **Cache.** `$ALETHIA_ENGINE_CACHE_DIR/<version>/tofu` (default `~/.alethia/engines/tofu`), usable when
   `cachedBinaryUsable` passes and its probed version equals `version`. Source `cache`. The old cache
   `~/.alethia/bin/tofu_<v>` was SHA256-only and is **not** read.
5. **Download**, when `ALETHIA_ENGINE_SOURCE` allows it (§6): fetch, verify (§5.2), write atomically into
   the cache, use. Source `download`.
6. **Refuse**:
   `OpenTofu <v> is not available on this runner: it is not baked into the image, not in the engine cache, and ALETHIA_ENGINE_SOURCE=<value> does not allow downloading it. Bake it into the runner image, or set ALETHIA_ENGINE_SOURCE to upstream or mirror:<url>.`

The P0 mismatch reason (`mismatchReason`) disappears: by construction the binary is the requested version.
`Engine.Ran` is still probed and recorded, and a disagreement with `Resolved` is still a logged warning,
because the probe is the evidence.

### 5.2 Verification of a download

One trust root for build and run time: the catalog's `verify` block, which `scripts/verify-opentofu-release.sh`
also encodes (§7.1 keeps them equal).

```go
// packages/core/tofu/download.go

// downloadTofu fetches tofu_<v>_<os>_<arch>.zip, tofu_<v>_SHA256SUMS, .sig and .pem from base, verifies
// the SUMS file's keyless cosign signature against the catalog identity for v's minor, then the zip's
// line in the verified SUMS, extracts `tofu`, and renames it into dst atomically.
func downloadTofu(ctx context.Context, v, base, dst string, verify compat.EngineVerify) error

// verifySums checks sig/cert over sums with cosign; a seam so tests can reject a tampered file
// without a network or a real cosign.
var verifySums = cosignVerifyBlob
```

The runtime verifier execs `cosign verify-blob` with the identity
`<certificate_identity_prefix>v<MAJOR.MINOR>` (or `<prefix><prerelease_ref>` for an alpha or beta) and the
issuer, exactly as the script does. The runner image therefore ships the sha256-pinned `cosign` it already
fetches at build (`Dockerfile.base:138`) at `/usr/local/lib/alethia/cosign`, instead of discarding it.
A runner without cosign cannot download: it refuses with
`OpenTofu <v> must be downloaded, and verifying the download needs cosign, which this runner does not have. Install cosign, or use a runner image that bakes <v>.`
There is **no SHA256-only fallback**: an intact download from the same origin as its checksum proves nothing
about authenticity (research note §4). See §10 O3 for the native runner.

Verification failure text: `OpenTofu <v> failed signature verification and was not used: <cosign's first error line>.`

### 5.3 The baked set

`apps/runner/Dockerfile.base` bakes every catalog version with `baked: true`, each cosign-verified with
`--self-test` at build, into `/opt/alethia/engines/tofu/<v>/tofu`, and symlinks `/usr/local/bin/tofu` to the
default (the image's own build-time `tofu init` and anyone in a debug shell use that). ARGs:

```dockerfile
ARG TOFU_VERSION=1.13.11                 # the catalog default (kept: the static coupling reads it)
ARG TOFU_BAKED_VERSIONS="1.13.11"        # every baked version, space-separated
ARG TOFU_SHA256_1_13_11_AMD64=…          # one pair per baked version: dots become underscores
ARG TOFU_SHA256_1_13_11_ARM64=…
```

The image scan covers exactly what is baked, which is why only supported minors are baked.

### 5.4 The cache

Per runner host, shared by its workers, keyed by exact version. An entry is written only after
verification, through a temp file in the same directory and a rename, as `downloadTofu` does today, so two
workers downloading the same version at once both end with a complete binary. Nothing evicts entries in
P2; a cached engine is about 90 MB uncompressed, and the set a runner sees is small. Eviction is §10 O5.

### 5.5 Addendum: the cache and the container sandbox (#9199)

Decided by the build lane under the 2026-12 blanket OK; recorded here because neither the spec nor #9064
said whether the per-job container sandbox sees the cache.

**Where `ensureBinary` runs.** In the stage, inside the sandbox, as before. The stage resolves its engine
itself: for BYO-IaC it clones the module inside the stage (it holds the git token), and resolution reads that
module. So the runner cannot know the version before the container starts, and it cannot mount "the resolved
version" up front.

**What the stage sees.** One verified version's directory, `<cache>/<version>`, mounted read-only at its own
absolute path. Never the cache root: a job sees no other version and can add none. The runner passes the
cache root to the stage as `ALETHIA_STAGE_ENGINE_CACHE_DIR`, which also tells the stage never to download.

**How it gets there.** A stage that resolves a version that is not baked into the image, not on PATH and not
in a mounted directory stops before any `tofu` command runs, and writes `engine_needed: <version>` to
`result.json` (`tofu.EngineNeededError`). The container backend (`sandbox.Container.Engines`):

1. checks that the request is one exact version (no path separator, so it can only name a direct child of the
   cache root);
2. has the runner verify it into its own cache: `tofu.EnsureCachedEngine` uses a cache entry that runs and
   reports the version, else downloads and verifies it exactly as §5.2 does;
3. starts the stage once more with that directory mounted read-only. A second request is refused, not looped.

The work before resolution writes only to the stage's own temporary directories, so the second start repeats
the clone and nothing else. A non-baked engine costs one extra container start per job and one verified
download per runner host, not per job.

**How a cache entry stays trusted.** Only the runner writes the cache. An entry is verified once, when it is
downloaded (§5.2), and renamed into place atomically (§5.4). After that it is read-only to every job: the
mount is `:ro`, the root is never mounted, and a stage never runs the download path. A compromised job can
therefore not replace the binary that a later job on the same host runs.

**Why not the alternatives.** Mounting the whole cache read-only would show a job every version and still
leave the first download to someone. Letting `ensureBinary` download inside the sandbox would download once
per job (the stage's HOME is per job), and a writable shared cache would let one job plant a binary for the
next.

The Passthrough backend is unchanged: there the stage is the runner process, and it downloads into the cache
itself. The read-only property is proved by `TestSandboxEscape_EngineCacheIsReadOnly` (a real container,
gated on `ALETHIA_SANDBOX_E2E=1` like the other escape canaries) and, without docker, by the argv and
restart tests in `packages/core/sandbox/container_engine_test.go`.

---

## 6. Engine source and provider mirrors (Q4)

### 6.1 `ALETHIA_ENGINE_SOURCE`

Read once by the runner at start-up, validated, and passed to every job (and into the container sandbox's
environment).

| Value | Download step (§5.1 step 5) |
|---|---|
| `upstream` (default, also when unset) | From the catalog's `release_base_url`: `<base>/v<v>/<asset>`. |
| `mirror:<url>` | From `<url>/v<v>/<asset>`, the same asset names. `<url>` must be `https://` (an `http://` URL is accepted only for a loopback host, for tests). The signature is still verified against the upstream identity, so the mirror is an untrusted transport, not a new trust root. |
| `baked-only` | Never. The cache is not consulted either: in `baked-only` the only engines are the image's. |

```go
// packages/core/tofu/engine_source.go

// EngineSource is the parsed ALETHIA_ENGINE_SOURCE.
type EngineSource struct {
	Kind      string // "upstream" | "mirror" | "baked-only"
	MirrorURL string // set only for Kind == "mirror"
}

// ParseEngineSource parses the setting; "" means upstream.
func ParseEngineSource(raw string) (EngineSource, error)

// DownloadBase is the URL prefix a version is fetched from, and false when downloads are off.
func (s EngineSource) DownloadBase(catalog compat.EngineCatalog) (string, bool)
```

An invalid value stops the runner at start-up:
`ALETHIA_ENGINE_SOURCE="<raw>" is not valid. Use upstream, baked-only, or mirror:<https URL>.`

### 6.2 Providers: `TF_CLI_CONFIG_FILE`

The runner does not invent a provider-mirror setting. An operator who needs one writes a standard OpenTofu CLI
configuration file with a `provider_installation` block (`network_mirror`, or `oci_mirror` from OpenTofu
1.10) and sets `TF_CLI_CONFIG_FILE` to its path in the runner's environment. The runner:

- checks at start-up that the file exists and is readable, and stops with
  `TF_CLI_CONFIG_FILE=<path> cannot be read: <error>.` otherwise;
- passes the variable to every `tofu` child and mounts the file read-only into the container sandbox at the
  same path;
- never lets a job's snapshot, variables or module set or override it.

```go
// apps/runner/internal/agent/engine_source.go

// EngineSettings are the operator's engine and provider source settings, read once at start-up.
type EngineSettings struct {
	Source        tofu.EngineSource
	CLIConfigFile string // "" when TF_CLI_CONFIG_FILE is unset
}

// LoadEngineSettings reads and validates ALETHIA_ENGINE_SOURCE and TF_CLI_CONFIG_FILE.
func LoadEngineSettings(getenv func(string) string, stat func(string) (os.FileInfo, error)) (EngineSettings, error)
```

The customer's `.terraform.lock.hcl` still governs which provider versions are used; a mirror only changes
where they are fetched from. Run `tofu providers lock -platform=…` against the official registry ahead of
time so mirrored packages verify against the official hashes. That guidance goes on the self-hosting page.

### 6.3 What P2 does not test

Per Q4, an air-gapped install is not tested in P2. The units unit-test every `ALETHIA_ENGINE_SOURCE` value and
the CLI-config pass-through; an end-to-end air-gapped run is tested after the beta.

---

## 7. Gates

### 7.1 Drift test (`packages/core/compat/couplings_drift_test.go`)

"Every coupled place equals one value" becomes:

- `static_couplings[tofu].value` equals `engines[opentofu].default`, and so do `tofu.DefaultIaCVersion` and
  the Dockerfile's `ARG TOFU_VERSION`.
- The Dockerfile's `TOFU_BAKED_VERSIONS` is exactly `Baked()`, and each has both sha256 ARGs.
- The `IDENTITY_PREFIX` and `OIDC_ISSUER` constants in `scripts/verify-opentofu-release.sh` equal the
  catalog's `verify` values.
- `infra-templates.yml` reads its engine matrix from the catalog (no literal versions besides the coupled
  `TOFU_VERSION`).

### 7.2 Template gate (`.github/workflows/infra-templates.yml`)

A setup job emits the supported minors' `latest` from `matrix.json`; the plan and `tofu test` jobs run as a
matrix over that list. Today that list is `["1.13.11"]`, so the gate does the same work it does now.

### 7.3 Templates

Alethia's own templates state the catalog's supported range in `required_version` (today `~> 1.13.0`
replaces the loose `~> 1.1` / `>= 1.6`), so step 3 resolves them inside what the gate tests. This edit is not
in any P2 unit's scope; §9 lists it.

---

## 8. What this spec does not cover

- **P3's one-click "plan on the new engine"** (Q3's opt-in at upstream end of support). §2.3's hold is what
  makes it necessary; the action itself is P3.
- **Terraform** in any form (Q1).
- **An air-gapped end-to-end test** (Q4).
- **The verify/elench corpus per engine** (research note §5): per-engine fixture capture follows the gate
  matrix once a second minor is supported. With one supported minor it is today's corpus.

---

## 9. The units and the interface each owns

| Unit | Owns | Interface (this spec) |
|---|---|---|
| **#9061 IAC-P2b** catalog + gate | `engines` in `matrix.json`; `EngineCatalog` and its methods in `matrix.go`; the generated TS types; the drift test; the gate matrix | §1.2–§1.4, §7.1, §7.2. `DEFAULT_IAC_VERSION` reads `MATRIX.engines`. |
| **#9062 IAC-P2c** columns | `project_environments.engine_pin`, `engine_last_applied`, `engine_last_applied_job_id`, their checks, the back-fill migration | §3.1, §3.3. |
| **#9063 IAC-P2d** resolver | `tofu.Resolve`, `ResolveInput`, `Resolution`, `ResolveError`, `EngineWarning`, `CheckModuleEngine`; `Engine`'s new fields; `ensureBinary` steps 1–4 and 6; the apply-uses-the-plan's-engine rule; `scanByoIacFailClosed` calling `CheckModuleEngine`; receipt fields `tofu_version_resolved` / `tofu_version_reason` | §2, §3.4, §4.1, §4.5, §5.1. |
| **#9064 IAC-P2e** baked + download | `/opt/alethia/engines/tofu/<v>/tofu`; the Dockerfile ARGs; shipping cosign; `downloadTofu` with signature verification; the cache layout | §5.2–§5.4, and `ensureBinary` step 5. |
| **#9065 IAC-P2f** warnings + visibility | `lib/iac-engine/` (`ratchet.ts`, `audit.ts`, the metadata parser); `components/jobs/engine-version.tsx`; the `get_plan_result` field | §3.2, §4.2–§4.4. |
| **#9066 IAC-P2g** sources | `EngineSource`, `ParseEngineSource`, `DownloadBase`; `EngineSettings`, `LoadEngineSettings`; the self-hosting page | §6. |

**Scope corrections.** Building to this contract touches files that no unit's `scope:` line names today.
Each belongs to the unit in the right-hand column; the coordinator widens that unit's scope before it is
claimed (or splits it out), rather than the unit editing outside its scope:

| File | Why | Unit |
|---|---|---|
| `apps/console/scripts/gen-matrix.mjs` | Emits the `engines` types and guards their rules | #9061 |
| `apps/console/lib/compat/iac-engine.ts` | `DEFAULT_IAC_VERSION` reads the catalog | #9061 |
| `packages/core/types/project_config.go`, `packages/core/types/runner_capabilities.go` | `EngineSelection`; the `iac-engine-select` capability | #9063 |
| `apps/runner/internal/agent/stage.go` | `runIacScanStage` calls `CheckModuleEngine` | #9063 |
| `packages/core/verify/receipt.go`, `packages/core/verify/README.md`, `apps/cli/cmd/verify_receipt.go`, `packages/core/jsonbmirror/testdata/jsonb/*receipt.json` | The two new receipt fields, end to end | #9063 |
| `packages/core/go.mod` | `hashicorp/go-version` becomes a direct dependency | #9063 |
| `apps/console/app/server/actions/projects.ts` (`buildConfigSnapshot`), `apps/console/lib/runners/snapshot-capabilities.ts`, `apps/console/lib/db/programmables.sql` (`job_required_capabilities`) | Writing `iac_engine` on the snapshot, and requiring the capability for it | #9062 (it owns the columns the snapshot reads) |
| `apps/console/app/api/jobs/[id]/status/route.ts` | Calls `recordEngineApplied` and `auditEngineWarnings` on a terminal status | #9065 |
| `apps/console/lib/ai/mcp/reads.ts`, `apps/console/lib/ai/mcp/surface.ts` | `PlanFacts.iac_engine` and the output schema | #9065 |
| `apps/console/types/jsonb.types.ts` | `IacEngineMetadata` (the `execution_metadata.iac_engine` shape) and `IacEngineWarningAuditChanges` | #9065 |
| `infra/templates/project/*/main.tf` | `required_version` tightened to the catalog's supported range (§7.3) | #9061 |

The ordering the board already has (#9061 and #9062 before #9063, then #9064 and #9065, then #9066) holds.
One more ordering rule follows from §2.1: the runner that models `iac_engine` and advertises
`iac-engine-select` (#9063) ships before the console writes `iac_engine` onto a snapshot (#9062's snapshot
change is merged dark, behind the capability, or lands after #9063).

---

## 10. Decisions

These were the spec's open questions. Every one is **decided by the coordinator under the 2026-12 blanket
OK, 2026-12-09** (the founder's standing OK for technical calls), and each decision is the answer this spec
recommended: no answer was changed when it was adopted. They are technical decisions, not founder rulings (§0); a
founder ruling that contradicts one wins, and the decision here is then the defect.

| # | Question | Decision | Why |
|---|---|---|---|
| O1 | What becomes of `projects.iac_version` (and the design file's `IaC.Version`, the CLI's `--iac-version`)? | **The resolver ignores it.** It stays as stored, read-only, for wire compatibility in P2; a later unit retires it from the console, CLI and design file, or turns it into a project-level pin that seeds `engine_pin` on **new** environments only. | P0 ruled it "requested, never honoured", and since #9075 it holds the default on every new project. Reading it as a pin would freeze every project at 1.13.11 and bypass the code-decides steps. |
| O2 | Who builds the way an owner **sets** `engine_pin` (environment settings, CLI, MCP)? No P2 unit owns it. | **A follow-up unit after #9065** (#9134): an environment setting gated by the existing environment-update permission, `alethia env update --engine-version`, and the same field over MCP; setting a pin writes an audit row. Until then a pin can be set only by `.opentofu-version`, which needs no UI. | The resolver, ratchet and visibility are useful without it: the code-decides path (steps 2–3) is what unblocks BYO customers. |
| O3 | A **native** (non-image) runner without cosign: refuse to download, or fall back to SHA256-only? | **Refuse**, with the message in §5.2. | A SHA256 from the same origin as the binary proves integrity, not authenticity; the research note's whole point is one trust root. The native runner can install cosign or run the default from its PATH (§5.1 step 3). |
| O4 | A pin or `.opentofu-version` naming a minor the catalog does not list (newer than Alethia has tested, e.g. a fresh 1.14): run with a warning, or refuse? | **Run, with the `engine_unlisted` warning and the audit entry.** | Q2 covers out-of-support and flagged engines, not untested newer ones. The founder's "don't be a blocker" principle and Q2's spirit point to allowing it; the signature is still verified. |
| O5 | Engine cache eviction. | **None in P2**; add a size cap with least-recently-used eviction if a runner's cache passes 1 GB. | A runner sees few versions; an evicted engine is one verified download away. |
| O6 | Should a supported minor ever **not** be baked (download-only), to keep the image small? | **No, not while the catalog has one or two supported minors.** The schema keeps `supported` and `baked` separate so this can change as data. | Baking is what makes the common case offline and scanned. |
| O7 | Should engine warnings get their own `audit_action` enum value rather than `UPDATED` plus `changes.event`? | **No.** Follow the kubeconfig-mint precedent: the event name lives in `changes`. | A new enum value is a migration under the migration mutex for no reader that needs it. |
| O8 | How do `required_version` and the 1.12 `language` block combine when both are present? | **Both must hold (intersection)**, unless upstream documents that the `language` block replaces `required_version` for OpenTofu, in which case follow upstream. #9063 checks upstream's 1.12 source and documentation before building this branch and records which. | This spec does not restate syntax it has not read from upstream. The intersection is the safe default: it can only refuse more, never run an engine the module rejects. |
| O9 | `.opentofu-version` values other than an exact version (`latest`, `latest-allowed`, `min-required`, as tenv accepts). | **Not in P2**: they are the `engine_version_file` finding. | An exact version is unambiguous and auditable; the dynamic forms duplicate step 3. |
| O10 | Should an applied environment's hold (§2.3) also apply to step 3 when the catalog **drops** the minor it is held on? | **Yes, it stays held**, and it starts carrying `engine_eol` once upstream support ends. P3's one-click plan is the way off. | Q3: never move an applied environment automatically. Dropping a minor from the baked set does not remove it from the catalog; downloads still serve it. |
