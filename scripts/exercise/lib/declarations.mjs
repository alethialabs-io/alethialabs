// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE ONLY HAND-WRITTEN PART OF THE INVENTORY, and every row of it is checked against the tree in
// both directions.
//
// Three things cannot be read off the code mechanically: which GitHub routes make up one user-level
// FLOW, what a state machine's transitions look like when nothing declares them, and which project
// SHAPE an e2e dimension exercises. They are declared here, and the generator holds each table to
// the tree it describes:
//
//   * GITHUB_FLOWS    every path a flow names must exist, and every route handler under the GitHub
//                     route roots must be claimed by some flow. A new GitHub route with no flow is
//                     a refusal naming the route, not a smaller number.
//   * STATE_MACHINES  every `pgEnum` whose name carries status/state in the console schema must have
//                     a row, and every row must name an enum (or a declared file and marker) that is
//                     still there. The STATES are always read from the code, never from here.
//   * DIMENSION_SHAPES every dimension in scripts/e2e/resolve-dimension.sh's DIMENSIONS must have a
//                     row and every row must name a dimension (or a dispatch input) that exists.
//
// None of these fields is a `covered_by` fact. Coverage is always read from a file (inventory.mjs
// says which); a row here only says what a surface IS.

/**
 * @typedef {object} GitHubFlow
 * @property {string} id
 * @property {string} flow        what a person or a webhook does
 * @property {string[]} routes    route handlers (repo-relative files) the flow enters through
 * @property {string[]} entries   other entry points, as text: an MCP tool, a CLI command
 * @property {string[]} code      the modules (files or directories) that implement it
 */

/** Route roots whose every handler must be claimed by a flow below. */
export const GITHUB_ROUTE_ROOTS = ["apps/console/app/api/git", "apps/console/app/api/webhooks/github"];

/** @type {GitHubFlow[]} the 14 GitHub-integration flows of the spec's §3.5 */
export const GITHUB_FLOWS = [
	{
		id: "app-registration",
		flow: "App registration by manifest (self-host)",
		routes: [
			"apps/console/app/api/git/app-registration/start/route.ts",
			"apps/console/app/api/git/app-registration/callback/route.ts",
			"apps/console/app/api/git/app-registration/status/route.ts",
			"apps/console/app/api/git/app-registration/resume/route.ts",
			"apps/console/app/api/git/app-registration/cancel/route.ts",
			"apps/console/app/api/git/app-registration/webhook-check/route.ts",
		],
		entries: [],
		code: ["apps/console/lib/git/app-registration"],
	},
	{
		id: "install-callback",
		flow: "Install and callback (bind an installation to the org)",
		routes: ["apps/console/app/api/git/github/install/route.ts", "apps/console/app/api/git/github/callback/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/github-app"],
	},
	{
		id: "install-request",
		flow: "Install request by a non-admin (pending_owner)",
		routes: ["apps/console/app/api/git/github/install/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/github-app/install-requests.ts"],
	},
	{
		id: "webhook-receive",
		flow: "Webhook receive, verify and dedupe",
		routes: ["apps/console/app/api/webhooks/github/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/webhooks"],
	},
	{
		id: "installation-lifecycle",
		flow: "Installation lifecycle (created, suspended, unsuspended, deleted, repositories added and removed)",
		routes: ["apps/console/app/api/webhooks/github/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/webhooks/installation-events.ts"],
	},
	{
		id: "repo-scan",
		flow: "Repository scan to a design proposal",
		routes: [],
		entries: ["mcp:scan_repo", "cli:iac scan", "cli:chart scan"],
		code: ["apps/console/lib/proposals", "apps/console/lib/git/rescan"],
	},
	{
		id: "push-rescan",
		flow: "Push to rescan of a linked repository",
		routes: ["apps/console/app/api/webhooks/github/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/rescan"],
	},
	{
		id: "pr-plan",
		flow: "Pull request to plan-on-PR and the plan/cost comment",
		routes: ["apps/console/app/api/webhooks/github/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/pr-loop", "apps/console/lib/git/pr-comment"],
	},
	{
		id: "merge-is-approval",
		flow: "Merge-is-approval to deploy (git-managed project)",
		routes: ["apps/console/app/api/webhooks/github/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/sync"],
	},
	{
		id: "change-pr",
		flow: "Canvas edit to a change PR against alethia.yaml",
		routes: [],
		entries: ["mcp:open_change_pull_request", "cli:changes open-pr"],
		code: ["apps/console/lib/git/change-pr", "apps/console/lib/git/change-conflict"],
	},
	{
		id: "manage-in-switch",
		flow: "The manage-in switch between UI and git",
		routes: [],
		entries: ["cli:project update --manage-in"],
		code: ["apps/console/lib/git/sync", "apps/console/lib/git/pr-loop"],
	},
	{
		id: "deployments-record",
		flow: "GitHub Deployments records",
		routes: [],
		entries: ["job ended"],
		code: ["apps/console/lib/git/deployments"],
	},
	{
		id: "addon-bump-pr",
		flow: "addon bump to a PR",
		routes: [],
		entries: ["cli:addon bump"],
		code: ["apps/cli/cmd/addon_bump.go"],
	},
	{
		id: "runner-repo-token",
		flow: "The runner's repository token for checkout",
		routes: ["apps/console/app/api/jobs/[id]/git-token/route.ts"],
		entries: [],
		code: ["apps/console/lib/git/github-app/repo-token.ts"],
	},
];

