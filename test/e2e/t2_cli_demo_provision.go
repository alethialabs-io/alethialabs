// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

// The CLI-only demo, ACTUALLY PERFORMED — MVP predicate 4's second clause.
//
// t2_cli_demo.go answers "does the command surface resolve": it runs `alethia <cmd> --help` for
// every step and ratchets both directions. That is a real claim and it is not this one. Nothing in
// this repo had ever PROVISIONED through the binary — the T2 spine writes the DEPLOY job straight
// into Postgres (controlplane.go's SeedDeployJob), so the CLI has never been the actor, and a
// prospect watching a demo is watching the actor.
//
// ── WHY A SECOND TABLE, AND WHY IT IS CROSS-CHECKED RATHER THAN MERGED ──
//
// CLIDemoSteps carries a command PREFIX (`{"project", "create"}`) because `--help` is all
// reachability needs. Performing the step needs a concrete invocation with real arguments, real
// ids threaded from the step before, and something to assert afterwards. Those are different
// shapes, so they are different tables.
//
// Two tables invite exactly one failure: they drift, and the bar silently stops performing a step
// while still reporting it. So every CLIDriven step must be accounted for in EXACTLY ONE of:
//
//	a BEAT           — the run performs it, with real arguments
//	cliDemoNotDriven — the run does not, and says why, in a sentence
//
// Neither a step with both nor a step with neither is allowed, and the check runs in the PURE half
// (t2_cli_demo_provision_pure_test.go) so it costs no cloud. That set difference is the same
// discipline MVP predicate 5 applies to the runbook beats, applied to its own harness — because
// "the bar does not quietly count a step it did not perform" is the only reason anyone should
// believe the bar.
//
// ── login IS THE RECORDED EXCEPTION, NOT A GAP ──
//
// The device flow needs a human by design; `ALETHIA_TOKEN` is the documented non-interactive
// substitute (apps/cli/cmd/auth_utils.go's ServiceTokenEnv, built for exactly this). That is
// written into cliDemoNotDriven rather than glossed, because a bar that quietly counted `login` as
// performed would be claiming the one thing it cannot do.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// CLIDemoRun is the state the beats thread through one another: ids the CLI mints as it goes.
//
// A struct rather than package-level vars because two beats read what a third wrote, and a
// half-populated run must be a visible zero value rather than a stale id left over from a previous
// invocation.
type CLIDemoRun struct {
	// Bin is the `alethia` binary under test.
	Bin string
	// Provider is the cloud this leg drives (hetzner|aws|gcp|azure|alibaba).
	Provider string
	// Region is the region the project provisions into.
	Region string
	// Project is the project NAME the run creates. It is the harness's ALETHIA_E2E_PROJECT.
	Project string
	// EnvName is the environment the beats plan/apply/destroy against. It is the harness's
	// ALETHIA_E2E_ENV (`<run_id>-<attempt>` in CI), and the `project-env` beat CREATES an
	// environment with exactly this name (#5095). It is set once, before the first beat, and no
	// beat may overwrite it: the cluster is named `<project>-<env NAME>` (CLIDemoClusterName), so
	// this value is the run tag the in-run sweep, the LB capture and the teardown all key on.
	EnvName string

	// ── minted as the run proceeds ──

	// ProjectID is captured from `project create`; every later beat addresses the project by id
	// rather than by name, because two projects may share a name (#2663) and resolving by name
	// would make the demo depend on which one the server picked.
	ProjectID string
	// IdentityID is the cloud identity `connector <cloud>` attached, and IdentityLabel its label —
	// the name a person types. The beats address the account by LABEL, because an id copied out
	// of another command's output is the handoff this dimension exists to prove gone; the id is
	// kept for the assertions that read the account back.
	IdentityID    string
	IdentityLabel string
	// ApplyJobID is the DEPLOY job `project apply` enqueued — what `jobs logs` follows.
	ApplyJobID string
	// Token is the seeded service token the CLI authenticates with (ALETHIA_TOKEN).
	Token string
	// OrgID is the org that token is pinned to, and the org the harness MUST register its runner
	// in — see #392 and LoadCLIDemoCreds.
	OrgID string
	// APIBase is the REAL console the CLI talks to — never the runner shim, which serves no
	// user-facing endpoint and whose whole point is that faking those would prove the CLI against
	// a mock.
	APIBase string
	// ClusterSets are the `--set` pairs that carry the workflow's cheap node shape into the
	// CLI-authored project. Built by CLIDemoClusterSets from ALETHIA_E2E_CLUSTER_JSON — the same
	// variable the seeded path merges — so the two cannot disagree. Empty on hetzner, which passes
	// no override.
	ClusterSets []string
	// RunnerID is the runner the harness registered. `project apply` REQUIRES it: without
	// --runner-id the CLI calls selectRunner(), which prompts — and a prompt in CI hangs until the
	// context kills it, reporting as "the CLI cannot reach apply" when the truth is that nobody
	// answered it.
	RunnerID string
	// GitOps holds the A0.6 repo coordinates the `apps-repo` and `chart-attach` beats wire into the
	// project (#5109): the apps-destination repo and the BYO chart. They come from the same
	// t2ArgoReposFromEnv the seeded path's applyToSnapshot reads, so the two paths wire the same
	// repos and the spine's A0.6 assertions address the same Application and Secret names on both.
	// ResolveCLIDemoRun sets it and refuses the run when the inputs are not wired.
	GitOps t2ArgoRepos
	// CertZone is the delegated zone and run-scoped domain the `dns-cert` beat authors, or nil when
	// this run does not prove the certificate (#1773, ALETHIA_E2E_ACM_CERT off or not on this cloud).
	// Set by cliDemoCertZoneFrom from the SAME acmCertConfig the seeded path's applyToSnapshot
	// writes, so the two paths ask for the same zone and the same name.
	CertZone *CLIDemoCertZone
	// Admin performs the steps a person takes in the org while the demo runs (#7454): listing the
	// run's environment on the token for automatic deploys, and approving the destroy. Set by
	// ResolveCLIDemoRun; nil on a run that drives no beat needing one, and a beat that does need it
	// fails rather than skipping the step.
	Admin CLIDemoAdmin
	// ApprovalID is the approval the destroy beat requested, captured from its exit-9 error
	// envelope (`error.operation.id`). Kept for the log and the assertions that read it back.
	ApprovalID string
}

// CLIDemoAdmin is what a person in the demo's org does while the run is in flight (#7454). Both
// steps are ones the service token must not be able to take for itself: a token that could list its
// own environments would deploy anywhere without anyone, and one that could approve its own destroy
// would make the approval meaningless. So neither is a CLI beat; the harness takes them as the org's
// owner, through scripts/cli-demo-approval.mts, against the product's own code.
type CLIDemoAdmin interface {
	// AutoApproveEnvironment lists environment envName of project projectID in the seeded token's
	// auto_approve_environment_ids, so the token's deploy to it runs without an approval (D2).
	AutoApproveEnvironment(ctx context.Context, projectID, envName string) error
	// Approve decides approval approvalID as a person in a console session, typing confirmEnvName
	// as the destroy confirmation, through the engine the console's decideApplyApproval calls.
	Approve(ctx context.Context, approvalID, confirmEnvName string) error
}

// CLIDemoApproval is the second half of a beat the control plane holds for a person's approval.
type CLIDemoApproval struct {
	// Rerun is the same operation, run again once the approval is decided. The CLI's approval
	// request is idempotent on plan, operation and credential, so the rerun gets the approved
	// approval back and queues the job with it.
	Rerun func(r *CLIDemoRun) []string
	// ConfirmName is what the approver types to confirm: for a destroy, the environment's name.
	ConfirmName func(r *CLIDemoRun) string
}

// CLIDemoCertZone is what the `dns-cert` beat puts into the run's environment.
type CLIDemoCertZone struct {
	// ZoneID is the PRE-DELEGATED hosted zone. Bringing it is what makes cloud_dns_enabled false, so
	// the validation record lands in a zone the public internet can resolve.
	ZoneID string
	// DomainName is the run-scoped name the certificate covers (acmCertDomain).
	DomainName string
}

// cliDemoCertZoneFrom returns the zone the `dns-cert` beat authors, or nil when the certificate
// scenario is not on for this run. `on` is acmCertConfig.decide()'s verdict, passed in rather than
// recomputed so the beat and runT2AcmCert cannot disagree about whether the run asked.
func cliDemoCertZoneFrom(c acmCertConfig, on bool) *CLIDemoCertZone {
	if !on {
		return nil
	}
	return &CLIDemoCertZone{ZoneID: c.zoneID, DomainName: c.domainName}
}

