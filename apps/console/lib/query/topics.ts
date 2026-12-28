// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import type { QueryKey } from "@tanstack/react-query";
import type { Topic } from "@/lib/realtime/topics";
import { orpc } from "@/lib/rpc/client";

/**
 * What each real-time topic invalidates (ADR 0005 D3). An event names a topic (and maybe an id);
 * the bus calls `invalidateQueries` for the keys listed here, and only OBSERVED queries refetch —
 * through the read router, i.e. through RLS and the PDP again, so authorization stays in one place.
 *
 * The bus (#6115) reads this map; each page lane adds its topic's keys as it moves its reads onto
 * procedures. A topic with no keys yet invalidates nothing. It is exhaustive over the wire's topic
 * list (`lib/realtime/topics.ts`), so a topic the server can send always has an entry here.
 *
 * `jobs` names its procedures one by one rather than the `orpc.jobs.key()` prefix, because ONE jobs
 * read is not refreshed by a hint: the log head (`jobs.logsHead`, up to two thousand lines). A job's
 * new log lines arrive on its own log stream (`/api/stream/jobs/[id]`), so re-reading the head on
 * every jobs hint is pure cost. `tests/lib/query/topics.test.ts` enumerates the router's jobs
 * procedures and fails on any that is neither listed here nor in {@link JOBS_NOT_ON_TOPIC}, so a new
 * jobs read cannot silently miss its hint.
 *
 * `jobs` also carries the legacy `["jobs"]` prefix, which covers `qk.jobs` / `qk.jobsPage` / `qk.job`
 * (lib/query/keys.ts) for every org — the shell's job feed among them (#6114), which keeps that key
 * because other pages share its cache entry. The per-org QueryClient is what keeps the prefix
 * from reaching another org's cache.
 *
 * USAGE AND BILLING (#6127). A job that starts or finishes moves the usage pages' runner minutes and
 * concurrency, so `jobs` also invalidates those reads — but NOT the over-time charts: a 12-month
 * series refetched on every job hint (~1/s on a busy org, per visible tab) costs more than a chart
 * that lags by its `staleTime`. `usage` (AI spend, announced at most once per 30 s per org)
 * invalidates the DATABASE-backed AI and over-time reads only; `billing` (the billing
 * record and the invoice mirror — rare, Stripe-driven) invalidates every billing read and the usage
 * reads a plan change moves. Neither invalidates `billing.liveAiPrices`: a price list does not move
 * when an org's usage or billing record does. `projects` and `clusters` list the resource counts
 * now, so those reads go live the day their lanes add the triggers.
 */
/**
 * The query-key prefix of the board's held-destroy read (`components/design-project/canvas/cards/
 * destroy-hold.tsx`). The tenants a held destroy waits on are OTHER environments, so a change to any
 * environment or job in the org re-asks it: the `environments` and `jobs` topics below map onto it.
 * Declared here, not with the card, so this map imports no component (#6119).
 */
export const DESTROY_HOLD_KEY = ["canvas-destroy-hold"] as const;

/**
 * The query-key prefix of the in-conversation approval card's read (`components/agent/approval/
 * in-app-approval-card.tsx`, AGT-L5). An approval recorded, decided, used or replaced fires the
 * `environments` topic (the apply_approvals triggers, lib/db/programmables.sql), filtered on the
 * approval's project, so a teammate's decision reaches the requester's card. Declared here, not with
 * the card, so this map imports no component (#6119).
 */
export const IN_APP_APPROVAL_KEY = ["in-app-approval"] as const;

/**
 * The query-key prefix of the agent grid's live widgets (`components/agent/widgets/live-refresh.ts`,
 * #6207). A widget's key is `[...AGENT_WIDGET_KEY, topic, owner, widgetId]`, where `topic` is its
 * source tool's registry topic, so a hint on that topic reaches exactly the widgets fed by it. The
 * widget query has no fetcher of its own: re-running a source tool is a write (it persists the new
 * snapshot), so the grid watches these keys for invalidation and runs the refresh itself. Declared
 * here, not with the grid, so this map imports no component (#6119).
 */
export const AGENT_WIDGET_KEY = ["agent-widget"] as const;

