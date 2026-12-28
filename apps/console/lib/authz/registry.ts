// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Registry-as-code (dataroom/spec/mvp/07-auth-rbac-sso.md Part E): the single source of the
// resource × action matrix + the built-in role templates. Adding a capability is a
// one-line edit here; the exhaustive unions make a new action a compile error until
// it's handled, and the DB `permission`/`role` tables are seeded FROM this file
// (4.2) so code and data never drift.

import { arrayIncludes } from "@/lib/type-guards";
import { isEnumMember } from "@/lib/coerce";

/** Resource types the PDP reasons about. */
export const RESOURCES = [
	"org",
	"project",
	"runner",
	"cloud_identity",
	"job",
	"connector",
	"member",
	"activity",
	"billing",
	"alert",
	// Managed warm-pool config (dataroom/spec/mvp/26-fleet-controller.md). Provisions real cloud
	// VMs (cost), so it is an owner/admin-only operator capability — excluded from operators.
	"fleet",
	// Support cases (help-desk). Any org member may open/track/reply to their own cases;
	// `manage` is the staff-triage capability (owner/admin only — staff answer out-of-band).
	"support_case",
	// A provisioned Kubernetes cluster (a `project_cluster` row) as a thing a person can be handed a
	// credential for (#5250, seams #5280). Its only actions are the two `access_*` tiers below; who
	// may SEE a cluster is still `project:view`. Resolved org-wide (lib/authz/fga-mapping.ts
	// ORG_LEVEL): clusters are never individually shared, and the mint route resolves the cluster
	// row with `project_cluster.org_id = actor.orgId` before it asks.
	"cluster",
	// The instance license (EDN-E4, #6939): the Enterprise license a self-managed instance runs under.
	// ONE per instance, shared by every organization on it, so its one action is decided at INSTANCE
	// scope (lib/license/manage.ts): held through a role only on a single-organization instance, and
	// by the instance admins (`ALETHIA_INSTANCE_ADMINS`) everywhere. Resolved org-wide in FGA
	// (lib/authz/fga-mapping.ts ORG_LEVEL): a license has no object of its own.
	"license",
] as const;
export type Resource = (typeof RESOURCES)[number];