// CLIDemoPhase says WHERE in the provisioning spine a beat can run. It exists because the demo's
// order and the harness's order are not the same order, and pretending otherwise deadlocks.
//
// The spine registers a runner row, starts the runner process, and only then lets the CLI enqueue
// jobs (#5090). A beat that reads the cluster before convergence would read nothing. So each beat
// declares the window it is valid in, and the driver runs one window at a time from the place in the
// spine that window means.
type CLIDemoPhase string

const (
	// CLIDemoAuthoring — needs the CONSOLE only: identity, the connector, and authoring the
	// project. No job, no runner, no cluster.
	CLIDemoAuthoring CLIDemoPhase = "authoring"
	// CLIDemoEnqueue — creates the PLAN and then the DEPLOY job, ONE AT A TIME. It runs AFTER the
	// runner process has started (#5090), because the two cannot both be queued: every enqueue moves
	// the environment to QUEUED through the env-status CAS, and `enqueueDeploy` does not accept
	// QUEUED (apps/console/lib/db/env-status.ts) — a second job on an env with one in flight is
	// refused. So `project plan` passes `--wait`, which needs a live claimer, and `project apply`
	// runs only once the PLAN is terminal. That is also the order a person types them in.
	//
	// It used to run BEFORE the runner started, on the belief that the runner would "claim both".
	// It never could: run 36130590853's `apply` was refused because the PLAN was still QUEUED.
	CLIDemoEnqueue CLIDemoPhase = "enqueue"
	// CLIDemoConverged — the read-backs, valid only once the cluster is up and asserted: logs, the
	// cluster, the signed receipt, drift, cost, add-ons.
	CLIDemoConverged CLIDemoPhase = "converged"
	// CLIDemoTeardown — the demo ends where it started. The spine's own teardown remains as the
	// guaranteed backstop; it is idempotent, so a cluster the CLI already destroyed costs a no-op.
	CLIDemoTeardown CLIDemoPhase = "teardown"
)

// CLIDemoBeat is one step of the demo, performed through the real binary.
type CLIDemoBeat struct {
	// Phase is the window this beat is valid in. Required: a beat with no phase would be silently
	// dropped by every driver call, which is the "defined but never executed" state this whole
	// tier exists to make impossible.
	Phase CLIDemoPhase
	// StepID names the CLIDemoSteps entry this performs. Validated: a beat naming a step that does
	// not exist is a typo that would otherwise make the cross-check pass by accident.
	StepID string
	// Args builds the concrete argv (without the binary). It takes the run so a beat can address
	// what an earlier one minted.
	Args func(r *CLIDemoRun) []string
	// Stdin, when non-empty, is written to the command's stdin. Used by the connector beats, whose
	// credentials must NOT travel in argv — /proc is world-readable and argv reaches the process
	// list, which is the same reason the runner's bootstrap Jobs pass names and never values.
	Stdin func(r *CLIDemoRun) string
	// ReadBack, when set, is a READ-ONLY command run after the beat succeeds, whose output is what
	// After receives instead of the beat's own.
	//
	// It exists because some commands DO something and then print a progress UI rather than the id
	// they created. `connector <cloud>` is the case: it renders a three-step stepper and keeps
	// `initResp.IdentityID` to itself. Parsing a stepper for an id would be reading a UI; asking
	// the product what now EXISTS is the same answer from a stable surface.
	ReadBack func(r *CLIDemoRun) []string
	// After runs on success with the command's combined output: it captures ids into the run and
	// asserts what the step must have produced. A beat with no After proves only that the command
	// exited 0, which for a read-only step is the whole claim.
	After func(r *CLIDemoRun, out string) error
	// Timeout overrides the default per-beat bound. Zero means the default. Only the teardown
	// needs it: `project destroy --wait` blocks on a real cloud destroy, which outlasts a bound
	// sized for a command that talks to a console.
	Timeout time.Duration
	// Why documents anything surprising about the invocation. Optional.
	Why string
	// AwaitEnvSettled holds the beat until the run's environment is SETTLED — out of
	// QUEUED/PROVISIONING/DESTROYING — before it runs (#5090). Set on every beat that enqueues a
	// job after an earlier one did: the console refuses an enqueue on an env with a job in flight,
	// and under this harness the env does not settle when the job ends. The runner reports to the
	// Go shim, which runs the job-status SQL but not the console's env-status move (its FIDELITY
	// BOUNDARY, controlplane.go handleStatus), so the env waits for the console's convergence
	// backstop (lib/reconcile/converge.ts). A person on a real console never waits: the status
	// route settles it in the same request.
	AwaitEnvSettled bool
	// OrgAdmin, when set, runs after the beat and its After have succeeded: a step a PERSON takes in
	// the org that the demo's credential must not take for itself (#7454). The `project-env` beat uses
	// it to list the new environment on the token for automatic deploys (decision D2). It goes through
	// the run's CLIDemoAdmin, never through the CLI.
	OrgAdmin func(ctx context.Context, r *CLIDemoRun) error
	// Approval, when set, says the control plane holds this beat for a person's approval (#7454).
	// Args must then be the `--no-wait --output json` form, which requests the approval and exits 9;
	// the driver captures the approval id, has the run's CLIDemoAdmin approve it, and runs
	// Approval.Rerun, which finds the approved approval and queues the job. A first run that exits 0
	// fails the beat: it would mean the job was queued without an approval.
	Approval *CLIDemoApproval
	// Skip, when set and returning a non-empty sentence, withholds the beat on THIS run and logs the
	// sentence. It is for a beat whose input is itself optional — `dns-cert` exists only on a run that
	// proves the certificate. It never withholds a beat from the pre-spend checks: those build every
	// beat's argv regardless, so the invocation is proven to parse on runs that do not perform it.
	Skip func(r *CLIDemoRun) string
}

// cliDemoNotDriven records, per step id, WHY the provisioning run does not perform it. Every entry
// is a sentence a reader can disagree with — "not applicable" would be indistinguishable from an
// oversight, which is the state this file exists to make impossible.
var cliDemoNotDriven = map[string]string{
	"login": "the device flow needs a human at a browser BY DESIGN, and ALETHIA_TOKEN is the " +
		"documented non-interactive substitute (apps/cli/cmd/auth_utils.go ServiceTokenEnv). The run " +
		"authenticates with a service token this job minted, so the step is performed by a different " +
		"mechanism than a prospect would use — recorded rather than counted.",

	// The BYO surfaces. `chart-attach` IS driven (#5109): the nightly runs A0.6 on this leg too, and
	// on the CLI path nothing but the CLI can put the BYO chart into the project. The rest each need
	// their own fixture and already have a dimension that proves them end to end.
	"chart-scan": "`chart attach` already queues the scan itself (attachByoChart calls scanByoChart), so " +
		"a scan beat would put a second CHART_SCAN job in front of the PLAN. Its verdict would also never " +
		"be recorded here: finalizeChartScan runs in the console's job-status route, and this harness's " +
		"runner reports to the Go shim instead. The deploy does not gate on it.",
	"iac": "the BYO-IaC custody chain is the `byo-iac` dimension's whole assertion (a customer " +
		"OpenTofu root refused when unsafe, applied through the state proxy, drifted, healed, " +
		"destroyed, state cleared). It needs its own fixture module and its own budget.",
	"iac-attach": "same fixture surface as `iac` — proven by the `byo-iac` dimension.",
	"iac-scan":   "same fixture surface as `iac` — proven by the `byo-iac` dimension.",

	"promotion-approve": "an approval gate needs a promotion graph across two environments and a " +
		"protection rule to approve. That is B6's surface (t2_b6_promotion.go), which seeds it " +
		"directly; wiring it into a single-environment demo run would change what the demo IS.",

	"dns-delegation": "a CloudManual ceiling — delegating a real zone is a registrar action, so no " +
		"binary can perform it on any cloud. It is scored as a FAIL of the bar by maintainer ruling " +
		"and carries its own SatisfiedBy probe; performing it here is not possible by definition.",
}