/**
 * The query-key prefix of the create-a-team sheet's settling-plan wait (`components/org/
 * pending-paid-setup.ts`, `followSettlingPlanState`, #7004). The wait has no fetcher: the sheet
 * re-reads the setup through a server action each time a `billing` hint invalidates this entry. The
 * hint reaches the sheet's stream, open on another org, through the payer's `own:` key
 * (lib/realtime/setup-hint.ts). Declared here, not with the sheet, so this map imports no component.
 */
export const NEW_ORG_PLAN_WAIT_KEY = ["new-org-plan-wait"] as const;

/**
 * The wake entry of the Elench conversation's "Being answered in another tab or device" wait
 * (`components/agent/elench/elench-conversation.tsx`, ADR 0001 D20, #7005). A fetcher-less entry
 * (`lib/query/invalidation-watch.ts`): re-reading the thread on its invalidation is the wait, so the
 * `turns` topic maps onto it. Declared here, not with the conversation, so this map imports no
 * component (#6119).
 */
export const ELENCH_TURN_WAKE_KEY = ["elench-turn-wake"] as const;

/**
 * The wake entry of the Elench drafts store (`lib/stores/elench-drafts/store.ts`, ADR 0001 §6.4,
 * #7006). The store is not a query (its `listDrafts` answer feeds a reducer), so the drafts root
 * watches this fetcher-less entry and asks the store to re-list on its invalidation; the `drafts`
 * topic maps onto it.
 */
export const ELENCH_DRAFTS_WAKE_KEY = ["elench-drafts-wake"] as const;

/**
 * The wake entry of the repository picker (`components/repository-selector.tsx` and the board's shared
 * `components/design-project/repository-context.tsx`, #8688). The picker's lists are server-action
 * reads held in component state, not queries, so it watches this fetcher-less entry and re-reads the
 * linked providers and GitHub's repositories on its invalidation: the `connectors` topic maps onto
 * it, so installing, suspending or removing the GitHub App, or changing which repositories it can
 * see, reaches an open picker. Declared here, not with the picker, so this map imports no component.
 */
export const GIT_REPOSITORIES_WAKE_KEY = ["git-repositories-wake"] as const;

/** The key prefix of the agent widgets whose source data a `topic` hint announces. */
export function agentWidgetKey(topic: Topic): QueryKey {
	return [...AGENT_WIDGET_KEY, topic];
}

/** The jobs procedures a `jobs` hint deliberately does NOT refresh, each with its live source. */
export const JOBS_NOT_ON_TOPIC = {
	logsHead: "new log lines arrive on the job's own log stream (/api/stream/jobs/[id])",
} as const;