/** Actions a principal can take on a resource. */
export const ACTIONS = [
	"view",
	"create",
	"edit",
	"plan",
	"deploy",
	"destroy",
	"manage_identities",
	"manage_members",
	"manage_connectors",
	"view_activity",
	"export_activity",
	"manage_billing",
	// Alerting config (dataroom/spec/mvp/25-alerting-notifications.md): read the alert
	// channels/rules/deliveries vs mutate them.
	"view_alerts",
	"manage_alerts",
	// Acting on a raised alert — acknowledge, snooze, resolve and their Undo — as opposed to
	// configuring rules and destinations (alerts SPEC D4). Its own action because the people who
	// answer a page are not the people who decide who gets paged: an operator holds it, a viewer
	// does not. Costs no migration, for the reason `audit` gives below.
	"respond_alerts",
	// Queue an AUDIT job against a project: judge a plan JSON or a set of manifests and write a
	// signed verify_result into the project's feed.
	//
	// ITS OWN ACTION, not a reuse of `plan` (#2697). Two things make it distinct. It is reachable by
	// the MODEL — `audit_infrastructure` in lib/ai/tools/scanner.ts takes `projectId` as a free
	// optional string — so it is the verb an agent can be talked into exercising, and a verb that an
	// agent holds should be nameable and revocable on its own. And it SPENDS: an audit is a metered
	// job whose result is readable by everyone who can see the project. Folding that into `plan`
	// would mean no grant can ever say "may plan, may not audit", which is a distinction an operator
	// of someone else's infrastructure will eventually want.
	//
	// Costs no migration: `permission.action` is `text`, not a pg enum, and lib/authz/seed.ts syncs
	// the registry into the DB idempotently at boot.
	"audit",
	// Cloud-identity connection verify (server-side; re-run via the "Re-verify" affordance).
	"test",
	// Support cases: post a reply to a case thread vs triage/assign/resolve (staff).
	"reply",
	"manage_support",
	// CLI service-account tokens: mint, list and revoke a long-lived machine credential.
	//
	// ITS OWN ACTION, not a reuse of manage_members, and the distinction is a privilege one. A
	// service token acts as its creator inside its org, so minting one is issuing a credential that
	// carries your access into a pipeline you may not be watching. That is a strictly higher bar
	// than inviting a colleague, who arrives with their OWN role and can be removed by name.
	//
	// Falls to owner and admin only: the operator template selects on a fixed action list this is
	// not in, so an operator can deploy infrastructure and still not mint a credential that could
	// keep deploying after they leave.
	"manage_tokens",
	// The org's agent policy (AGT-L2, maintainer ruling 2026-11-24): the kill switch, keeping agents
	// off production, the approval TTL, the enterprise toggles, and which environments a service
	// token may deploy to without a person (decision D2).
	//
	// ITS OWN ACTION, granted through roles like every other. The built-in OWNER role carries it
	// (owner is "*"); admin does not, which keeps D2's "owner-only" true out of the box while a
	// custom role can carry it too. Reading the policy needs only `org:view`.
	"manage_agents",
	// Short-lived kubeconfig mint (#5250 §2 "Who can mint", seams #5280): `POST
	// /api/cli/clusters/:id/kubeconfig` issues a credential INTO the customer's cluster.
	//
	// TWO ACTIONS, not a reuse of `view` or `deploy`, for the manage_tokens reason above: a kubeconfig
	// is a credential that carries your access somewhere you may not be watching, so it must be
	// nameable and revocable on its own. `view` falls to every member, including viewers.
	//
	//   - `access_readonly` — a ServiceAccount token bound to the `alethia:view` ClusterRole (no
	//     Secrets). Owner, admin and operator: an operator already deploys into the cluster.
	//   - `access_admin` — the cloud-native admin credential. Owner and admin ONLY: the operator
	//     template selects on a fixed action list this is not in, and a viewer holds neither.
	//
	// The tiers are independent grants, not a ladder: the mint route (a later unit) must check
	// exactly the action that names the requested tier, and no minter may silently upgrade a
	// read-only request to admin (#5250 decision 2). Nothing here makes one imply the other.
	"access_readonly",
	"access_admin",
	// Taking a project OUT of git mode (git → ui; spec git-app-pr-loop.md §4.3, "an owner action in
	// the console"; #8500). In git mode every edit to the design reaches the project through a
	// reviewed pull request; leaving it lets the canvas, the CLI and the agent write the components
	// directly again, so it is the one switch that removes review from a project.
	//
	// ITS OWN ACTION, not a reuse of `org:manage_agents`, which #8493 used as a stand-in for "org
	// owner". That coupled two unrelated decisions: granting a custom role the agent policy would
	// silently also let it take projects out of git, and taking agent policy away from owner would
	// silently lock owners in. The built-in OWNER role carries it (owner is "*"); admin, operator and
	// viewer do not (see BUILT_IN_ROLES), and a custom role can carry it.
	//
	// ONLY the git → ui direction. ui → git is NOT gated by it: that switch opens a pull request and
	// flips only once it merges and the first sync plans no change, so it adds review rather than
	// removing it, and it stays on `project:edit`. The name says "leave" so nobody widens it to the
	// other direction by reading "manage" into it.
	//
	// A PROJECT action, not an org one, so a grant scoped to one project (or a team's projects) can
	// carry it without handing over every project in the org. Costs no migration, as for `audit`.
	"leave_git_mode",
	// Releasing an environment (#6927, design signed off 2026-12-04): Alethia stops managing it and
	// destroys nothing. Its resources keep running — and billing — in the customer's cloud, the
	// person takes a handover bundle (state, module source, lock file, README), and the environment
	// becomes RELEASED for good. It is how a delete blocker is resolved without a destroy, and it
	// cannot be undone.
	//
	// The same class as `leave_git_mode` — Alethia stops managing something — and owner-only by
	// default for the same reason: it is irreversible, and it hands live infrastructure outside every
	// control this product has. NOT folded into `destroy`: an operator who may tear an environment
	// down must not, by that grant alone, be able to walk it out of management with its resources
	// still running. A custom role can carry it.
	//
	// A PROJECT action, so a grant scoped to one project can carry it. An agent's release never runs
	// on its own: it is answered `approval_required`, and a person holding this verb approves it.
	"release",
	// Managing the instance license (EDN-E4, #6939, design signed off 2026-12-06): seeing who the
	// license is issued to, checking a pasted license, and the install steps. Reading the license's
	// status, tier and expiry needs only `org:view`.
	//
	// OWNER-ONLY by default, like `org:manage_agents`: admin does not carry it. A custom role can.
	// A role grant is ONE of the two ways to hold it, and only on an instance with one organization;
	// see lib/license/manage.ts for why an org role cannot stand for the instance on a multi-org one.
	"manage",
	// The organization's limit on verification exceptions (#10095, S4): the longest an exception that
	// lets a deploy past failing checks may run, 1 to 2160 hours. Granting, renewing and ending one
	// stay `project:deploy`; this is the bound they all live inside.
	//
	// ITS OWN ACTION and OWNER-ONLY by default, like `org:manage_agents`: raising it widens how long
	// anyone may ship past a failing control, a risk decision for the organization, not a setting an
	// admin should change in passing. A custom role can carry it. Reading the limit needs `org:view`.
	// Costs no migration, as for `audit`.
	"manage_exceptions",
] as const;
export type Action = (typeof ACTIONS)[number];