// CLIDemoBeats is the ordered demo: an empty account to a running, verified, torn-down cluster.
//
// ORDER IS THE ARTIFACT. This is what a prospect watches, so the beats run in the sequence a human
// would type them, and a failure names the beat rather than a step number.
var CLIDemoBeats = []CLIDemoBeat{
	{
		StepID: "whoami",
		Phase:  CLIDemoAuthoring,
		Args:   func(_ *CLIDemoRun) []string { return []string{"whoami", "--no-input"} },
		Why:    "first command on a fresh machine — it proves the service token resolved to an org before anything is created.",
	},
	{
		StepID: "org-switch",
		Phase:  CLIDemoAuthoring,
		Args:   func(_ *CLIDemoRun) []string { return []string{"org", "list", "--no-input"} },
		Why: "`org list` rather than `org switch`: a service token is PINNED to one org by construction " +
			"(lib/cli/service-token.ts service_token_org_id), so switching is not a thing this credential " +
			"can do. Listing exercises the same org surface and does not pretend otherwise.",
	},
	{
		StepID:   "connector",
		Phase:    CLIDemoAuthoring,
		Args:     cliDemoConnectorArgs,
		Stdin:    cliDemoConnectorStdin,
		ReadBack: func(_ *CLIDemoRun) []string { return []string{"connector", "list", "--output", "json", "--no-input"} },
		After:    captureIdentityID,
		Why: "PER CLOUD, because `connector <cloud>` is five different commands wearing one noun — see " +
			"cliDemoConnectorFlags. A SECRET still travels over stdin and never argv (hetzner's token); " +
			"an ARN, a project id or a GUID is an identifier rather than a credential, so those go in " +
			"flags, which is the form the CLI itself documents for --no-input.",
	},
	{
		StepID: "project-create",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// --cloud-account is what makes the project PROVISIONABLE. Without it the project is
			// created with `cloud_identity_id: null` and the deploy has no credential to provision
			// with — a failure that surfaces during apply, long after the beat that should have
			// caught it. The account is named by the LABEL the connector beat read back, never by
			// its id: the id handoff is the thing #3662 deleted from the product.
			return []string{
				"project", "create", r.Project, "--region", r.Region, "--stage", "development",
				"--cloud-account", r.IdentityLabel, "--output", "json", "--no-input",
			}
		},
		After: captureProjectID,
	},
	{
		StepID: "project-env",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// `dedicated` is spelled out: the route's default for an ADDED environment is
			// `namespace`, which would place this tier on the default Fabric — a Fabric no job
			// here ever provisions — instead of giving it the cluster the demo deploys.
			return []string{
				"project", "env", "add", r.EnvName, "--project", r.ProjectID,
				"--stage", "development", "--placement-mode", "dedicated", "--no-input",
			}
		},
		ReadBack: func(r *CLIDemoRun) []string {
			return []string{"project", "env", "list", "--project", r.ProjectID, "--output", "json", "--no-input"}
		},
		After:    assertRunTaggedEnv,
		OrgAdmin: cliDemoAutoApproveRunEnv,
		Why: "the environment carries the RUN TAG, through the same input a person uses to name one " +
			"(#5095). The cluster is named `<project>-<environment name>`, and `project create --stage " +
			"development` names the default environment `development`, which carries no run tag. A " +
			"cluster without the tag defeats the run-scoped sweep (`cluster=<project>-<env>`) and the " +
			"in-process teardown, which derive the name from the same CLIDemoRun fields. Once it exists, " +
			"the org's owner lists it on the token for automatic deploys (#7454, decision D2): the " +
			"environment is `development`, never production, and without the listing the `apply` beat " +
			"is refused 403 approval_required.",
	},
	{
		StepID: "classify",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// All four positionals, as the command documents for a scripted caller: the dimension and
			// the value are the ones the seed step defined in this org. `project`, not
			// `project_environment`: the console folds the project's assignments into every
			// environment's snapshot, and a project-level tag reaches every stack the demo builds.
			return []string{
				"classification", "assign", "project", r.ProjectID,
				e2eRunDimension, e2eRunValue(r.EnvName), "--no-input",
			}
		},
		ReadBack: func(r *CLIDemoRun) []string {
			return []string{"classification", "show", "project", r.ProjectID, "--output", "json", "--no-input"}
		},
		After: assertRunClassified,
		Why: "the `e2e-run` classification is the sweep handle (#5096). The console builds this " +
			"project's config, so its `alethia:project-id` is the project's UUID and no sweeper selects " +
			"on it; `alethia:e2e-run=e2e-<ENV>` is what the in-run teardown (ALETHIA_E2E_SCOPE_KEY) and " +
			"the orphan reaper find it by. It runs before the PLAN because the plan and the deploy " +
			"snapshot the classification that exists when they are enqueued.",
	},
	{
		StepID: "component-kinds",
		Phase:  CLIDemoAuthoring,
		Args:   func(_ *CLIDemoRun) []string { return []string{"project", "component", "kinds", "--no-input"} },
	},
	{
		StepID: "component-add",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// `--set` is REQUIRED: a cluster with no fields is refused server-side with
			// "No values to set". And `--name` is omitted deliberately — cluster is a singleton
			// and the CLI ignores the flag for singletons, so passing it would be cargo.
			//
			// The node shape comes from the workflow's own ALETHIA_E2E_CLUSTER_JSON rather than
			// being written here: the seeded path merges that variable into its snapshot, and the
			// CLI path must land on the same shape or aws takes the template default
			// (m5a.4xlarge x2) and the cost guard refuses the run. The min/max below are the floor
			// the shape overrides where it says so.
			argv := []string{
				"project", "component", "add", "--project", r.ProjectID, "--kind", "cluster",
				"--env", r.EnvName, "--set", "node_min_size=1", "--set", "node_max_size=2",
			}
			argv = append(argv, r.ClusterSets...)
			return append(argv, "--no-input")
		},
	},
	{
		StepID: "manifest-init",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// #3662's golden path, driven through the REAL binary rather than assembled by the
			// harness. `alethia init` writes the same project the beats above created one command
			// at a time — same name, same region, same account, addressed by LABEL — and the next
			// beat plans it. A harness that built the YAML itself would be a second opinion about
			// the file format, which is the defect this dimension exists to detect.
			//
			// `--skip-manifest` is NOT passed: writing the file is the point. The login step is
			// skipped on its own, because ALETHIA_TOKEN is already a live credential.
			return []string{
				"init", "--web-origin", r.APIBase, "--file", cliDemoManifestPath(r),
				"--project", r.Project, "--region", r.Region,
				"--cloud-account", r.IdentityLabel, "--no-input",
			}
		},
		Why: "the file a prospect commits, written BY the product rather than by this harness.",
	},
	{
		StepID: "manifest-plan",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			return []string{"plan", "--file", cliDemoManifestPath(r), "--no-input"}
		},
		After: assertManifestPlanIsClean,
		Why: "`alethia plan` over the file `alethia init` just wrote must find the project ALREADY " +
			"there — the commands and the file describe one project, or they describe two.",
	},
	// ── THE TWO A0.6 REPOS (#5109). On the seeded path t2ArgoRepos.applyToSnapshot writes both
	//    into the job row. Here the console builds the snapshot from what the CLI authored, so
	//    unless a beat wires them the deploy correctly derives no `apps` Application. Run 36141504059
	//    got that far: deploy SUCCESS, then A0.6 red on "apps" missing.
	//
	//    Both come AFTER manifest-plan on purpose. That beat asserts the file `init` wrote and the
	//    project the commands built are the same shape, and neither beat below is something `init`
	//    writes. Both come BEFORE the enqueue phase, because the PLAN and the DEPLOY snapshot what
	//    exists when they are enqueued. ──
	{
		StepID: "apps-repo",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			return []string{
				"project", "component", "add", "--project", r.ProjectID, "--kind", "repositories",
				"--env", r.EnvName, "--set", "apps_destination_repo=" + r.GitOps.appsRepo, "--no-input",
			}
		},
		ReadBack: func(r *CLIDemoRun) []string {
			return []string{
				"project", "component", "list", "--project", r.ProjectID, "--env", r.EnvName,
				"--kind", "repositories", "--output", "json", "--no-input",
			}
		},
		After: assertAppsRepoWired,
		Why: "the `repositories` singleton is what buildConfigSnapshot emits as " +
			"repositories.apps_destination_repo, which is what makes the runner render the `apps` " +
			"app-of-apps and its `repo-apps` credential.",
	},
	{
		StepID: "chart-attach",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// The id is the seeded path's byoAddonID, so the spine's A0.6 assertions address
			// `addon-byo-e2e` and `repo-byo-<hash>` on both paths without a second set of names.
			return []string{
				"chart", "attach", byoAddonID, "--project", r.ProjectID, "--env", r.EnvName,
				"--repo", r.GitOps.byoChartRepo, "--chart-path", r.GitOps.byoChartPath,
				"--ref", r.GitOps.byoRevision, "--namespace", r.GitOps.byoNamespace, "--no-input",
			}
		},
		ReadBack: func(r *CLIDemoRun) []string {
			return []string{
				"chart", "list", "--project", r.ProjectID, "--env", r.EnvName, "--output", "json", "--no-input",
			}
		},
		After: assertByoChartAttached,
		Why: "a `source='byo'` project_addons row, which resolveByoChartInstall renders as the same " +
			"managed git-source add-on the seeded path appends. The attach also queues a CHART_SCAN, " +
			"which the runner claims once it starts. The deploy does not wait for its verdict.",
	},
	// ── THE CERTIFICATE (#1773, #5087). On the seeded path acmCertConfig.applyToSnapshot writes the
	//    brought zone and the certificate ask straight into the job row. Here the console builds the
	//    snapshot from what the CLI authored, so without this beat the deploy asks for no certificate
	//    and runT2AcmCert asserts one nothing requested. Run 36639509726 is the record: the aws leg
	//    passed every beat, the deploy carried `route53_zone_id = ""` and no aws_acm_certificate, and
	//    the verdict blamed a delegation that `dig NS` shows is in place.
	//
	//    After manifest-plan for the same reason as the two repo beats (it asserts 0 components), and
	//    before the enqueue phase, because the DEPLOY snapshots what exists when it is enqueued. ──
	{
		StepID: "dns-cert",
		Phase:  CLIDemoAuthoring,
		Args:   cliDemoDNSCertArgs,
		Skip: func(r *CLIDemoRun) string {
			if r.CertZone != nil {
				return ""
			}
			return "this run does not prove the ACM certificate (ALETHIA_E2E_ACM_CERT is off, or this cloud " +
				"has no certificate lane), so there is no delegated zone to bring"
		},
		ReadBack: func(r *CLIDemoRun) []string {
			return []string{
				"project", "component", "list", "--project", r.ProjectID, "--env", r.EnvName,
				"--kind", "dns", "--output", "json", "--no-input",
			}
		},
		After: assertDNSCertWired,
		Why: "the same two halves the seeded path writes: zone_id brings the delegated zone, and " +
			"managed_certificate is the ask (the aws template reads it as acm_certificate_enable). " +
			"`provider` is left unset, as on the seeded path, so the zone is the cloud's native DNS — " +
			"acm-certificate.tf builds only when dns_provider is native.",
	},
	{
		StepID: "staged",
		Phase:  CLIDemoAuthoring,
		Args: func(r *CLIDemoRun) []string {
			// BY NAME. `project get` takes `[project_name]`, and handing it an id returns 404 —
			// which reads as "the project vanished" rather than "wrong argument".
			return []string{"project", "get", r.Project, "--output", "json", "--no-input"}
		},
	},
	{
		StepID: "plan",
		Phase:  CLIDemoEnqueue,
		Args: func(r *CLIDemoRun) []string {
			// --wait, and it is REQUIRED (#5090): the environment admits one job in flight, so the
			// `apply` beat below is refused while this PLAN is still QUEUED or PROCESSING. The runner
			// process is already running when this phase executes, so the wait has a claimer.
			return []string{"project", "plan", "--project-id", r.ProjectID, "--env", r.EnvName, "--runner-id", r.RunnerID, "--wait", "--no-input"}
		},
		// A real `tofu plan` on the runner, not a console round-trip: the default bound is sized
		// for the latter.
		Timeout: cliDemoPlanWait,
		Why: "the prospect's order — plan, read it, then apply. `--wait` is what makes the next beat " +
			"legal: an env with a job in flight refuses a second one (409, #5090).",
	},
	{
		StepID: "apply",
		Phase:  CLIDemoEnqueue,
		Args: func(r *CLIDemoRun) []string {
			return []string{"project", "apply", "--project-id", r.ProjectID, "--env", r.EnvName, "--runner-id", r.RunnerID, "--latest-plan", "--no-wait", "--no-input"}
		},
		After:           captureApplyJobID,
		AwaitEnvSettled: true,
		Why: "the beat the whole dimension exists for — the DEPLOY job is enqueued BY THE CLI, not by a " +
			"seeded row. --runner-id is REQUIRED: without it the CLI calls selectRunner(), which prompts, " +
			"and a prompt in CI hangs until the context kills it and reports as an unreachable command. " +
			"--latest-plan deploys the plan the `plan` beat made: a deploy applies a reviewed plan, and " +
			"without a plan reference the CLI would preview again first, whose PLAN job id would be the " +
			"first id in the output instead of the DEPLOY's. --no-wait: the deploy is automatic only " +
			"because the `project-env` beat's owner step listed the environment on the token (#7454). " +
			"If that listing did not take, the deploy needs an approval nobody will give, and --no-wait " +
			"exits 9 at once instead of waiting out the approval's expiry.",
	},
	{
		StepID: "jobs-logs",
		Phase:  CLIDemoConverged,
		Args:   func(r *CLIDemoRun) []string { return []string{"jobs", "logs", r.ApplyJobID, "--no-input"} },
	},
	{
		StepID: "cluster-get",
		Phase:  CLIDemoConverged,
		Args:   func(r *CLIDemoRun) []string { return []string{"clusters", "get", r.Project, "--no-input"} },
		Why: "BY PROJECT NAME. `cluster get`'s selector matches a project name, a cluster name or a " +
			"CLUSTER id (apps/cli/cmd/clusters_get.go clusterMatches) — never a project id, so " +
			"passing ProjectID matched nothing and exited non-zero.",
	},
	{
		StepID: "receipt-verify",
		Phase:  CLIDemoConverged,
		Args: func(r *CLIDemoRun) []string {
			return []string{"verify", "receipt", "--job", r.ApplyJobID, "--no-input"}
		},
		Why: "the signed ed25519 receipt sealed to the plan hash — the claim the demo's close rests on.",
	},
	{
		StepID: "drift",
		Phase:  CLIDemoConverged,
		Args: func(r *CLIDemoRun) []string {
			return []string{"drift", "show", "--project", r.ProjectID, "--env", r.EnvName, "--no-input"}
		},
	},
	{
		StepID: "cost",
		Phase:  CLIDemoConverged,
		Args: func(r *CLIDemoRun) []string {
			return []string{"cost", "show", "--project", r.ProjectID, "--env", r.EnvName, "--no-input"}
		},
	},
	{
		StepID: "addons",
		Phase:  CLIDemoConverged,
		Args: func(r *CLIDemoRun) []string {
			return []string{"addon", "list", "--project", r.ProjectID, "--env", r.EnvName, "--no-input"}
		},
	},
	{
		StepID: "destroy",
		Phase:  CLIDemoTeardown,
		Args: func(r *CLIDemoRun) []string {
			return []string{"project", "destroy", "--project-id", r.ProjectID, "--env", r.EnvName, "--yes", "--no-wait", "--output", "json", "--no-input"}
		},
		Approval: &CLIDemoApproval{
			Rerun: func(r *CLIDemoRun) []string {
				return []string{"project", "destroy", "--project-id", r.ProjectID, "--env", r.EnvName, "--yes", "--wait", "--no-input"}
			},
			ConfirmName: func(r *CLIDemoRun) string { return r.EnvName },
		},
		Timeout:         30 * time.Minute,
		AwaitEnvSettled: true,
		Why: "the demo ends where it started — and an un-torn-down demo is a standing bill, which the orphan " +
			"reaper would otherwise find. A service token's destroy always needs a person's approval (table " +
			"4.2, #7454), so the beat runs the way a pipeline would: `--no-wait` requests the approval and " +
			"exits 9 with its id in `error.operation.id`, the org's owner approves it in a console session, " +
			"and the same destroy with `--wait` finds the approved approval and queues.",
	},
}