export const TOPIC_KEYS = {
	// The jobs procedures one by one (not `orpc.jobs.key()`: the log head is left out, see above);
	// the legacy `["jobs"]` prefix, which reaches `qk.jobs(org)` (runners, the plan flow); the shell's
	// capped job feed (bell, toasts, breadcrumbs, palette) and full list; the setup guide's
	// "provisioned" step, which changes with every job (#6114); the overview's usage read, which
	// counts runner minutes and jobs in flight (#6118), and the usage pages' runner minutes and
	// concurrency (#6127). The board's environment status carries the
	// in-flight job, the last PLAN's cost and the drift a job wrote; its Activity card is the
	// environment's job history; a held destroy waits on jobs (#6119). The Environments page's read:
	// a promotion advances when its PLAN or DEPLOY job ends, and a reconcile badge (drift, deploy
	// pending) moves with a drift scan or a deploy — all of them jobs (#6120).
	jobs: (): QueryKey[] => [
		orpc.jobs.page.key(),
		orpc.jobs.detail.key(),
		orpc.jobs.status.key(),
		orpc.jobs.planResult.key(),
		orpc.jobs.changes.key(),
		orpc.jobs.logFind.key(),
		orpc.jobs.logWindow.key(),
		orpc.jobs.approvalReview.key(),
		orpc.jobs.related.key(),
		orpc.jobs.project.key(),
		["jobs"],
		orpc.workspace.recentJobs.key(),
		orpc.workspace.jobs.key(),
		orpc.workspace.setupGuide.key(),
		orpc.overview.usage.key(),
		orpc.canvas.environmentStatus.key(),
		orpc.canvas.environmentJobs.key(),
		// The board's review view (#6833): whether the latest plan is the one to deploy moves when a
		// plan starts or ends and when a build, deploy or destroy is queued after it.
		orpc.canvas.reviewPlan.key(),
		// The board's git state (#6937): a change pull request's render and a merge's sync are DESIGN_FILE
		// jobs. A render's outcome is recorded in its `execution_metadata`, which this trigger fires on.
		// The `projects` trigger does not fire on `last_synced_sha` or `management_mode`, so the sync is
		// heard here (its job ending) and on `environments` (the components it writes).
		orpc.canvas.gitBoard.key(),
		// Settings › General "Where the design lives" (#6937): a switch's pull request render, its
		// first sync (which flips the mode) and a running job that blocks a switch are all jobs.
		orpc.settings.designSource.key(),
		[...DESTROY_HOLD_KEY],
		orpc.usage.org.key(),
		orpc.usage.project.key(),
		// The agent grid's jobs, runner-usage and drift-posture widgets (#6207).
		agentWidgetKey("jobs"),
		// A runner card shows the job in flight on it, and a managed pool's busy count is its runners'
		// CLAIMED/PROCESSING jobs (#6123).
		orpc.runners.list.key(),
		orpc.runners.page.key(),
		orpc.runners.fleet.key(),
		orpc.environments.overview.key(),
		// The create flow's scan (#6131): whether an ANALYZE_REPO job has written its digest. NOT
		// `projects.scanProposal`, which runs a model inference on every read (see its JSDoc).
		orpc.projects.scanStatus.key(),
		// The proposal open on a project (GIT-A2): one created while its scans ran says "scanning" until
		// a read after the last scan ends finishes it, so a scan ending must re-ask it. Once ready it is a
		// single row read. NOT `proposals.fromScans`, whose first ready read runs the inference.
		orpc.proposals.forProject.key(),
		// Evidence (#6126): a PLAN/DEPLOY's verdict and signed receipt, and a recorded waiver, are
		// jobs columns (execution_metadata, verify_override).
		orpc.evidence.key(),
		// The overview's project grid (#6817): a deploy that ends moves a card's "Deployed" time,
		// which is not a column the `environments` trigger fires on.
		orpc.overview.projects.key(),
		// A project's Clusters page before its first cluster: its preview and deploy are jobs.
		orpc.clusters.firstRun.key(),
	],
	// The env switcher's list (#6114), which is also the CANONICAL environments entry the
	// Environments page's panels derive from (#7877) — a `project_environments` change fires this
	// topic, so an environment added, renamed or removed reaches it here. It is deliberately NOT on
	// `jobs`: what a job moves on that page (a promotion, a reconcile badge) is the overview's, and
	// the switcher is mounted on every environment view, where a refetch per job hint is pure cost.
	// An environment's status and its components' lifecycles (the
	// board's node states), its described chart workloads and its BYO IaC source (#6119). The
	// clusters grid (#6122) shows each cluster's environment lifecycle and its data services too.
	// Every read of the Environments page — the page itself, a protection-rules drawer, a promote
	// preview — which a promotion, an approval slot or a protection rule changing also hints (#6120).
	// Evidence lists every environment, with its drift and security posture — `environment_drift`
	// and `environment_security` notify on this topic too (#6126).
	environments: (): QueryKey[] => [
		orpc.environments.key(),
		orpc.workspace.environments.key(),
		orpc.canvas.environmentStatus.key(),
		// The review view's plan read (#6833): an environment whose design or status moved may no
		// longer have a current plan.
		orpc.canvas.reviewPlan.key(),
		orpc.canvas.chartWorkloads.key(),
		orpc.canvas.iacSource.key(),
		// The board's git state (#6937): a merge's sync writes the components (see `jobs`).
		orpc.canvas.gitBoard.key(),
		[...DESTROY_HOLD_KEY],
		orpc.clusters.key(),
		orpc.evidence.key(),
		// The overview's project grid (#6817): a card's status is its default environment's, and its
		// environment count moves when one is added or deleted.
		orpc.overview.projects.key(),
		// The in-conversation approval card: an agent's apply approval was decided, used or replaced.
		[...IN_APP_APPROVAL_KEY],
		// The approvals list and its decision sheet (AGT-L2): the same apply_approvals triggers. The
		// Jobs page's Approval tab reads the same sheet.
		orpc.approvals.key(),
		orpc.jobs.approvalReview.key(),
	],
	// A project's name/slug/region changed, or one was created or deleted (#6128): the shell's list
	// (switcher, breadcrumbs, palette), the setup guide, usage, and the project's Settings → General.
	// Evidence groups its rows under each project's name (#6126).
	projects: (): QueryKey[] => [
		orpc.workspace.projects.key(),
		orpc.workspace.setupGuide.key(),
		orpc.usage.resources.key(),
		agentWidgetKey("projects"),
		orpc.settings.project.key(),
		// The create screen's inline name check and the duplicate dialog's suggested names both
		// answer against the org's project names (#6131).
		orpc.projects.nameAvailability.key(),
		orpc.projects.duplicateTargets.key(),
		orpc.evidence.key(),
		// The overview's project grid (#6817): a project created, duplicated, renamed or deleted.
		orpc.overview.projects.key(),
	],
	// The Usage counts (#6127) and the clusters grid (#6122) both read the clusters under management;
	// the agent grid's clusters widget re-runs its source on the same hint (#6207).
	clusters: (): QueryKey[] => [
		orpc.usage.resources.key(),
		orpc.usage.projectResources.key(),
		orpc.clusters.key(),
		agentWidgetKey("clusters"),
	],
	// A runner's row (status, version, default, …) shows on the grid, in the universe the Versions panel
	// and the pickers read, and — for a managed runner — in its pool's counts (#6123).
	runners: (): QueryKey[] => [
		orpc.runners.list.key(),
		orpc.runners.page.key(),
		orpc.runners.fleet.key(),
		orpc.runners.fleetEconomics.key(),
		// The agent grid's runners widget (#6207).
		agentWidgetKey("runners"),
	],
	// A pool's configuration, and the economics computed over it (#6123). The jobs topic refreshes the
	// pools' busy counts but NOT the economics, whose month-to-date aggregates are not worth re-running
	// on every job transition.
	fleet: (): QueryKey[] => [orpc.runners.fleet.key(), orpc.runners.fleetEconomics.key()],
	// Catalog add-ons and BYO charts are both `project_addons` rows; an installed add-on is a node on
	// the board, so its health also shows through the environment status (#6119).
	addons: (): QueryKey[] => [
		orpc.canvas.addons.key(),
		orpc.canvas.byoCharts.key(),
		orpc.canvas.environmentStatus.key(),
		// The overview's project grid counts each project's add-ons (#6817).
		orpc.overview.projects.key(),
	],
	// The Alerts hub's reads — settings, policies, channels, the delivery ledger — and the overview's
	// Alerts card (#6118, #6125). Hints come from the alert tables' triggers (programmables.sql) and
	// reach only members who may `view_alerts` (lib/realtime/routing.ts).
	alerts: (): QueryKey[] => [orpc.alerts.key(), orpc.overview.alerts.key()],
	// The shell's bell + toaster feed, and every support page read — "My cases" in each bucket and the
	// open case's thread (#6130). Hints come from the `support_cases` trigger (programmables.sql).
	support: (): QueryKey[] => [orpc.workspace.supportCases.key(), orpc.support.key()],
	usage: (): QueryKey[] => [
		orpc.overview.usage.key(),
		orpc.usage.ai.key(),
		orpc.usage.overTime.key(),
		orpc.usage.projectAi.key(),
		orpc.usage.projectOverTime.key(),
		agentWidgetKey("usage"),
	],
	billing: (): QueryKey[] => [
		orpc.billing.summary.key(),
		orpc.billing.paymentMethods.key(),
		orpc.billing.invoices.key(),
		orpc.billing.transactions.key(),
		orpc.billing.planHistory.key(),
		orpc.usage.org.key(),
		orpc.usage.ai.key(),
		// The overview's usage card shows the plan and the AI budgets a billing change moves.
		orpc.overview.usage.key(),
		agentWidgetKey("billing"),
		// The create-a-team sheet waiting for a new team's first invoice to settle (#7004).
		[...NEW_ORG_PLAN_WAIT_KEY],
	],
	// The org row changed (#6128): its name, slug and logo in the switcher and breadcrumb (the
	// workspace context) and Settings → General.
	organization: (): QueryKey[] => [orpc.workspace.context.key(), orpc.settings.org.key()],
	// People & access (#6129). A member, invitation, team or team membership changed: every
	// `members.*` read shows some of it — the members page and the shared member list (the
	// activity log's and the jobs list's names), the invite dialog's taken emails, the teams page,
	// and the grant builder's principals. Hints come from the member/invitation/team/team_member
	// triggers (programmables.sql).
	// The overview's usage card and the billing summary both show the org's seat count.
	// The setup guide's "Invite your team" step reads the member count and the pending invitations.
	members: (): QueryKey[] => [
		orpc.members.key(),
		orpc.overview.usage.key(),
		orpc.billing.summary.key(),
		orpc.workspace.setupGuide.key(),
	],
	// A grant, a custom role or its permissions changed: the roles rail and catalog (grant counts),
	// the access page and the grant builder's roles. An SSO provider was registered, edited, verified
	// or removed (`sso_provider`'s trigger): the SSO page's list, and its bootstrap — whose manage
	// decision a grant change can move (#6129), and the Enforcement section's read, whose verified
	// providers and domains a provider change moves (#8650), and the Group mapping section's reads,
	// whose claim groups, mappings, source and values seen the identity tables' triggers hint
	// (`notify_identity_change`, #8651). Delivered only to `member:view` holders
	// (lib/realtime/routing.ts), the people those reads answer. A SCIM connection, credential or event
	// changed (the scim_* triggers, #8652): the SSO page's SCIM section, its sheet and its events.
	access: (): QueryKey[] => [
		orpc.members.key(),
		orpc.sso.key(),
		orpc.ssoEnforcement.key(),
		orpc.ssoGroupMapping.key(),
		orpc.scim.key(),
	],
	// A cloud account or an api_key credential changed — a sweep moved its health, another member
	// connected or removed one (#6124). The board, and the setup guide's "connect a cloud" step.
	// The overview's project grid (#6817): which clouds have a connected account decides a logo's
	// colour and whether an empty organization is told to connect one first.
	// The org's GitHub App installation, its repositories and a pending install request changed
	// (#8688, the git_installations / git_installation_repos / git_install_requests triggers): the
	// GitHub connector's card and sheet (`connectors.*`), whether the create flow offers GitHub
	// (`projects.linkedGitProviders`), the repositories "Where the design lives" can target
	// (`settings.designSource`), and the repository picker's wake entry.
	connectors: (): QueryKey[] => [
		orpc.connectors.key(),
		orpc.workspace.setupGuide.key(),
		orpc.overview.projects.key(),
		orpc.projects.linkedGitProviders.key(),
		orpc.settings.designSource.key(),
		[...GIT_REPOSITORIES_WAKE_KEY],
	],
	// A dimension, a value or an assignment changed (#6129): the settings page's taxonomy, its usage
	// counts and breakdowns, and every picker's and list's chips — all `classification.*` reads.
	classification: (): QueryKey[] => [orpc.classification.key()],
	// An entry was recorded in the org's Activity log (#6129): the feed's pages. Delivered only to
	// `view_activity` holders (lib/realtime/routing.ts). The permission read is NOT refreshed by it —
	// a recorded entry never changes who may read the log. The audit-stream destinations are (#8655):
	// every destination write and every delivery-state change the worker makes records an
	// `audit_stream.*` entry, so this hint is what moves a row from Active to Failing on screen.
	activity: (): QueryKey[] => [orpc.activity.page.key(), orpc.auditStream.destinations.key()],
	// A chat turn's claim started or ended (#7005): the conversation's "Being answered" wait re-reads
	// its thread. Delivered only to the claim's owner (`own:`, lib/realtime/routing.ts).
	turns: (): QueryKey[] => [[...ELENCH_TURN_WAKE_KEY]],
	// An Elench draft row changed (#7006): the drafts store re-lists its scope. Delivered only to the
	// draft's owner in the draft's org (`ou:`, lib/realtime/routing.ts).
	drafts: (): QueryKey[] => [[...ELENCH_DRAFTS_WAKE_KEY]],
} satisfies Record<Topic, () => QueryKey[]>;