/**
 * @typedef {object} MachineDecl
 * @property {string} name
 * @property {string} table          how its transitions are declared today, in words, naming files
 * @property {string[]} terminal     states nothing leaves (by the code's reading, not a wish)
 * @property {string} tests          the tests that exercise it today, in words
 * @property {string[]} [model_tests] the machine's model tests: the explicit link that credits it as
 *           model-tested. Each must exist and import a value from one of the machine's table modules
 *           (its `declared` file, or the census's table file and tableModule); a file NAME is never
 *           read as a link (#9495)
 * @property {{file: string, marker: string}} [declared]  for an EXPLICIT table: where, and an
 *           identifier that must be in that file (so a deleted table stops reading as explicit)
 */

/**
 * The 23 schema enums plus the package and client machines that declare a table (§3.6). Keyed on
 * the enum name; the four non-enum machines on `ts:<id>` / the package enum on `pkg:<enum>`.
 * @type {Record<string, MachineDecl & {source?: string}>}
 */
export const STATE_MACHINES = {
	project_status: {
		name: "environment (project_environments.status)",
		table: "explicit: ENV_TRANSITIONS (15 contexts), guarded CAS",
		declared: { file: "apps/console/lib/db/env-status.ts", marker: "ENV_TRANSITIONS" },
		terminal: ["RELEASED"],
		tests: "tests/exercise/state/environment-model.test.ts, tests/actions/env-status.test.ts, tests/integration/reconcile-b2c.test.ts, lib/deletion/release.test.ts",
		model_tests: ["apps/console/tests/exercise/state/environment-model.test.ts"],
	},
	provision_job_status: {
		name: "job (jobs.status)",
		// PX-L5a (#9470): declared. The SQL functions claim_next_job, update_job_status and
		// recover_stale_jobs are the CAS the table drives (terminal is sticky).
		table: "explicit: JOB_EVENTS, driven by claim_next_job, update_job_status and recover_stale_jobs in apps/console/lib/db/programmables.sql",
		declared: { file: "apps/console/lib/state-machines/job.ts", marker: "JOB_EVENTS" },
		terminal: ["SUCCESS", "FAILED", "CANCELLED"],
		tests: "tests/exercise/state/job-model.test.ts, tests/integration/job-state-serialization.test.ts, recover-stale-jobs.test.ts, claim-*.test.ts",
		model_tests: ["apps/console/tests/exercise/state/job-model.test.ts"],
	},
	component_status: {
		name: "component (project components)",
		// PX-L5b (#9388): declared. No terminal state — a redeploy brings a DESTROYED component back.
		table: "explicit: COMPONENT_EVENTS (6 events); gated by the environment's CAS, held by I8",
		declared: { file: "apps/console/lib/state-machines/component.ts", marker: "COMPONENT_EVENTS" },
		terminal: [],
		tests: "tests/exercise/state/component-model.test.ts, tests/integration/exercise-state-component.test.ts",
		model_tests: ["apps/console/tests/exercise/state/component-model.test.ts"],
	},
	promotion_status: {
		name: "promotion",
		// PX-L5c (#9389): declared. BLOCKED is terminal too: nothing moves a blocked promotion on, and the
		// one-active-per-target index does not count it. APPROVED is unwritten (PROMOTION_UNWRITTEN).
		table: "explicit: PROMOTION_EVENTS (8 events), written only through transitionPromotion (a CAS on the from-set)",
		declared: { file: "apps/console/lib/state-machines/promotion.ts", marker: "PROMOTION_EVENTS" },
		terminal: ["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"],
		tests: "tests/exercise/state/promotion-model.test.ts, tests/integration/exercise-state-promotion.test.ts, tests/integration/promotion-approval-race.test.ts",
		model_tests: ["apps/console/tests/exercise/state/promotion-model.test.ts"],
	},
	apply_approval_status: {
		name: "apply approval (agent/CLI deploy, destroy, release, delete)",
		// PX-L5d (#9491): declared.
		table: "explicit: APPLY_APPROVAL_EVENTS; written by apps/console/lib/approvals/*, apps/console/lib/deletion/*-request.ts",
		declared: { file: "apps/console/lib/state-machines/apply-approval.ts", marker: "APPLY_APPROVAL_EVENTS" },
		terminal: ["rejected", "expired", "superseded", "consumed"],
		tests: "tests/exercise/state/apply-approval-model.test.ts, tests/integration/approval-idempotency.test.ts",
		model_tests: ["apps/console/tests/exercise/state/apply-approval-model.test.ts"],
	},
	approval_status: {
		name: "approval (approval_status)",
		table: "implicit: the UPDATE statements that write approval_status",
		terminal: [],
		tests: "unit",
	},
	access_change_status: {
		name: "access change request",
		table: "implicit: apps/console/lib/approvals/access-change/",
		terminal: ["rejected", "expired", "applied", "failed"],
		tests: "tests/integration/access-change-requests*.test.ts",
	},
	runner_status: {
		name: "runner",
		table: "implicit: heartbeat and offline SQL in apps/console/lib/db/programmables.sql, lib/fleet/queue.ts",
		terminal: [],
		tests: "tests/integration/runner-lifecycle-token-handoff.test.ts",
	},
	cloud_identity_status: {
		name: "cloud identity (connector)",
		table: "implicit: apps/console/lib/cloud-providers/connections.ts, health/*.ts",
		terminal: [],
		tests: "unit",
	},
	connector_status: {
		name: "connector catalog status",
		table: "implicit: catalog data (active, coming_soon)",
		terminal: [],
		tests: "unit",
	},
	connector_health_status: {
		name: "connector health check",
		table: "implicit: the health check writer",
		terminal: [],
		tests: "unit",
	},
	design_proposal_status: {
		name: "design proposal (scan)",
		table: "implicit: apps/console/lib/proposals/server.ts",
		terminal: ["closed"],
		tests: "unit",
	},
	git_installation_status: {
		name: "GitHub installation",
		table: "derived: deriveGitHubAppState",
		terminal: ["removed"],
		tests: "unit",
	},
	git_pr_plan_status: {
		name: "PR plan",
		table: "implicit: apps/console/lib/git/pr-loop/",
		terminal: ["succeeded", "failed", "skipped", "superseded"],
		tests: "tests/integration/converge-pr-loop*.test.ts",
	},
	git_pull_request_state: {
		name: "git pull request",
		table: "mirrors GitHub",
		terminal: ["closed", "merged"],
		tests: "unit",
	},
	kubeconfig_mint_status: {
		name: "kubeconfig mint",
		table: "implicit",
		terminal: ["failed", "expired"],
		tests: "unit",
	},
	billing_status: {
		name: "billing subscription",
		table: "provider webhooks (Stripe, Paddle)",
		terminal: [],
		tests: "tests/integration/billing-sync*.test.ts",
	},
	invoice_status: {
		name: "invoice",
		table: "implicit: provider-driven",
		terminal: [],
		tests: "unit",
	},
	commerce_order_state: {
		name: "commerce order",
		table: "implicit",
		terminal: ["cancelled", "withdrawn", "refunded"],
		tests: "tests/integration/purchase-lock*.test.ts",
	},
	privacy_case_state: {
		name: "privacy case",
		table: "implicit",
		terminal: ["fulfilled", "refused", "withdrawn"],
		tests: "unit",
	},
	alert_status: {
		name: "alert",
		table: "implicit",
		terminal: ["resolved"],
		tests: "tests/integration/alerts-lifecycle.test.ts",
	},
	alert_delivery_status: {
		name: "alert delivery",
		table: "implicit",
		terminal: ["sent", "dead"],
		tests: "unit",
	},
	signing_key_status: {
		name: "signing key",
		table: "implicit",
		terminal: ["invalid"],
		tests: "unit",
	},
	stripe_webhook_event_status: {
		name: "stripe webhook event",
		table: "implicit",
		terminal: ["done"],
		tests: "unit",
	},
	"pkg:support_case_status": {
		name: "support case",
		source: "packages/support/src/enums.ts",
		table: "explicit: TRANSITIONS",
		declared: { file: "packages/support/src/status.ts", marker: "TRANSITIONS" },
		terminal: ["closed"],
		tests: "tests/exercise/state/invariants-support.test.ts, packages/support tests",
		model_tests: ["apps/console/tests/exercise/state/invariants-support.test.ts"],
	},
	"ts:agent_turn_claims": {
		name: "agent turn claims (client and server)",
		table: "explicit pure functions",
		declared: { file: "apps/console/lib/agent/turn-claims.ts", marker: "decideAcceptance" },
		terminal: [],
		tests: "tests/integration/agent-turn-claims.test.ts",
	},
	"ts:elench_drafts": {
		name: "elench drafts (client store)",
		table: "explicit reducer",
		declared: { file: "apps/console/lib/stores/elench-drafts/reducer.ts", marker: "reduceEntry" },
		terminal: [],
		tests: "seeded property tests",
		model_tests: ["apps/console/tests/lib/stores/elench-drafts-sending.test.ts"],
	},
	"ts:realtime_connection": {
		name: "realtime connection (client)",
		table: "explicit",
		declared: { file: "apps/console/lib/realtime/client/connection-state.ts", marker: "createConnectionStore" },
		terminal: [],
		tests: "unit",
	},
};