// t2ClusterTarget names the project and environment this run's cluster is built from — the pair
// the in-process teardown destroys, the hetzner LB capture scopes to, and the cluster_name
// assertion checks (#5095).
//
// On the seeded path that is the harness's own ALETHIA_E2E_PROJECT / ALETHIA_E2E_ENV. On the
// cli-demo path the CLI authored the project, so the answer is whatever the beats actually passed
// to `project create` and `project env add` — read off the run, never restated. Run 36135826614
// is why: the beats deployed `alethia-nl-development` while the teardown destroyed
// `alethia-nl-36135826614-1`, and only the state-driven destroy kept that from being a leak.
//
// Called when the teardown RUNS rather than when it is registered, so it sees the run as the beats
// left it.
func t2ClusterTarget(project, env string, cliDemo *CLIDemoRun) (string, string) {
	if cliDemo != nil {
		return cliDemo.Project, cliDemo.EnvName
	}
	return project, env
}

// cliDemoAutoApproveRunEnv is the `project-env` beat's owner step: the environment the beat just
// added is listed on the token for automatic deploys (#7454, decision D2).
func cliDemoAutoApproveRunEnv(ctx context.Context, r *CLIDemoRun) error {
	if r.Admin == nil {
		return fmt.Errorf("the run has no CLIDemoAdmin, so nobody can list environment %q on the token. "+
			"The `apply` beat would be refused 403 approval_required; ResolveCLIDemoRun sets it", r.EnvName)
	}
	return r.Admin.AutoApproveEnvironment(ctx, r.ProjectID, r.EnvName)
}