/** A permission key is `resource:action` (the PK of the `permission` table). */
export type PermissionKey = `${Resource}:${Action}`;

export interface PermissionDef {
	key: PermissionKey;
	resource: Resource;
	action: Action;
	description: string;
}

/** Which actions are valid on which resource (the matrix). Default-deny: a pair
 *  not listed here is not a permission and can never be granted. */
const MATRIX: Partial<Record<Resource, readonly Action[]>> = {
	org: ["view", "edit", "manage_billing", "manage_tokens", "manage_agents", "manage_exceptions"],
	project: ["view", "create", "edit", "plan", "deploy", "destroy", "audit", "leave_git_mode", "release"],
	runner: ["view", "create", "edit", "destroy", "deploy", "release"],
	cloud_identity: ["view", "manage_identities", "test"],
	job: ["view", "create", "edit"],
	connector: ["view", "manage_connectors"],
	member: ["view", "manage_members"],
	activity: ["view_activity", "export_activity"],
	billing: ["manage_billing"],
	alert: ["view_alerts", "manage_alerts", "respond_alerts"],
	fleet: ["view", "create", "edit", "destroy"],
	support_case: ["view", "create", "reply", "manage_support"],
	cluster: ["access_readonly", "access_admin"],
	license: ["manage"],
};

/** Customer-facing support actions every org member holds on their own cases. */
const SUPPORT_MEMBER_ACTIONS: readonly Action[] = ["view", "create", "reply"];

/** Cluster-credential actions an operator holds: the read-only tier only (#5280). `access_admin`
 *  is deliberately absent, so an operator can mint a kubeconfig that reads the cluster and never
 *  one that administers it. */
const OPERATOR_CLUSTER_ACTIONS: readonly Action[] = ["access_readonly"];

/** Activity-log actions an operator holds: read the log and export it (#3932). Export is still
 *  refused without the `activityExport` entitlement — `getActivityExportCsv` checks both. */
const OPERATOR_ACTIVITY_ACTIONS: readonly Action[] = ["view_activity", "export_activity"];