/**
 * Which project shape each real-cloud e2e dimension exercises: starting points, placements and
 * management modes it builds, and the clouds it runs on (null = every offered cloud, minus
 * `exclude`: the CLI-demo grid leaves Alibaba out). Read the dimension
 * definitions in scripts/e2e/resolve-dimension.sh and .github/workflows/e2e-nightly.yml before
 * changing a row. `fabric_demo` is a dispatch input of the nightly, not a dimension.
 * @type {Record<string, {sources: string[], placements: string[], management: string[], clouds: string[]|null, exclude?: string[], kind: "dimension"|"dispatch-input"}>}
 */
export const DIMENSION_SHAPES = {
	floor: { sources: ["standard", "blank"], placements: ["dedicated"], management: ["ui"], clouds: null, kind: "dimension" },
	maxconfig: { sources: ["standard", "blank"], placements: ["dedicated"], management: ["ui"], clouds: null, kind: "dimension" },
	addons: { sources: ["standard", "blank"], placements: ["dedicated"], management: ["ui"], clouds: null, kind: "dimension" },
	day2: { sources: ["standard", "blank"], placements: ["dedicated"], management: ["ui"], clouds: null, kind: "dimension" },
	full: { sources: ["standard", "blank"], placements: ["dedicated"], management: ["ui"], clouds: null, kind: "dimension" },
	"cli-demo": {
		sources: ["blank"],
		placements: ["dedicated"],
		management: ["ui"],
		clouds: null,
		exclude: ["alibaba"],
		kind: "dimension",
	},
	gitops: {
		sources: ["byo-helm"],
		placements: ["namespace", "vcluster", "dedicated"],
		management: ["ui"],
		clouds: null,
		kind: "dimension",
	},
	"byo-iac": {
		sources: ["byo-iac"],
		placements: ["namespace", "vcluster", "dedicated"],
		management: ["ui"],
		clouds: null,
		kind: "dimension",
	},
	templates: {
		sources: ["standard"],
		placements: ["namespace", "vcluster", "dedicated"],
		management: ["ui"],
		clouds: ["hetzner"],
		kind: "dimension",
	},
	// R-GOLDEN (#10729): the golden app imported from its repository (scan -> design), one dedicated
	// cluster, on the beta clouds the resolver's dimension_providers names for `golden`.
	golden: {
		sources: ["import"],
		placements: ["dedicated"],
		management: ["ui"],
		clouds: ["aws", "azure", "hetzner"],
		kind: "dimension",
	},
	fabric_demo: {
		sources: ["standard"],
		placements: ["namespace", "vcluster"],
		management: ["ui"],
		clouds: null,
		kind: "dispatch-input",
	},
};

/** The shape rules of §3.2.1, as each cell names them. */
export const SHAPE_RULES = {
	R1: "namespace and vcluster environments are placed onto a dedicated environment's Fabric in the same project; only dedicated provisions a cluster",
	R2: "blank, byo-helm and byo-iac ask no cloud or region at creation; the cloud is bound after creation",
	R3: "import needs at least one repository and no cloud account; without an account the proposal is unpriced",
	R4: "git management needs a linked repository; a ui->git switch flips only when its first PR merges and the first sync plans no change",
};

/**
 * CENSUS FLOORS. A scan below its floor is a refusal, not a smaller number: a tree read short is
 * the failure every other census in this repository grew floors for. Each sits under the live
 * count so an ordinary edit need not touch it; a DROP is what review stops.
 */
export const FLOORS = {
	console_pages: 50,
	console_private: 40,
	api_route_handlers: 200,
	cli_reachable_commands: 200,
	cli_runnable: 150,
	cli_flag_declarations: 150,
	mcp_remote_tools: 40,
	github_flows: 14,
	state_machines: 20,
	catalog_cells: 200,
};