// cliDemoManifestPath is where this run's `alethia.yaml` lives.
//
// Deterministic from the run rather than stored on it, so the two beats that use it agree without
// a field to keep in step; the directory is created here because `init` writes a file into it and
// will not create a parent.
func cliDemoManifestPath(r *CLIDemoRun) string {
	dir := filepath.Join(os.TempDir(), "alethia-cli-demo-"+r.Project)
	_ = os.MkdirAll(dir, 0o755)
	return filepath.Join(dir, "alethia.yaml")
}

// assertManifestPlanIsClean is the manifest beats' claim: the file the product wrote names the
// project the commands built, and the reader agrees with the writer about the file's format.
//
// It reads the WHOLE summary line and the header, not a substring of either. `0 projects to create`
// alone was too weak to fail: `counts()` also reports environments and components, and the summary
// line BEGINS with the project clause — so the match passed whether the rest said `0 environments`
// or `9`, and passed for a plan that would re-upsert every component the demo had added. An
// assertion that cannot distinguish the state it claims from the state it warns about is a step the
// bar performs and does not check.
//
// WHY ALL THREE COUNTS ARE ZERO, and why that is a claim about the server rather than a guess. The
// `project-create` beat passes `--stage development` and declares no matrix, and the create route
// names the default environment after the stage (`name: input.environment_stage` in
// lib/queries/projects.ts) and adds a `preview` namespace beside it. `alethia init` writes one
// environment named after `--stage`, which defaults to the same `development`, placed `dedicated`
// because it is first — which is what the route gave the default environment. So the file's one
// environment is the project's one default environment, and the plan has nothing to create.
//
// `preview` is on the server and not in the file, so it is reported as left alone and counted
// nowhere. That is the reader's promise — what the file does not mention is not touched — and the
// same promise covers the component the `component-add` beat created, which is why the component
// count is zero rather than one.
func assertManifestPlanIsClean(r *CLIDemoRun, out string) error {
	if strings.Contains(out, "cannot be applied as written") {
		return fmt.Errorf("`alethia plan` REFUSED the manifest `alethia init` had just written — the "+
			"writer and the reader disagree about the file's own format:\n%s", out)
	}
	// The header proves the file round-tripped the run's OWN identity: `init` was given the project
	// name and the region on the command line, wrote them, and `plan` read them back. A file
	// describing some other project would still plan cleanly against itself.
	for _, want := range []string{r.Project, r.Region} {
		if want != "" && !strings.Contains(out, want) {
			return fmt.Errorf("`alethia plan` over the manifest `alethia init` wrote does not name %q — "+
				"the file does not describe the project the beats built:\n%s", want, out)
		}
	}
	const wantSummary = "0 projects to create · 0 environments · 0 components"
	if !strings.Contains(out, wantSummary) {
		return fmt.Errorf("`alethia plan` over the run's own manifest did not summarise as %q. A project "+
			"count above zero means the file and the commands describe two different projects; a different "+
			"environment or component count means the writer and the reader disagree about what the file "+
			"declares:\n%s", wantSummary, out)
	}
	return nil
}

// assertAppsRepoWired is the `apps-repo` beat's read-back: the run's environment holds a
// `repositories` component whose apps_destination_repo is EXACTLY the repo the beat set (#5109).
//
// Exact equality, because this is the value the runner derives the `apps` Application and the
// `repo-apps` credential from. A normalised or truncated URL would get past this check and fail
// later as an A0.6 convergence timeout, after the cluster has been paid for.
func assertAppsRepoWired(r *CLIDemoRun, out string) error {
	want := r.GitOps.appsRepo
	if want == "" {
		return fmt.Errorf("the run carries no apps repo, so there was nothing to wire; ResolveCLIDemoRun should have refused before any beat ran")
	}
	start := strings.Index(out, "[")
	end := strings.LastIndex(out, "]")
	if start == -1 || end <= start {
		return fmt.Errorf("`project component list --output json` produced no JSON array:\n%s", out)
	}
	var comps []struct {
		Kind   string         `json:"kind"`
		Config map[string]any `json:"config"`
	}
	if err := json.Unmarshal([]byte(out[start:end+1]), &comps); err != nil {
		return fmt.Errorf("parsing the component list: %w\n%s", err, out)
	}
	for _, c := range comps {
		if c.Kind != "repositories" {
			continue
		}
		got, _ := c.Config["apps_destination_repo"].(string)
		if got != want {
			return fmt.Errorf("environment %q stores apps_destination_repo %q, want %q. The deploy renders "+
				"the `apps` Application from the stored value, so A0.6 would assert a repo the beat did not set",
				r.EnvName, got, want)
		}
		return nil
	}
	return fmt.Errorf("`project component add --kind repositories` succeeded, but environment %q lists no "+
		"repositories component. The deploy would render no `apps` Application, and A0.6 would fail after "+
		"the cluster was bought:\n%s", r.EnvName, out)
}

// assertByoChartAttached is the `chart-attach` beat's read-back: the run's environment holds the
// BYO chart under the seeded id with the coordinates the beat sent (#5109).
//
// Every coordinate is compared, not just the id. The runner renders the Application from repo,
// path and ref, and the credential Secret's name is a hash of the repo URL. So any rewritten field
// would produce a different Application or a different Secret, and the spine's A0.6 assertions,
// which address them by the seeded names, would fail only after the cluster was bought.
func assertByoChartAttached(r *CLIDemoRun, out string) error {
	g := r.GitOps
	if g.byoChartRepo == "" {
		return fmt.Errorf("the run carries no BYO chart repo, so there was nothing to attach; ResolveCLIDemoRun should have refused before any beat ran")
	}
	start := strings.Index(out, "{")
	end := strings.LastIndex(out, "}")
	if start == -1 || end <= start {
		return fmt.Errorf("`chart list --output json` produced no JSON object:\n%s", out)
	}
	var view struct {
		Environment string `json:"environment"`
		Charts      []struct {
			ID        string `json:"id"`
			RepoURL   string `json:"repo_url"`
			ChartPath string `json:"chart_path"`
			Ref       string `json:"ref"`
			Namespace string `json:"namespace"`
		} `json:"charts"`
	}
	if err := json.Unmarshal([]byte(out[start:end+1]), &view); err != nil {
		return fmt.Errorf("parsing the chart list: %w\n%s", err, out)
	}
	if view.Environment != r.EnvName {
		return fmt.Errorf("`chart list --env %s` answered for environment %q. The chart would be attached "+
			"to a tier the deploy does not build", r.EnvName, view.Environment)
	}
	for _, c := range view.Charts {
		if c.ID != byoAddonID {
			continue
		}
		var diffs []string
		for _, f := range []struct{ name, got, want string }{
			{"repo_url", c.RepoURL, g.byoChartRepo},
			{"chart_path", c.ChartPath, g.byoChartPath},
			{"ref", c.Ref, g.byoRevision},
			{"namespace", c.Namespace, g.byoNamespace},
		} {
			if f.got != f.want {
				diffs = append(diffs, fmt.Sprintf("%s=%q (want %q)", f.name, f.got, f.want))
			}
		}
		if len(diffs) > 0 {
			return fmt.Errorf("chart %q is stored with %s. The deploy renders %s from the stored "+
				"values, so A0.6 would assert a chart the beat did not attach", byoAddonID,
				strings.Join(diffs, ", "), g.byoAppName())
		}
		return nil
	}
	ids := make([]string, 0, len(view.Charts))
	for _, c := range view.Charts {
		ids = append(ids, c.ID)
	}
	return fmt.Errorf("`chart attach %s` succeeded, but environment %q lists no chart with that id "+
		"(listed: %v). The server keeps an id that is already a slug unchanged, so a different id means "+
		"the attach went somewhere else:\n%s", byoAddonID, r.EnvName, ids, out)
}