/** Plain-English descriptions for the permissions whose generated `<action> a <resource>` would not
 *  say what they allow. Seeded onto a NEW `permission` row only: the seed never rewrites an existing
 *  row's description (lib/authz/seed.ts), so this is for a key's first deploy. */
const DESCRIPTIONS: Partial<Record<PermissionKey, string>> = {
	"project:leave_git_mode":
		"Switch a project from git back to the console, so edits no longer go through a pull request",
	"project:release":
		"Release a project's environments: Alethia stops managing them and destroys nothing, so their resources keep running in your cloud",
	// The runner's sibling (#9932): a runner Alethia deployed stops being managed from here, its
	// infrastructure keeps running in the customer's cloud. Owner-only for the same reasons.
	"runner:release":
		"Release a runner Alethia deployed: Alethia stops managing its infrastructure and destroys nothing, so it keeps running in your cloud",
	"org:manage_exceptions":
		"Set the longest a verification exception may let a deploy past failing checks",
	"license:manage":
		"See who this instance's license is issued to, check a license and read how to install it",
};

/** The full permission registry, derived from the matrix. */
export const PERMISSIONS: PermissionDef[] = RESOURCES.flatMap((resource) =>
	(MATRIX[resource] ?? []).map((action) => {
		// `${Resource}:${Action}` is a valid PermissionKey by construction; TS widens
		// template literals with union holes to `string`, so narrow it here once.
		const key: PermissionKey = `${resource}:${action}`;
		return { key, resource, action, description: DESCRIPTIONS[key] ?? `${action} a ${resource}` };
	}),
);

const ALL_KEYS = PERMISSIONS.map((p) => p.key);

/** Keys that fall to the built-in owner role alone, beyond billing: admin is everything else. */
const OWNER_ONLY_KEYS: readonly PermissionKey[] = [
	"org:manage_agents",
	"org:manage_exceptions",
	"project:leave_git_mode",
	"project:release",
	"runner:release",
	"license:manage",
];

/** Built-in role templates (org_id NULL, is_builtin=true). Custom roles (ee/) are
 *  org-scoped copies with deltas. `"*"` = every permission. */
export type BuiltInRole = "owner" | "admin" | "operator" | "viewer";

/** Stable UUIDs for the built-in roles so the seed is idempotent by primary key. */
export const BUILTIN_ROLE_IDS: Record<BuiltInRole, string> = {
	owner: "00000000-0000-4000-8000-000000000001",
	admin: "00000000-0000-4000-8000-000000000002",
	operator: "00000000-0000-4000-8000-000000000003",
	viewer: "00000000-0000-4000-8000-000000000004",
};

/** Human descriptions for the built-in roles — the single source (was duplicated in the
 *  CLI roles route and the roles-manager UI). Seeded onto the built-in `role` rows. */
export const BUILT_IN_ROLE_DESCRIPTIONS: Record<BuiltInRole, string> = {
	owner: "Full control, including billing and member management.",
	admin: "Everything except billing, agent policy, the license, taking a project out of git and releasing environments or runners.",
	operator: "Operate infrastructure (plan/deploy/destroy), read alerts and respond to them.",
	viewer: "Read-only access.",
};

/** What each built-in role is CALLED on screen — the single source, beside its description.
 *  Before #5444 this was derived three ways (a `charAt(0).toUpperCase()` in the roles manager, a
 *  hand-written `{ value: "owner", label: "Owner" }` table in the members filter, and CSS
 *  `capitalize` everywhere else), and nothing made them agree. */
export const BUILT_IN_ROLE_LABELS: Record<BuiltInRole, string> = {
	owner: "Owner",
	admin: "Admin",
	operator: "Operator",
	viewer: "Viewer",
};

/** The built-in role keys, in the order the console lists them. */
export const BUILT_IN_ROLE_NAMES: readonly BuiltInRole[] = ["owner", "admin", "operator", "viewer"];

/** True if `name` is a built-in role's registry key (`owner`, …). */
export function isBuiltInRole(name: string): name is BuiltInRole {
	return isEnumMember(name, BUILT_IN_ROLE_NAMES);
}