// cliDemoDNSCertArgs builds the `dns-cert` beat: the run's environment gets a `dns` singleton that
// brings the delegated zone and asks for the managed certificate.
//
// It builds a full argv even when the run carries no zone, with empty values. The pre-spend flag
// check runs every beat's argv through the real parser on every run, and building it here means a
// cheap hetzner dispatch still proves the aws invocation parses. DriveCLIDemoPhase never performs it
// without a zone, because the beat's Skip withholds it first.
func cliDemoDNSCertArgs(r *CLIDemoRun) []string {
	var zoneID, domain string
	if r.CertZone != nil {
		zoneID, domain = r.CertZone.ZoneID, r.CertZone.DomainName
	}
	return []string{
		"project", "component", "add", "--project", r.ProjectID, "--kind", "dns", "--env", r.EnvName,
		"--set", "enabled=true",
		"--set", "zone_id=" + zoneID,
		"--set", "domain_name=" + domain,
		"--set", "managed_certificate=true",
		"--no-input",
	}
}

// assertDNSCertWired is the `dns-cert` beat's read-back: the run's environment holds a `dns`
// component that is enabled, brings EXACTLY the zone and domain the beat set, and asks for the
// certificate.
//
// Every field is compared, because each one alone changes what the deploy builds: a lost zone_id
// makes the template create its own zone (which proves nothing about delegation), a lost
// managed_certificate builds no certificate, and a rewritten domain requests a certificate for a
// name the run did not scope.
func assertDNSCertWired(r *CLIDemoRun, out string) error {
	if r.CertZone == nil {
		return fmt.Errorf("the run carries no delegated zone, so there was nothing to wire; the beat's Skip should have withheld it")
	}
	start := strings.Index(out, "[")
	end := strings.LastIndex(out, "]")
	if start == -1 || end <= start {
		return fmt.Errorf("`project component list --output json` produced no JSON array:\n%s", out)
	}
	var comps []struct {
		Kind   string         `json:"kind"`
		Config map[string]any `json:"config"`
	}
	if err := json.Unmarshal([]byte(out[start:end+1]), &comps); err != nil {
		return fmt.Errorf("parsing the component list: %w\n%s", err, out)
	}
	for _, c := range comps {
		if c.Kind != "dns" {
			continue
		}
		var diffs []string
		if got, _ := c.Config["enabled"].(bool); !got {
			diffs = append(diffs, fmt.Sprintf("enabled=%v (want true)", c.Config["enabled"]))
		}
		if got, _ := c.Config["zone_id"].(string); got != r.CertZone.ZoneID {
			diffs = append(diffs, fmt.Sprintf("zone_id=%q (want %q)", got, r.CertZone.ZoneID))
		}
		if got, _ := c.Config["domain_name"].(string); got != r.CertZone.DomainName {
			diffs = append(diffs, fmt.Sprintf("domain_name=%q (want %q)", got, r.CertZone.DomainName))
		}
		if got, _ := c.Config["managed_certificate"].(bool); !got {
			diffs = append(diffs, fmt.Sprintf("managed_certificate=%v (want true)", c.Config["managed_certificate"]))
		}
		if len(diffs) > 0 {
			return fmt.Errorf("environment %q stores its dns component with %s. The deploy builds the "+
				"certificate from the stored values, so runT2AcmCert would assert a certificate the beat did "+
				"not ask for", r.EnvName, strings.Join(diffs, ", "))
		}
		return nil
	}
	return fmt.Errorf("`project component add --kind dns` succeeded, but environment %q lists no dns "+
		"component. The deploy would ask for no certificate:\n%s", r.EnvName, out)
}

// cliDemoBeatsFor returns the beats DriveCLIDemoPhase performs for one phase of this run, in table
// order, and the sentence logged for each beat withheld by its Skip.
//
// Split from the driver so the withholding is testable without a binary: a beat that is silently
// dropped and a beat that is withheld with a reason must never look the same.
func cliDemoBeatsFor(run *CLIDemoRun, phase CLIDemoPhase) (beats []CLIDemoBeat, skipped []string) {
	for _, b := range CLIDemoBeats {
		if b.Phase != phase {
			continue
		}
		if b.Skip != nil {
			if why := b.Skip(run); why != "" {
				skipped = append(skipped, fmt.Sprintf("%s: %s", b.StepID, why))
				continue
			}
		}
		beats = append(beats, b)
	}
	return beats, skipped
}

// cliDemoPerformedBeatCount is how many beats this run performs across every phase, which is what
// the spine's closing log may claim. len(CLIDemoBeats) would count a withheld beat as performed.
func cliDemoPerformedBeatCount(run *CLIDemoRun) int {
	n := 0
	for _, phase := range []CLIDemoPhase{CLIDemoAuthoring, CLIDemoEnqueue, CLIDemoConverged, CLIDemoTeardown} {
		beats, _ := cliDemoBeatsFor(run, phase)
		n += len(beats)
	}
	return n
}

// cliDemoConnectorFlags is the NON-INTERACTIVE invocation of `connector <cloud>`, per cloud.
//
// ── WHY THIS TABLE EXISTS (#4083) ──
//
// `connector` is one noun wearing five commands, and they share almost no flags. The beat used to
// build ONE argv for every cloud — `connector <provider> --token-stdin --no-input` — and
// `--token-stdin` is registered on exactly one command, apps/cli/cmd/connector_hetzner.go's. On
// aws, gcp and azure cobra rejected the unknown flag and the run died at the beat, so three of the
// dimension's five cells could not be driven at all. A comment right here asserted the other clouds
// were "skipped with a recorded reason at run time"; DriveCLIDemoPhase has no skip path. That
// sentence is why nobody looked, and it is deleted rather than corrected.
//
// ── NOTHING HERE IS INVENTED VOCABULARY ──
//
// The CLI programme already ratified what a non-interactive connector creation IS for each cloud,
// and asserts it behaviourally: apps/cli/cmd/cov_connectors_test.go's connCompleteCases drives
// exactly these flag sets with prompting ENABLED and requires that no form opens and the command
// reaches the control plane. Each command's own Long text calls its flag "the flag form of that
// same paste, so the command works under --no-input". So this table adopts a surface that exists;
// it does not ask for a new one.
//
// ── WHERE THE VALUES COME FROM ──
//
// The ambient credential handles the workflow already exports for the leg (see the job-level env in
// .github/workflows/e2e-nightly.yml and t2_providers.go's credsPresent rows), so the identity the
// CLI creates names the SAME account the runner provisions into. gcp's project and azure's
// subscription go through t2AmbientAccountID, which is the harness's existing mirror of the
// runner's resolveAmbientAccountID — one resolution order, not two.
//
// A MISSING ENTRY IS NOT AN EMPTY ONE. ValidateCLIDemoBeats requires a row for every provider in
// t2ProviderTable, so a sixth cloud joining the harness reds here instead of quietly rebuilding the
// hetzner argv under a different name.
var cliDemoConnectorFlags = map[string]func() []string{
	// The only cloud whose connector takes a plain SECRET, which is why it is the only one whose
	// credential goes over stdin — argv reaches /proc and the process list.
	"hetzner": func() []string { return []string{"--token-stdin"} },

	// The e2e nightly role itself. It is a repo VARIABLE, not a secret, precisely because a role
	// ARN is an identifier — the same reason it is safe in argv here.
	"aws": func() []string { return []string{"--role-arn", t2Env("E2E_AWS_ROLE_ARN", "")} },

	// --wif-config takes a PATH (or "-" for stdin). It is the BROKER's config (#4227), written by
	// scripts/e2e/refresh-e2e-issuer-token.mjs only after that script proved the broker path on gcp:
	// the broker pool's provider as audience and the e2e SA to impersonate. It is NOT the file
	// google-github-actions/auth wrote (GOOGLE_APPLICATION_CREDENTIALS), which names the GITHUB pool —
	// a pool whose provider cannot verify an assertion this console presents — so uploading it could
	// never complete. Unset ⇒ an empty flag value ⇒ cliDemoConnectorEmptyFlags refuses before spend.
	//
	// --project is required by the command under --no-input even though /connect derives the
	// project from the WIF config: without it `connector gcp` refuses with "no project given".
	"gcp": func() []string {
		return []string{
			"--project", t2AmbientAccountID("gcp"),
			"--wif-config", t2Env(cliDemoGCPWifConfigEnv, ""),
		}
	},

	// All three are required TOGETHER (apps/cli/cmd/connector_azure.go's azureFlagIDs), and all
	// three are GUIDs the workflow writes into the job env itself — azure/login exports none of
	// them.
	"azure": func() []string {
		return []string{
			"--subscription", t2Env("ARM_SUBSCRIPTION_ID", ""),
			"--tenant-id", t2Env("ARM_TENANT_ID", ""),
			"--client-id", t2Env("ARM_CLIENT_ID", ""),
		}
	},

	// The RAM role, shaped like aws's. Present so the table covers the provider list; the
	// dimension is not driven on alibaba (excluded by maintainer ruling on #4227).
	"alibaba": func() []string { return []string{"--role-arn", t2Env("E2E_ALIBABA_ROLE_ARN", "")} },
}

// cliDemoConnectorArgs builds `connector <cloud>` for the run's provider.
//
// The command PATH varies with the cloud and so do the flags — this is the one beat where that is
// true, and it is true because the product models each cloud's connection as its own command.
func cliDemoConnectorArgs(r *CLIDemoRun) []string {
	argv := []string{"connector", r.Provider}
	if flags, ok := cliDemoConnectorFlags[r.Provider]; ok {
		argv = append(argv, flags()...)
	}
	return append(argv, "--no-input")
}

// cliDemoConnectorEmptyFlags names the flags whose VALUE came out empty in the argv this run would
// submit, or nil when every one is populated.
//
// WHY THIS EXISTS, AND WHY IT IS NOT A LIST OF VARIABLES. Every builder above reaches for
// `t2Env(NAME, "")`, whose default is the empty string — so an unset repo variable does not fail,
// it produces `connector aws --role-arn ""`. That is not a parse error: `connector aws` branches on
// `TrimSpace(roleARN) != ""` and an empty value falls THROUGH to awsLocalFlow, which finds the
// runner's preinstalled `aws` CLI and deploys a real CloudFormation stack — an IAM OIDC provider
// and AlethiaProvisionerRole that aws-cleanup.sh does not sweep. gcp and azure have the same shape
// (an empty --wif-config reaches gcpCloudShellFlow; empty ids reach the local `az` setup). A run
// that meant to do nothing creates cloud identity, and every guard upstream reads green because the
// flags ARE registered and the invocation DOES parse.
//
// It reads the built argv instead of a per-cloud list of variable names on purpose: such a list is
// a second source of truth for the builders above and stops covering the first time one of them
// gains a flag. The argv is what the process would actually receive, so it cannot drift from it.
func cliDemoConnectorEmptyFlags(r *CLIDemoRun) []string {
	argv := cliDemoConnectorArgs(r)
	var empty []string
	for i, a := range argv {
		if a != "" || i == 0 {
			continue
		}
		flag := argv[i-1]
		if !strings.HasPrefix(flag, "--") {
			flag = fmt.Sprintf("argv[%d]", i)
		}
		empty = append(empty, flag)
	}
	return empty
}

// cliDemoConnectorStdin returns the credential material `connector <cloud>` reads from stdin.
//
// Hetzner only, and that is now a statement about the PRODUCT rather than about this harness: it is
// the one cloud whose connector takes a plain API token. Every other cloud's connector takes
// identifiers in flags and mints its own assertion server-side — see cliDemoConnectorIssuerTrust.
func cliDemoConnectorStdin(r *CLIDemoRun) string {
	if r.Provider == "hetzner" {
		return strings.TrimSpace(t2Env("HCLOUD_TOKEN", ""))
	}
	return ""
}

// cliDemoConnectorIssuerTrustEnv is the maintainer's MANUAL opt-in, for a local run: set it once the
// console being driven has an OIDC issuer the clouds actually trust, and the refusal lifts with no
// code change. The nightly never sets it — it lifts through cliDemoBrokerProvenEnv instead, which
// is a measurement rather than a statement.
const cliDemoConnectorIssuerTrustEnv = "ALETHIA_E2E_CLI_DEMO_ISSUER_TRUSTED"

// cliDemoBrokerProvenEnv names the ONE cloud whose broker path the workflow proved before any spend
// (#4227): scripts/e2e/refresh-e2e-issuer-token.mjs minted a broker assertion for this run, checked
// its claims, and the cloud's own token service accepted it. e2e-nightly.yml writes it only after
// that script exits 0, and starts the console with the broker as its assertion source — so on that
// cloud the connector's inline probe authenticates with an assertion the cloud is proven to trust.
//
// It carries the PROVIDER, not a boolean, so a value left over from another leg can never lift this
// one: a mismatch reads as "not proven".
const cliDemoBrokerProvenEnv = "ALETHIA_E2E_CLI_DEMO_BROKER_PROVEN"

// cliDemoGCPWifConfigEnv is the path of the broker WIF config the same script writes on gcp — see
// cliDemoConnectorFlags["gcp"].
const cliDemoGCPWifConfigEnv = "ALETHIA_E2E_CLI_DEMO_GCP_WIF_CONFIG"

// cliDemoBrokerClouds are the clouds whose connector the E2E assertion broker can lift. Alibaba is
// excluded by maintainer ruling (#4227); hetzner needs no issuer at all. A closed list on purpose:
// a sixth cloud does not inherit the lift, it has to be added here with a trust behind it.
var cliDemoBrokerClouds = map[string]bool{"aws": true, "gcp": true, "azure": true}

// cliDemoConnectorLift answers whether the refusal in cliDemoConnectorIssuerTrust is lifted for
// provider, and on whose authority. Pure — it reads the environment through getenv — so every
// branch is unit-tested without a cloud.
//
//	"broker"     — the workflow PROVED the broker path for exactly this cloud (preferred: measured)
//	"maintainer" — ALETHIA_E2E_CLI_DEMO_ISSUER_TRUSTED is set by hand (a local run's statement)
//	""           — not lifted; the table's reason stands
//
// A broker proof for a cloud outside cliDemoBrokerClouds lifts nothing, whatever the variable says.
func cliDemoConnectorLift(provider string, getenv func(string) string) string {
	if cliDemoBrokerClouds[provider] && strings.TrimSpace(getenv(cliDemoBrokerProvenEnv)) == provider {
		return "broker"
	}
	if t2Truthy(getenv(cliDemoConnectorIssuerTrustEnv)) {
		return "maintainer"
	}
	return ""
}

// cliDemoConnectorIssuerTrust records, per cloud, why `connector <cloud>` cannot COMPLETE against
// the console this dimension boots — or "" when it can.
//
// AN EMPTY STRING MEANS "ANSWERED: DRIVABLE". A MISSING KEY MEANS NOBODY ANSWERED, and
// ValidateCLIDemoBeats fails on that, because the two are otherwise the same map lookup.
//
// ── THIS IS THE PART THE FLAG FIX DOES NOT REACH ──
//
// Fixing the argv makes the invocation PARSE. It does not make it SUCCEED, and the reason is not in
// the CLI at all. `POST /api/cli/providers/{p}/connect` runs a live probe inline before it marks the
// identity verified (apps/console/lib/cloud-providers/connections.ts verifyConnectionInline →
// lib/cloud-providers/health/index.ts probeHealth), and for aws, gcp, azure and alibaba that probe
// authenticates with an assertion THE CONSOLE SIGNS ITSELF: mintWorkloadToken, issuer
// NEXT_PUBLIC_APP_URL + "/api/oidc" (apps/console/lib/oidc/issuer.ts). A failed probe is
// disconnected, /connect returns verified:false, and every connector calls fail() — exit 1.
//
// The workflow starts this console with NEXT_PUBLIC_APP_URL=http://localhost:3000 and no
// ALETHIA_OIDC_SIGNING_KEY at all, so the mint refuses before a packet leaves the box; and were the
// key set, `http://localhost:3000/api/oidc` is neither reachable nor trusted by AWS STS, Google STS
// or Entra. Nor could it be trusted by accident: infra/aws-oidc/e2e-nightly.tf trusts
// token.actions.githubusercontent.com and nothing else, and its permissions boundary carries an
// explicit DenyRoleHop.
//
// Hetzner is unaffected because its connector has no issuer in the path — the token is encrypted
// and the probe is a bearer GET against api.hetzner.cloud.
//
// ── WHAT LIFTS IT (#4227) ──
//
// The console does not need its own trusted issuer if it borrows one: with
// ALETHIA_E2E_ASSERTION_BROKER_URL set, apps/console/lib/oidc/assertion-source.ts asks the E2E
// assertion broker (apps/e2e-issuer) for each assertion instead of minting it, and #4226 makes the
// e2e identities on aws, gcp and azure trust that broker. The nightly proves the chain before any
// spend and records it in cliDemoBrokerProvenEnv; cliDemoConnectorLift reads it. The reasons below
// are what stands on a cloud where that proof has NOT happened, which is why they stay.
//
// Recorded here, refused loudly before spend (AssertCLIDemoConnectorIsDrivable) — never silently
// skipped, which would report a cell the run never drove.
var cliDemoConnectorIssuerTrust = map[string]string{
	"hetzner": "",
	"aws": "`connector aws` submits a role ARN and the console then runs AssumeRoleWithWebIdentity " +
		"with a token it signed itself. The e2e role trusts token.actions.githubusercontent.com only " +
		"(infra/aws-oidc/e2e-nightly.tf), so the console's assertion is refused and the beat exits 1. " +
		"Lifted by a proven broker path (#4227), whose E2EBrokerAssertion statement #4226 adds.",
	"gcp": "`connector gcp` submits a WIF credential config and the console then exchanges its own " +
		"minted subject token at Google STS. The e2e GitHub pool's provider trusts GitHub's issuer, not " +
		"this console's, so the exchange is refused and the beat exits 1. Lifted by a proven broker path " +
		"(#4227), which also writes the config the beat uploads: the broker pool's provider as audience " +
		"(the console supplies the subject token itself, so credential_source is never read).",
	"azure": "`connector azure` submits tenant/client/subscription and the console then presents a " +
		"client assertion it signed itself. The managed identity's federated credential names GitHub's " +
		"issuer, so Entra answers AADSTS70021 and the beat exits 1. Lifted by a proven broker path " +
		"(#4227), whose e2e-assertion-broker federated credential #4226 adds.",
	"alibaba": "same keyless shape as aws, and the dimension is not driven on alibaba — excluded from " +
		"the broker proof by maintainer ruling on #4227; the cli-demo scope is hetzner, aws, gcp and azure.",
}