/**
 * The on-screen name of a role. A built-in's `name` is its registry key, so it shows its label
 * (`owner` → `Owner`); any other name is text a user typed and is shown EXACTLY as entered — never
 * re-cased, which is what CSS `capitalize` did (`k8s-readers` → `K8s-Readers`, `iOS team` →
 * `IOS Team`), and which also left a lowercase accessible name under a capitalised visible one.
 *
 * `builtin`, when the caller knows it, is authoritative: a CUSTOM role that happens to be named
 * `owner` keeps its own spelling. Callers that hold only a name (a grant row joins `role.name`
 * alone) fall back to matching the key.
 */
export function roleDisplayName(name: string, builtin?: boolean): string {
	if (builtin === false) return name;
	return isBuiltInRole(name) ? BUILT_IN_ROLE_LABELS[name] : name;
}

export const BUILT_IN_ROLES: Record<BuiltInRole, PermissionKey[] | "*"> = {
	// Full control, including billing + member management.
	owner: "*",
	// Everything except billing, the org's agent policy (`org:manage_agents`), taking a project out
	// of git (`project:leave_git_mode`) and releasing an environment or a runner (`project:release`,
	// `runner:release`) — each owner-only by default; see their entries in ACTIONS.
	admin: ALL_KEYS.filter((k) => !k.startsWith("billing:") && !OWNER_ONLY_KEYS.includes(k)),
	// Operate infrastructure (plan/deploy/destroy + view); not identities/members/billing.
	// Also read alert config (operators care about ops alerts) and respond to raised alerts
	// (acknowledge, snooze, resolve: alerts SPEC D4), but not change the config; and read +
	// export the org's Activity log (#3932 — the actions are spelled `view_activity` /
	// `export_activity`, so the `view` selector above never reached them). The `activity`
	// exclusion in the resource list is kept: it keeps any future activity action that happens
	// to be spelled `view`/`edit`/... out of this role until someone decides it belongs here.
	operator: PERMISSIONS.filter(
		(p) =>
			(arrayIncludes(
				["view", "create", "edit", "plan", "deploy", "destroy", "audit"],
				p.action,
			) &&
				!["cloud_identity", "member", "billing", "activity", "fleet"].includes(p.resource)) ||
			p.action === "view_alerts" ||
			p.action === "respond_alerts" ||
			(p.resource === "activity" && OPERATOR_ACTIVITY_ACTIONS.includes(p.action)) ||
			(p.resource === "cluster" && OPERATOR_CLUSTER_ACTIONS.includes(p.action)) ||
			(p.resource === "support_case" && SUPPORT_MEMBER_ACTIONS.includes(p.action)),
	).map((p) => p.key),
	// Read-only (including alert config and the Activity log), PLUS opening/replying to their
	// OWN support cases — support is a right, not a privilege, so even a read-only teammate can
	// ask for help. The tiered support RLS keeps a viewer's visibility to cases they opened;
	// `manage_support` (see-all + triage) stays owner/admin-only.
	//
	// `activity:view_activity` is here by maintainer ruling (#3932): a viewer reads the Activity
	// log, as `toPdpRole`'s doc in org-access-control.ts always said. `activity:export_activity` is
	// NOT — a viewer's bundle is `view*` actions plus own-case support, and two suites pin exactly
	// that (tests/lib/authz/authz.test.ts, tests/authz/fga-tuples.test.ts).
	viewer: PERMISSIONS.filter(
		(p) =>
			p.action === "view" ||
			p.action === "view_alerts" ||
			p.action === "view_activity" ||
			(p.resource === "support_case" && SUPPORT_MEMBER_ACTIONS.includes(p.action)),
	).map((p) => p.key),
};

/** True if `key` is a real permission (guards against typos / stale grants). */
export function isPermissionKey(key: string): key is PermissionKey {
	return isEnumMember(key, ALL_KEYS);
}