// ValidateCLIDemoBeats holds the two tables to each other. Returns every problem at once, because
// fixing them one CI round-trip at a time is how a table this size stays wrong for a week.
//
// THREE ways it fails, and each is a real mistake rather than a style rule:
//
//	a beat naming no step        — a typo; the beat would run but be credited to nothing
//	a step both driven and not   — two answers to one question; the reader cannot tell which is true
//	a step with neither          — the silent omission this whole file exists to prevent
func ValidateCLIDemoBeats() error {
	steps := map[string]DemoStep{}
	for _, s := range CLIDemoSteps {
		steps[s.ID] = s
	}

	var problems []string
	driven := map[string]int{}
	for _, b := range CLIDemoBeats {
		if _, ok := steps[b.StepID]; !ok {
			problems = append(problems, fmt.Sprintf("beat %q names no step in CLIDemoSteps", b.StepID))
			continue
		}
		if b.Args == nil {
			problems = append(problems, fmt.Sprintf("beat %q has no Args — it would perform nothing", b.StepID))
		}
		// An approval beat's second half (#7454). Without a Rerun the approval is given and nothing
		// queues the job; without a ConfirmName a destroy's approval is refused for want of the typed
		// environment name. And the driver's approval branch does not run OrgAdmin, so a beat that
		// carried both would silently skip the owner step.
		if a := b.Approval; a != nil {
			if a.Rerun == nil || a.ConfirmName == nil {
				problems = append(problems, fmt.Sprintf("beat %q has an Approval with no Rerun or no ConfirmName", b.StepID))
			}
			if b.OrgAdmin != nil {
				problems = append(problems, fmt.Sprintf("beat %q has both an Approval and an OrgAdmin — the approval branch would not run the OrgAdmin", b.StepID))
			}
		}
		// A beat with no phase is silently dropped by every DriveCLIDemoPhase call — defined,
		// counted by the cross-check, and never executed. That is the exact shape this tier exists
		// to make impossible, so it is a hard error rather than a default.
		switch b.Phase {
		case CLIDemoAuthoring, CLIDemoEnqueue, CLIDemoConverged, CLIDemoTeardown:
		default:
			problems = append(problems, fmt.Sprintf(
				"beat %q has phase %q, which no driver call runs — it would be defined and never executed", b.StepID, b.Phase))
		}
		driven[b.StepID]++
	}
	for id, n := range driven {
		if n > 1 {
			problems = append(problems, fmt.Sprintf("step %q has %d beats — the run would perform it twice and the report would name it once", id, n))
		}
	}
	for id := range cliDemoNotDriven {
		if _, ok := steps[id]; !ok {
			problems = append(problems, fmt.Sprintf("cliDemoNotDriven names %q, which is no step in CLIDemoSteps", id))
		}
		if driven[id] > 0 {
			problems = append(problems, fmt.Sprintf("step %q is BOTH driven by a beat and recorded as not-driven — one of the two is a lie", id))
		}
	}
	for _, s := range CLIDemoSteps {
		if s.Reach != CLIDriven {
			// A gap or a ceiling is not something the run could perform even in principle; the
			// reachability half already scores it, and scoring it twice would double-count.
			continue
		}
		if driven[s.ID] == 0 && cliDemoNotDriven[s.ID] == "" {
			problems = append(problems, fmt.Sprintf(
				"step %q is CLIDriven but the provisioning run neither performs it nor says why — "+
					"add a beat, or a sentence to cliDemoNotDriven", s.ID))
		}
	}

	problems = append(problems, cliDemoProviderAxisProblems()...)

	if len(problems) == 0 {
		return nil
	}
	sort.Strings(problems)
	return fmt.Errorf("CLI demo beats do not account for the step table:\n  - %s", strings.Join(problems, "\n  - "))
}

// cliDemoProviderAxisProblems varies the one axis every other check holds fixed: the CLOUD.
//
// WHY IT IS A SEPARATE PASS. Everything above builds each beat's argv exactly once, against a zero
// run — and a zero run has no provider. So a beat whose Args switches on the cloud was validated
// for none of them. That is precisely how #4083 shipped: a `connector` beat hardcoding hetzner's
// `--token-stdin` for all five clouds passed every check in this file, because the flag it emitted
// was never a thing this file looked at. A table pins only what it contains, so the fix is to make
// it contain the axis the implementations differ on.
//
// The provider list is DERIVED from t2ProviderTable (t2ProviderNames), never typed here: a sixth
// cloud joining the harness must answer these questions rather than inherit a fifth cloud's answers.
//
// What it CANNOT ask is whether a flag is registered — that question needs the binary, and it is
// asked before spend by AssertCLIDemoBeatFlagsAreRegistered.
//
// A floor-only cloud (t2FloorOnly) is left out: the nightly gate refuses the cli-demo dimension
// there before anything is built, so it has no question here to answer yet.
func cliDemoProviderAxisProblems() []string {
	var problems []string

	providers := t2FullSurfaceProviderNames()
	if len(providers) == 0 {
		// The empty-set branch has to differ from the nothing-wrong branch, or this whole pass
		// reports green having asked nothing.
		return []string{"t2ProviderTable is EMPTY — the provider axis was not checked at all, and a " +
			"beat that is wrong for every cloud would pass"}
	}

	for _, b := range CLIDemoBeats {
		if b.Args == nil {
			// Already reported by the caller; reporting it again would send two findings at one cause.
			continue
		}
		for _, provider := range providers {
			if argv := b.Args(&CLIDemoRun{Provider: provider}); len(argv) == 0 {
				problems = append(problems, fmt.Sprintf(
					"beat %q builds an EMPTY argv on %s — a switch with no case for that cloud performs "+
						"nothing and exits 0", b.StepID, provider))
			}
		}
	}

	for _, provider := range providers {
		if _, ok := cliDemoConnectorFlags[provider]; !ok {
			problems = append(problems, fmt.Sprintf(
				"cliDemoConnectorFlags has no row for %q — `connector %s` would be invoked with no "+
					"cloud-specific flag at all, which under --no-input dies naming a flag nobody wrote",
				provider, provider))
		}
		why, ok := cliDemoConnectorIssuerTrust[provider]
		if !ok {
			problems = append(problems, fmt.Sprintf(
				"cliDemoConnectorIssuerTrust has no key for %q — nobody has said whether the connector "+
					"beat can COMPLETE on that cloud against this dimension's console. An absent answer "+
					"and \"yes\" must not be the same map lookup", provider))
			continue
		}
		if why != "" && len(strings.Fields(why)) < 8 {
			problems = append(problems, fmt.Sprintf(
				"cliDemoConnectorIssuerTrust[%q] is %q — too short to be a reason anyone could argue with",
				provider, why))
		}
	}

	return problems
}
