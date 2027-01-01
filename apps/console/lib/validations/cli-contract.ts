// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { pageInfoSchema } from "@/lib/cli/paging";
import { clusterVersionFieldsSchema } from "@/lib/clusters/version-readback";
import {
	cloudIdentities,
	jobLogs,
	jobs,
	KUBECONFIG_MINT_PUBLIC_KEY_B64URL_LENGTH,
	KUBECONFIG_MINT_SEALED_MAX_LENGTH,
	KUBECONFIG_MINT_TTL_DEFAULT_SECONDS,
	KUBECONFIG_MINT_TTL_MAX_SECONDS,
	KUBECONFIG_MINT_TTL_MIN_SECONDS,
	kubeconfigMintRequests,
	runners,
	projectCluster,
	projects,
} from "@/lib/db/schema";
import {
	cloudProvider,
	environmentLifecycle,
	kubeconfigMintShape,
	kubeconfigMintTier,
} from "@/lib/db/schema/enums";
import { CHANGE_CONFLICT_STATUSES } from "@/lib/git/change-pr/outcome";
import type { NodeSize } from "@/types/jsonb.types";
import { auditStreamCliContract, auditStreamCliFixtures } from "@/lib/validations/cli-audit-stream";
import { groupMappingCliContract, groupMappingCliFixtures } from "@/lib/validations/cli-group-mapping";
import { scimCliContract, scimCliFixtures } from "@/lib/validations/cli-scim";
import { signInPolicyCliContract, signInPolicyCliFixtures } from "@/lib/validations/cli-sign-in-policy";
import { ssoPolicyCliContract, ssoPolicyCliFixtures } from "@/lib/validations/cli-sso-policy";
import { licenseCliContract, licenseCliFixtures } from "@/lib/validations/cli-license";
import { connectionsCliContract, connectionsCliFixtures } from "@/lib/validations/cli-connections";
import { agentPolicyCliContract, agentPolicyCliFixtures } from "@/lib/validations/cli-agent-policy";
import { proposalsCliContract } from "@/lib/validations/cli-proposals";

// The identity-governance features (EDN-P0, #8649) keep their wire schemas in their own modules, one
// per parity unit, so no two units edit this file. Re-exported here because a route imports its
// response schema from this module (the OpenAPI drift test reads that specifier).
export * from "@/lib/validations/cli-audit-stream";
export * from "@/lib/validations/cli-group-mapping";
export * from "@/lib/validations/cli-scim";
export * from "@/lib/validations/cli-sign-in-policy";
export * from "@/lib/validations/cli-sso-policy";
// Repository proposals (#8730) keep theirs beside them the same way.
export * from "@/lib/validations/cli-proposals";
// The instance license (#8937) the same way.
export * from "@/lib/validations/cli-license";
// The organization's agent policy (`alethia agent policy`), read-only, the same way.
export * from "@/lib/validations/cli-agent-policy";
// An organization's connections (`alethia connector list` / `show`).
export * from "@/lib/validations/cli-connections";

/**
 * The CLI wire contract — the single source of truth for every JSON shape the
 * `alethia` CLI decodes. The Go structs in packages/core/api are mirrors of
 * these schemas; drift between the two is what this file (plus cliJson and the
 * Go contract tests) exists to make impossible.
 *
 * Schemas model the POST-serialization wire: timestamps are ISO strings (Drizzle
 * Date objects become strings through JSON.stringify before they reach the
 * client), so cliJson validates exactly the bytes that go out and z.toJSONSchema
 * can emit these without choking on z.date().
 */

// ISO-8601 timestamps as they appear on the wire.
const iso = z.iso.datetime({ offset: true });
const isoNullable = iso.nullable();

// Open JSON object (jsonb columns whose shape is polymorphic on the wire).
const jsonObject = z.record(z.string(), z.unknown());

// --- Element schemas ---

/** A runner row as returned by GET /api/cli/runners. */
export const runnerWire = createSelectSchema(runners, {
	created_at: iso,
	last_heartbeat: isoNullable,
}).pick({
	id: true,
	name: true,
	operator: true,
	provisioning: true,
	supported_providers: true,
	status: true,
	last_heartbeat: true,
	version: true,
	is_default: true,
	created_at: true,
});


/** A project_cluster row joined with its parent project (GET /api/cli/clusters). */
export const clusterWire = createSelectSchema(projectCluster, {
	created_at: iso,
	updated_at: iso,
})
	.pick({
		id: true,
		cluster_name: true,
		cluster_version: true,
		instance_types: true,
		node_min_size: true,
		node_max_size: true,
		node_desired_size: true,
		status: true,
		status_message: true,
		argocd_url: true,
		estimated_monthly_cost: true,
		created_at: true,
		updated_at: true,
	})
	.extend({
		project_name: z.string(),
		// projects.resource_name: what the project's cluster objects and kubeconfig context are named
		// from. Null for a project created before it existed (those keep the name-derived context).
		resource_name: z.string().nullable(),
		environment: z.string(),
		region: z.string(),
		// The Kubernetes version the cloud reports the cluster RUNS, its support end and drift
		// (lib/clusters/version-readback.ts, #10669) — the fields `list_resources kind=cluster` carries.
		// `cluster_version` above is the design's. Null for a cluster with no environment to probe.
		version: clusterVersionFieldsSchema.nullable(),
	});

/** Compact ArgoCD / GitOps posture for a cluster's default environment, derived from the
 *  Deploy-tab read model (readGitopsDeployStatus). null when it can't be computed. */
export const clusterGitops = z.object({
	mode: z.enum(["gitops", "direct"]),
	apps_repo: z.string().nullable(),
	revision: z.string().nullable(),
	total: z.number().int(),
	synced: z.number().int(),
	healthy: z.number().int(),
	status_available: z.boolean(),
	last_deploy_failed: z.boolean(),
	failed_step: z.string().nullable(),
	failure_message: z.string().nullable(),
});

/** How to get a kubeconfig for the cluster (#5250, #5322). Built by lib/clusters/kubeconfig-access.ts:
 *  `command` (`alethia cluster kubeconfig <selector>`) to run, with `alternative` the cloud-CLI command
 *  where there is one; or `note` saying why there is no command; or all null while the cluster has no
 *  name yet. */
export const clusterKubeconfig = z.object({
	command: z.string().nullable(),
	alternative: z.string().nullable(),
	note: z.string().nullable(),
});

/**
 * What the console has observed of the cluster's control plane since its last deploy
 * (lib/clusters/observed-state.ts `observationWire`, #6736) — the same answer the cluster card
 * shows. `missing` means a drift scan or a probe found it deleted; `unverified` that nothing has
 * looked recently. Null when the cluster has no environment to observe.
 */
export const clusterObservation = z.object({
	state: z.enum(["missing", "unreachable", "unverified", "observed", "never_observed"]),
	observed_at: z.string().nullable(),
	source: z.enum(["drift", "probe", "deploy"]).nullable(),
	detail: z.string().nullable(),
});

/** A single cluster + its GitOps posture + its kubeconfig command (GET /api/cli/clusters/:id). */
export const cliClusterDetailResponse = z.object({
	cluster: clusterWire,
	gitops: clusterGitops.nullable(),
	kubeconfig: clusterKubeconfig,
	observation: clusterObservation.nullable(),
});

/** A cloud identity (GET /api/cli/cloud-identities). `label` is computed. */
export const cloudIdentityWire = createSelectSchema(cloudIdentities, {
	created_at: iso,
})
	.pick({ id: true, provider: true, created_at: true })
	.extend({ label: z.string() });

/** A job row. Returned bare by GET /api/cli/jobs/:id and inside envelopes. */
export const jobWire = createSelectSchema(jobs, {
	claimed_at: isoNullable,
	started_at: isoNullable,
	completed_at: isoNullable,
	created_at: iso,
	updated_at: iso,
	config_snapshot: jsonObject,
	execution_metadata: jsonObject.nullable(),
}).omit({
	// Internal scheduling/billing columns — stripped by cliJson, never on the CLI wire.
	requires_self_runner: true,
	usage_reported_at: true,
	// M1: per-environment provisioning target — internal, not on the frozen CLI wire.
	environment_id: true,
	// Internal elench waiver input (set by console authz) — never on the CLI wire.
	verify_override: true,
	// Internal W3C trace correlation — carried enqueue → claim → runner, not CLI-facing.
	traceparent: true,
	// Internal poison-job cap + progress heartbeat — scheduler/recovery bookkeeping, not CLI-facing.
	attempts: true,
	max_attempts: true,
	progress_at: true,
	// Internal config_snapshot authenticity HMAC — verified server-side at claim, never on the CLI wire.
	config_snapshot_sig: true,
	// Internal approval dedupe digest (#5797) — matched server-side, never on the CLI wire.
	idempotency_key: true,
	// The surface that asked for a change pull request render (#8482) — copied onto the pull request
	// row by the console, display only, never on the CLI wire.
	requested_via: true,
	// Internal claim routing (#6458) — the runner capabilities a job needs, derived by a trigger and
	// read only by claim_next_job, never on the CLI wire.
	required_capabilities: true,
	// The apply approval a DEPLOY/DESTROY consumed (AGT-S2). Not on the frozen CLI wire until the
	// approval-aware CLI (AGT-L7) decides to carry it; the Go strict decoder would refuse it today.
	approval_id: true,
	// The reviewed plan's digest (AGT-S0b) — what the runner checks the applied plan against. Not on
	// the frozen CLI wire, for the same reason as `approval_id`: the Go strict decoder would refuse it.
	plan_sha256: true,
	// `destroy_plan` (#7455) IS on the wire (#7795): `project deploy --latest-plan` skips a destroy
	// plan and `project destroy --latest-plan` takes only one, and a QUEUED destroy plan has no
	// execution metadata yet to tell it apart by. The CLI decodes jobs leniently, so an older CLI
	// ignores the field.
});

/** A job as returned in the list (GET /api/jobs) — adds joined display names. */
export const jobListItemWire = jobWire.extend({
	project_name: z.string().nullable(),
	runner_name: z.string().nullable(),
	/**
	 * Why the job needs attention (lib/jobs/attention.ts), present only on `GET /api/jobs?attention=true`:
	 * waiting (an approval request waits), failed (not re-run), queued (no runner took it), drift (unanswered).
	 */
	attention: z.enum(["waiting", "failed", "queued", "drift"]).optional(),
});

/** A job log line (GET /api/cli/jobs/:id/logs). */
export const jobLogWire = createSelectSchema(jobLogs, {
	created_at: iso,
}).pick({
	id: true,
	job_id: true,
	log_chunk: true,
	stream_type: true,
	created_at: true,
});

/** A git repository (GET /api/cli/repositories/:provider). */
export const repositoryWire = z.object({
	id: z.string(),
	name: z.string(),
	full_name: z.string(),
	url: z.string(),
	private: z.boolean(),
	default_branch: z.string(),
	provider: z.string(),
});

/** Verified provider connection status (GET /api/cli/providers/:provider/status).
 * Hand-written (no backing table) with camelCase keys, as conn.getStatus emits. */
export const providerStatusWire = z.object({
	connected: z.boolean(),
	identityId: z.string().nullable().optional(),
	accountId: z.string().nullable().optional(),
	roleArn: z.string().nullable().optional(),
	externalId: z.string().nullable().optional(),
	projectId: z.string().nullable().optional(),
	serviceAccountEmail: z.string().nullable().optional(),
	tenantId: z.string().nullable().optional(),
	clientId: z.string().nullable().optional(),
	subscriptionId: z.string().nullable().optional(),
});

/** A receipt-signing key as a verifier may see it (GET /api/cli/signing-keys) — PUBLIC material
 * only. `source` says who vouches for it: an `org` row from the retained key_id→public_key history,
 * or the `platform` key the runner signs with today. `provider`/`status`/`active` are absent on the
 * platform entry, which has no org row behind it. Hand-written: the shape is a projection of
 * `org_signing_key` that deliberately drops `key_ref` and `backend` (custody detail, not a
 * verifier's business) and never carries private material. */
export const signingKeyWire = z.object({
	key_id: z.string(),
	public_key: z.string(),
	algorithm: z.string(),
	source: z.enum(["org", "platform"]),
	provider: z.string().nullable(),
	status: z.string().nullable(),
	active: z.boolean(),
});

/** Pending-identity init (POST /api/cli/providers/:provider/init). */
export const initIdentityWire = z.object({
	identity_id: z.string(),
	external_id: z.string().nullable().optional(),
	/** The organization's connector subject the setup pins in the trust it writes (null when unavailable). */
	connector_subject: z.string().nullable().optional(),
});

/** Credential submission (POST /api/cli/providers/:provider/connect). The server
 * verifies the identity INLINE (synchronous health probe) and returns the verdict
 * directly — there is no CONNECTION_TEST job to poll anymore. */
export const connectIdentityWire = z.object({
	identity_id: z.string(),
	verified: z.boolean(),
	status: z.enum(["connected", "degraded", "disconnected"]),
	error: z.string().nullable(),
	missing_permissions: z.array(z.string()),
});

/** Deploy-runner result (POST /api/cli/runners/deploy). */
export const deployRunnerWire = z.object({
	runner: z.object({ id: z.string(), name: z.string() }),
	job: z.object({
		id: z.string(),
		status: z.string(),
		created_at: iso,
	}),
});

/** An organization the caller belongs to (GET /api/cli/orgs, whoami.active_org).
 * Hand-written wire (no single backing table — joins org + member + billing). */
export const orgWire = z.object({
	id: z.uuid(),
	name: z.string(),
	slug: z.string(),
	role: z.string(),
	plan: z.string(),
	is_active: z.boolean(),
});

/** The resolved CLI identity (GET /api/cli/whoami). `active_org` / `default_runner`
 * are null when the caller has no active org / no default runner. */
export const whoamiWire = z.object({
	user: z.object({ id: z.uuid(), email: z.string(), name: z.string() }),
	active_org: orgWire.nullable(),
	default_runner: z.object({ id: z.uuid(), name: z.string() }).nullable(),
});

/**
 * This instance's GitHub App, read-only (GET /api/cli/github-app/status, GIT-G8). The App itself is
 * created in the console by an instance admin — GitHub needs a person to click Create — so the CLI
 * only reads where things stand and prints `manage_url`, the GitHub connector's sheet. `webhook` is
 * given to instance admins only and is null for everyone else; `manage_url` is null when the
 * instance has no public address set. Nothing here is a secret.
 */
export const githubAppStatusWire = z.object({
	deployment: z.enum(["hosted", "self_hosted"]),
	registered: z.boolean(),
	name: z.string().nullable(),
	owner: z.string().nullable(),
	app_id: z.string().nullable(),
	webhook: z
		.object({
			state: z.enum(["verified", "pending", "failed", "unknown"]),
			checked_at: z.string().nullable(),
		})
		.nullable(),
	manage_url: z.string().nullable(),
});

/** A member of an org (GET /api/cli/orgs/:id/members). `email`/`name` joined from user. */
export const memberWire = z.object({
	id: z.uuid(),
	user_id: z.uuid(),
	email: z.string(),
	name: z.string(),
	role: z.string(),
	status: z.string(),
	/**
	 * The identity-provider groups whose role mapping sets this member's role, by name; null when no
	 * mapping sets it (or the organization's group-mapping licence has lapsed, when a hand change
	 * stands). A hand change of a mapped role is refused (#8651 Q4).
	 */
	role_set_by: z.array(z.string()).nullable(),
});

/** A pending invitation (POST /api/cli/orgs/:id/members). */
export const invitationWire = z.object({
	id: z.uuid(),
	email: z.string(),
	role: z.string(),
	status: z.string(),
});

/** A team in an org (GET/POST /api/cli/orgs/:id/teams). */
export const teamWire = z.object({
	id: z.uuid(),
	name: z.string(),
	member_count: z.number().int(),
	/**
	 * The identity-provider group the team follows, or null (#8651 Q3). A linked team's roster is the
	 * group's: a hand add or removal is refused, an owner's aside.
	 */
	managed_by: z
		.object({
			mapping_id: z.string(),
			/** The group's name; null for a SCIM group the identity provider has since deleted. */
			group: z.string().nullable(),
			source_kind: z.enum(["claim", "scim"]),
			/** The SSO provider's slug for a claim group; null for a SCIM group. */
			provider_id: z.string().nullable(),
		})
		.nullable(),
});

/** One person on a team (GET/POST /api/cli/orgs/:id/teams/:teamId/members). `user_id` is the
 * USER id — what a grant's principal and the add/remove routes take — not a member id. */
export const teamMemberWire = z.object({
	user_id: z.uuid(),
	email: z.string(),
	name: z.string().nullable(),
});

/** A notification channel (GET/POST /api/cli/channels). The encrypted secret
 * envelope is never on the wire; only whether one is configured + the email
 * recipients. Mirrors the `alert_channels` table, client-safe like ChannelDTO. */
export const channelWire = z.object({
	id: z.uuid(),
	type: z.string(),
	name: z.string(),
	enabled: z.boolean(),
	is_verified: z.boolean(),
	recipients: z.array(z.string()),
	has_secret: z.boolean(),
	last_verified_at: isoNullable,
	created_at: iso,
});

/** An alert rule (GET/POST /api/cli/alerts). Binds a set of event-key patterns to
 * notification channels; `channel_ids` are the bound channels. Mirrors `alert_rules`
 * + its `alert_rule_channels` bindings. */
export const alertRuleWire = z.object({
	id: z.uuid(),
	name: z.string(),
	description: z.string().nullable(),
	event_patterns: z.array(z.string()),
	severity: z.string(),
	throttle_seconds: z.number().int(),
	enabled: z.boolean(),
	channel_ids: z.array(z.uuid()),
	created_at: iso,
});

/** A delivery/activity log entry (GET /api/cli/activity). The PDP-written
 * `authz_activity_log`, joined to the acting user. `id` is the bigint serialized
 * as a string (matches the console ActivityRow shape). */
export const activityWire = z.object({
	id: z.string(),
	actor_id: z.uuid(),
	actor_name: z.string().nullable(),
	actor_email: z.string().nullable(),
	action: z.string(),
	resource_type: z.string(),
	resource_id: z.string().nullable(),
	decision: z.boolean(),
	reason: z.string().nullable(),
	ts: iso,
});

/** A role (GET/POST /api/cli/roles). Built-ins are org-wide templates (is_builtin),
 * custom roles are org-scoped. `permission_keys` are the role's `resource:action`
 * keys. Mirrors `role` + its `role_permission` rows (registry-as-code for built-ins). */
export const roleWire = z.object({
	id: z.uuid(),
	name: z.string(),
	description: z.string().nullable(),
	is_builtin: z.boolean(),
	permission_keys: z.array(z.string()),
});

/** An access grant (GET/POST /api/cli/grants). Binds a principal (user/team) to a
 * role OR a single permission, at a resource scope, as an allow or explicit deny.
 * `role` is the bound role's name (null for a single-permission grant);
 * `permission_key` is the bound permission (null for a role grant); `resource_id`
 * null = org-wide. Mirrors the `grants` table joined to `role`. */
export const grantWire = z.object({
	id: z.uuid(),
	principal_type: z.string(),
	principal_id: z.uuid(),
	effect: z.string(),
	role: z.string().nullable(),
	permission_key: z.string().nullable(),
	resource_type: z.string(),
	resource_id: z.uuid().nullable(),
});

/** An SSO identity provider (GET /api/cli/sso). Secrets / oidc+saml config JSON are
 * never on the wire; only the provider type (oidc|saml), the claimed domain, the
 * issuer, whether it is enabled (its domain is verified), and Alethia's and the IdP's
 * details, read from the stored config (#8363). Mirrors `sso_provider`. */
export const ssoProviderWire = z.object({
	id: z.uuid(),
	provider_type: z.string(),
	domain: z.string(),
	issuer: z.string(),
	enabled: z.boolean(),
	/**
	 * Alethia's details for the IdP (#8363), each carrying the provider id. SAML: the SP entity id
	 * (on a SAML provider, the same value as `issuer`), the ACS URL and the SP metadata URL. OIDC:
	 * the redirect URI. A field that does not apply is absent.
	 */
	sp: z.object({
		entity_id: z.string().optional(),
		acs_url: z.string().optional(),
		metadata_url: z.string().optional(),
		redirect_uri: z.string().optional(),
	}),
	/**
	 * The IdP's details as stored. SAML: its entity id, sign-on URL and signing certificate (subject,
	 * SHA-256, expiry — never the PEM). OIDC: its issuer URL. A field that does not apply is absent.
	 */
	idp: z.object({
		entity_id: z.string().optional(),
		sso_url: z.string().optional(),
		issuer: z.string().optional(),
		certificate: z
			.object({ subject: z.string(), sha256: z.string(), not_after: z.string(), expired: z.boolean() })
			.optional(),
	}),
});

/** The active org's billing state (GET /api/cli/billing). A minimal, client-safe view of
 * the `organization_billing` row joined with the plan catalog: the resolved plan/status,
 * the purchased seat count (null on flat tiers / no subscription), the Stripe subscription
 * id, and the trial / current-period boundaries. No Stripe customer ids or amounts. */
export const billingWire = z.object({
	plan: z.string(),
	status: z.string(),
	seats: z.number().int().nullable(),
	stripe_subscription_id: z.string().nullable(),
	trial_ends_at: isoNullable,
	current_period_end: isoNullable,
});

/** The active org's current usage (GET /api/cli/usage): billable seats used vs the
 * purchased cap, managed-runner minutes consumed this period, the project count, and the
 * AI credits used vs the plan's weekly grant. All counters; never timestamps. */
export const usageWire = z.object({
	seats_used: z.number().int(),
	seats_cap: z.number().int(),
	runner_minutes: z.number().int(),
	projects: z.number().int(),
	ai_credits_used: z.number().int(),
	ai_credits_granted: z.number().int(),
});

/** A managed-fleet warm pool (GET /api/cli/fleet, PUT /api/cli/fleet/:provider). Mirrors
 * the GLOBAL `fleet_pools` config (no org_id — platform-operator infrastructure): the
 * target cloud, the warm floor / hard ceiling / slots, the spread locations, surge +
 * buffer headroom, the pinned version XOR release channel, and whether it is enabled. */
export const fleetPoolWire = z.object({
	provider: z.string(),
	warm_min: z.number().int(),
	max: z.number().int(),
	slots_per_runner: z.number().int(),
	locations: z.array(z.string()),
	surge: z.number().int(),
	buffer: z.number().int(),
	channel: z.string().nullable(),
	version: z.string().nullable(),
	enabled: z.boolean(),
});

/** A project as returned by POST /api/cli/projects (authoring). Reuses the frozen
 * project columns plus the default-environment-derived `environment_stage` / `status`
 * and the resolved `cloud_provider` (the identity's provider, "" when unlinked). */
export const projectWire = z.object({
	id: z.uuid(),
	project_name: z.string(),
	slug: z.string(),
	region: z.string(),
	iac_version: z.string(),
	cloud_identity_id: z.string().nullable(),
	cloud_provider: z.string(),
	environment_stage: z.string(),
	status: z.string(),
	estimated_monthly_cost: z.number().nullable(),
	created_at: iso,
	updated_at: iso,
});

/** A project environment (GET/POST /api/cli/projects/:id/environments). One row per
 * deployment target; `is_default` marks the project's anchor env. `region` null inherits
 * the project's region. Mirrors `project_environments`. */
export const environmentWire = z.object({
	id: z.uuid(),
	name: z.string(),
	stage: z.string(),
	status: z.string(),
	is_default: z.boolean(),
	region: z.string().nullable(),
	/** The isolation rung: `dedicated` owns a Fabric (and therefore a cluster), `vcluster` and
	 *  `namespace` are placed onto one that already exists. This is the product's headline
	 *  distinction, so a list of environments that omits it cannot answer the question the list
	 *  is for — which of these cost a cluster, and which were free. */
	placement_mode: z.string(),
	/** ArgoCD destination namespace for a shared placement; null for `dedicated`. */
	namespace: z.string().nullable(),
	/** The Fabric this environment is placed on, BY NAME rather than id — the whole point is to
	 *  show at a glance that several environments share one, and a uuid does not read as shared. */
	fabric: z.string().nullable(),
	/** `persistent` (the default) or `ephemeral`. Carried so `alethia export` can write it back —
	 *  without it an exported ephemeral environment applied into a new project came back
	 *  persistent (#5581). */
	lifecycle: z.enum(environmentLifecycle.enumValues),
});

/** A project component (GET /api/cli/projects/:id/components, POST .../components/:kind).
 * One uniform shape across all 13 component kinds (network/cluster/dns/observability/
 * repositories singletons + databases/caches/queues/topics/nosql_tables/
 * container_registries/secrets/storage_buckets). `config` is the kind-specific column set
 * as an open object (shapes vary by kind), so a SINGLE Go struct decodes every kind.
 * `cloud_identity_id` null = inherit the project's primary identity. */
export const componentWire = z.object({
	id: z.string(),
	kind: z.string(),
	name: z.string(),
	status: z.string(),
	cloud_identity_id: z.string().nullable(),
	config: jsonObject,
	/** The row's revision — its `updated_at` — or null when the table has none. `alethia plan` keeps
	 *  the value it read and `alethia apply` sends it back as `If-Match`, so a write is refused (409)
	 *  when the component changed on the server in between (#5551). */
	updated_at: isoNullable,
});

/** Latest published CLI release (GET /api/releases/cli) — drives the update notice. */
export const cliLatestReleaseWire = z.object({
	version: z.string().regex(/^\d+\.\d+\.\d+$/),
	release_notes: z.string(),
	released_at: iso,
	github_release_url: z.url().nullable(),
	min_supported_version: z.string().regex(/^\d+\.\d+\.\d+$/).nullable(),
});

/** Trusted release-workflow payload accepted by POST /api/releases/cli. */
export const cliReleasePublishWire = z.object({
	version: z.string().regex(/^\d+\.\d+\.\d+$/),
	release_notes: z.string(),
	released_at: iso,
	github_release_url: z.url(),
	commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
	min_supported_version: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
	is_breaking: z.boolean().optional(),
});

// --- Response envelopes (what the CLI actually decodes off the wire) ---

export const cliRunnersResponse = z.object({ runners: z.array(runnerWire) });

/** POST /api/cli/runners/register — the runner plus its bearer token, returned ONCE. Only the
 *  token's SHA-256 is stored, so this response is the only opportunity to capture it; the CLI says so
 *  where it prints it. */
export const cliRunnerRegistrationResponse = z.object({
	runner: runnerWire,
	runner_token: z.string().min(1),
});
/** POST /api/cli/projects/:id/design — what the apply DID, and on a dry run what it WOULD do. `mode`
 *  is an enum rather than two booleans so a caller cannot read a plan as an apply. */
export const cliDesignApplyResponse = z.object({
	ok: z.literal(true),
	mode: z.enum(["applied", "staged", "dry-run"]),
	changes: z.array(
		z.object({
			kind: z.string(),
			name: z.string().nullable(),
			action: z.string(),
		}),
	),
});
/**
 * GET /api/cli/clusters — the org's project clusters, cursor-paged (#3672).
 *
 * `page` is the shared vocabulary and there is nothing beside it: unlike `cliJobsPageResponse`,
 * this envelope carries no `total`/`limit`/`offset` twins, because this endpoint never had them.
 * It returned the whole collection, so there is no pre-cursor caller whose offset walk has to
 * keep working — and adding the twins to look like the jobs envelope would be inventing a second
 * mechanism to be consistent with a compatibility shim.
 *
 * The array key stays `clusters`, so a reader that only wants the rows is unchanged; what changed
 * is that the rows may now be one page of them. `packages/core/api/api.go`'s `GetClusters` walks
 * `page.next_cursor` to exhaustion through `AllPages` for exactly that reason.
 */
export const cliClustersPageResponse = z.object({
	clusters: z.array(clusterWire),
	page: pageInfoSchema,
});
export const cliCloudIdentitiesResponse = z.object({
	cloud_identities: z.array(cloudIdentityWire),
});
/**
 * GET /api/jobs.
 *
 * `page` is the cursor vocabulary and the one to read. `total`, `limit` and `offset` are the
 * pre-cursor wire, kept because the shipped CLI's interactive pager still walks this endpoint by
 * offset (`apps/cli/cmd/jobs_table.go:40`) and will until #3667 replaces it; they are ADDITIVE
 * here, not a second mechanism — `total` and `limit` are `page.total` and `page.limit`, emitted
 * once and echoed, so the two halves of the envelope cannot disagree.
 */
export const cliJobsPageResponse = z.object({
	jobs: z.array(jobListItemWire),
	total: z.number().int(),
	limit: z.number().int(),
	offset: z.number().int(),
	page: pageInfoSchema,
});
/**
 * One DESTROY job a cascade queued (#5249), in destroy order. Carried next to `job` — which is the
 * TARGET's job, so a pre-cascade client reading only `job` still waits on the right thing — and
 * present only when the destroy queued more than one job.
 */
export const cascadeJobWire = z.object({
	job_id: z.uuid(),
	environment_id: z.uuid(),
	name: z.string(),
});
export const cliJobResponse = z.object({
	job: jobWire,
	cascade_jobs: z.array(cascadeJobWire).optional(),
});
/**
 * The `page` object every cursor-paged list response carries. Registered here — rather than
 * only inside the envelopes that embed it — so the shape is fixture-locked against
 * `api.PageInfo` on its own, before any route converts. Defined in lib/cli/paging.ts; this is
 * the registration, not a second definition.
 */
export const cliPageInfo = pageInfoSchema;
/** GET /api/cli/signing-keys result — the trusted-key set `alethia verify receipt` binds a
 * receipt's key_id against. One flat list so a verifier does not have to know which custody
 * model produced a key in order to trust it. */
export const cliSigningKeysResponse = z.object({
	signing_keys: z.array(signingKeyWire),
});
export const cliJobLogsResponse = z.object({ logs: z.array(jobLogWire) });
export const cliRepositoriesResponse = z.object({
	repositories: z.array(repositoryWire),
});
export const cliOrgsResponse = z.object({ orgs: z.array(orgWire) });
export const cliMembersResponse = z.object({ members: z.array(memberWire) });
export const cliTeamsResponse = z.object({ teams: z.array(teamWire) });
/** GET /api/cli/orgs/:id/teams/:teamId/members result. */
export const cliTeamMembersResponse = z.object({ members: z.array(teamMemberWire) });
/** POST /api/cli/orgs/:id/teams/:teamId/members result: the person, and whether this call put them
 * on the team (false when they already were). */
export const cliTeamMemberResponse = z.object({ member: teamMemberWire, added: z.boolean() });
/** POST /api/cli/orgs/:id/members result. */
export const cliInvitationResponse = z.object({ invitation: invitationWire });
/** POST /api/cli/orgs/:id/teams result. */
export const cliTeamResponse = z.object({ team: teamWire });
/** GET /api/cli/channels result. */
export const cliChannelsResponse = z.object({ channels: z.array(channelWire) });
/**
 * POST /api/cli/channels + POST /api/cli/channels/:id/verify result. `signing_secret` is present only
 * on the create of a webhook: Alethia generated it, and this is the one time it is returned.
 */
export const cliChannelResponse = z.object({
	channel: channelWire,
	signing_secret: z.string().optional(),
});
/** GET /api/cli/alerts result. */
export const cliAlertRulesResponse = z.object({
	alert_rules: z.array(alertRuleWire),
});
/** POST /api/cli/alerts result. */
export const cliAlertRuleResponse = z.object({ alert_rule: alertRuleWire });
/** GET /api/cli/activity result. */
export const cliActivityResponse = z.object({ activity: z.array(activityWire) });
/** GET /api/cli/roles result. */
export const cliRolesResponse = z.object({ roles: z.array(roleWire) });
/** POST /api/cli/roles result. */
export const cliRoleResponse = z.object({ role: roleWire });
/**
 * PUT /api/cli/roles/:id result: the rewritten role, and `state` — `propagating` while removing the
 * access of the permissions it took away has not finished, `revoked` otherwise.
 */
export const cliRoleUpdateResponse = cliRoleResponse.extend({ state: z.enum(["revoked", "propagating"]) });

/** A classification dimension + its values (GET /api/cli/classification/dimensions). */
export const classificationDimensionWire = z.object({
	id: z.uuid(),
	key: z.string(),
	label: z.string(),
	description: z.string().nullable(),
	multi: z.boolean(),
	/** Resource kinds this dimension applies to; empty ⇒ all. */
	applies_to: z.array(z.string()),
	values: z.array(
		z.object({ id: z.uuid(), value: z.string(), label: z.string() }),
	),
});
export const cliClassificationDimensionsResponse = z.object({
	dimensions: z.array(classificationDimensionWire),
});

/** A value assigned to a resource (GET/POST /api/cli/classification/assignments). */
export const classificationAssignmentWire = z.object({
	dimension_key: z.string(),
	dimension_label: z.string(),
	value: z.string(),
	value_label: z.string(),
});
export const cliClassificationAssignmentsResponse = z.object({
	assignments: z.array(classificationAssignmentWire),
});
/** GET /api/cli/grants result. */
export const cliGrantsResponse = z.object({ grants: z.array(grantWire) });
/** POST /api/cli/grants result. */
export const cliGrantResponse = z.object({ grant: grantWire });
/**
 * POST /api/cli/grants result: the created grant, and `state` — `propagating` while a new DENY's
 * tuples are still being written (it is not yet enforced everywhere), `applied` otherwise.
 */
export const cliGrantCreateResponse = cliGrantResponse.extend({ state: z.enum(["applied", "propagating"]) });
/** GET /api/cli/sso result. */
export const cliSsoProvidersResponse = z.object({
	sso_providers: z.array(ssoProviderWire),
});
/** GET /api/cli/sso/:id result. */
export const cliSsoProviderResponse = z.object({ sso_provider: ssoProviderWire });
/** The DNS TXT record that proves control of a new provider's domain: publish `token` at `record`. */
export const ssoDomainVerificationWire = z.object({ record: z.string(), token: z.string() });
/** POST /api/cli/sso result: the registered provider (unverified) and its verification record. */
export const cliSsoProviderCreatedResponse = z.object({
	sso_provider: ssoProviderWire,
	domain_verification: ssoDomainVerificationWire,
});
/** GET /api/cli/billing result. */
export const cliBillingResponse = z.object({ billing: billingWire });
/** GET /api/cli/usage result. */
export const cliUsageResponse = z.object({ usage: usageWire });
/** GET /api/cli/fleet result. */
export const cliFleetPoolsResponse = z.object({ pools: z.array(fleetPoolWire) });
/** PUT /api/cli/fleet/:provider result. */
export const cliFleetPoolResponse = z.object({ pool: fleetPoolWire });
/**
 * What a shorthand create (`--template`, `--from-scan`) honoured, echoed so a CLI can tell a console
 * that understood the request from an older one that dropped the keys and made a different project.
 * `proposal_id` is the first proposal of exactly these scans attached to the project; null without
 * scans, and null until one is attached.
 */
const cliCreateShorthandWire = z.object({
	template: z.string().nullable(),
	from_scans: z.array(z.string()).nullable(),
	proposal_id: z.string().nullable(),
});
/** POST /api/cli/projects result. `shorthand` is present exactly when the request used it. */
export const cliProjectResponse = z.object({ project: projectWire, shorthand: cliCreateShorthandWire.optional() });

/** A cloud-indifferent node size on the wire — the same `{ vcpu, memory_gb }` shape as
 * `project_cluster.node_size` ({@link NodeSize}), which the Go resolver maps to the nearest catalog
 * machine type at provision time. Typed against the interface so the two cannot drift apart.
 * The bounds are the canvas inspector's ("vCPU per node" 1–96, "Memory per node" 1–768 GB), so the
 * terminal accepts exactly what the canvas does; strict, because the object is stored verbatim in a
 * jsonb column and a stray key would ride along onto the snapshot. */
const nodeSizeWire: z.ZodType<NodeSize> = z
	.object({
		vcpu: z.number().min(1).max(96),
		memory_gb: z.number().min(1).max(768),
	})
	.strict();

/** The node shape POST /api/cli/projects may carry (#5266) — `alethia project create
 * --instance-type` / `--node-size`. Both optional; omitting both writes no cluster row and the
 * template default (which equals the catalog default) applies. Giving BOTH is refused by the route,
 * not here: the fixture sampled from this schema carries every field, and it must still parse. Go
 * mirror: `api.ProjectNodeShape`, strict-decoded from `create_project_node_shape.json`. */
export const cliProjectNodeShapeRequest = z.object({
	instance_type: z.string().min(1).max(64).optional(),
	node_size: nodeSizeWire.optional(),
});
/** GET /api/cli/projects/:id/environments result. */
export const cliEnvironmentsResponse = z.object({
	environments: z.array(environmentWire),
	page: pageInfoSchema,
});
/**
 * One environment in a destroy tree (GET /api/cli/projects/:id/destroy-tree, #5249). The tree is the
 * target plus every LIVE environment placed on the Fabric it owns, tenants first and the owner last —
 * the order a cascade destroys them in. `waiting_on` is non-empty only on the owner: the tenants its
 * DESTROY will not start before, by name and status, so a tenant whose destroy FAILED is visible
 * rather than the owner's job waiting silently.
 */
export const destroyTreeNodeWire = z.object({
	environment_id: z.uuid(),
	name: z.string(),
	placement_mode: z.string(),
	status: z.string(),
	owns_fabric: z.boolean(),
	waiting_on: z.array(z.object({ name: z.string(), status: z.string() })),
});
/** GET /api/cli/projects/:id/destroy-tree result. */
export const cliDestroyTreeResponse = z.object({
	tree: z.array(destroyTreeNodeWire),
});
/**
 * A release approval as `alethia project env release` reads it (POST /api/cli/projects/:id/release,
 * #6927): the fields of the approvals API's view the Go `Approval` struct carries, and no more, so the
 * CLI's strict decoder reads it. `plan_job_id` is the environment's last state-writing job and the
 * digest prefix is the handover bundle's (lib/approvals/binding.ts).
 */
export const releaseApprovalWire = z.object({
	id: z.uuid(),
	status: z.string(),
	operation: z.literal("release"),
	project_id: z.uuid(),
	environment_id: z.uuid(),
	plan_job_id: z.uuid(),
	digest_prefix: z.string(),
	expires_at: z.string(),
	decided_at: z.string().nullable(),
	consumed_job_id: z.string().nullable(),
});
/**
 * POST /api/cli/projects/:id/release result. `released`: Alethia no longer manages the environment
 * (a person's own CLI login, or a credential whose approved request this call consumed).
 * `approval_required`: an agent's or a service token's release waits for a person; the approval is
 * decided at `approve_path` in the console, and the same call made again releases once it is approved.
 */
export const cliReleaseResponse = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("released"),
		resources: z.number().int().nonnegative(),
		bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/),
		approval_id: z.uuid().nullable(),
	}),
	z.object({
		status: z.literal("approval_required"),
		bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/),
		approval: releaseApprovalWire,
		approve_path: z.string(),
	}),
]);
/**
 * GET /api/cli/projects/:id/delete result (#8877): the project a delete is about and the `org/project`
 * a person types to confirm it. Answered only while nothing blocks the delete; a blocked one is a 409
 * `delete_blocked` with the blocker list, which the CLI exits 7 on.
 */
export const cliProjectDeletePreviewResponse = z.object({
	project_id: z.uuid(),
	project_name: z.string(),
	ref: z.string(),
});
/**
 * A project-delete approval as `alethia project delete` reads it: the Go `Approval` struct's fields. A
 * project delete names no environment and no job, so those two are null; the digest prefix is the one
 * of the project's identity and blocker list (lib/deletion/project-delete.ts).
 */
export const projectDeleteApprovalWire = z.object({
	id: z.uuid(),
	status: z.string(),
	operation: z.literal("delete_project"),
	project_id: z.uuid(),
	environment_id: z.null(),
	plan_job_id: z.null(),
	digest_prefix: z.string(),
	expires_at: z.string(),
	decided_at: z.string().nullable(),
	consumed_job_id: z.string().nullable(),
});
/**
 * POST /api/cli/projects/:id/delete result (#8877). `deleted`: the project is gone (a person's own CLI
 * login, or a credential whose approved request this call consumed). `approval_required`: an agent's or
 * a service token's delete waits for a person; the approval is decided at `approve_path` in the
 * console, and the same call made again deletes once it is approved.
 */
export const cliProjectDeleteResponse = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("deleted"),
		project_id: z.uuid(),
		project_name: z.string(),
		approval_id: z.uuid().nullable(),
	}),
	z.object({
		status: z.literal("approval_required"),
		approval: projectDeleteApprovalWire,
		approve_path: z.string(),
	}),
]);
/** POST /api/cli/projects/:id/environments result. */
export const cliEnvironmentResponse = z.object({ environment: environmentWire });
/** GET /api/cli/projects/:id/components result. */
export const cliComponentsResponse = z.object({
	components: z.array(componentWire),
	page: pageInfoSchema,
});
/** POST /api/cli/projects/:id/components/:kind result. */
export const cliComponentResponse = z.object({ component: componentWire });
/** What a `component_busy` refusal waited on: a BUILD, DEPLOY or DESTROY job (its id, type and
 * status), or a promotion into the environment (`type` PROMOTION, the promotion's id and status). */
export const componentRunWire = z.object({
	id: z.string(),
	type: z.string(),
	status: z.string(),
});
/** The 409 body of a component write that was REFUSED rather than failed (#5551): `component_busy`
 * — a run holds the environment: a BUILD, DEPLOY or DESTROY job, or a promotion into it (`run`;
 * null when it finished between the refusal and its explanation); `component_changed` — the `If-Match` revision is not the
 * server's any more. `status` is the component's own status. `component` is the server's copy now
 * (null when it no longer exists), so the CLI can name the fields that changed against the copy it
 * read. */
export const cliComponentConflictResponse = z.object({
	error: z.string(),
	code: z.enum(["component_busy", "component_changed"]),
	status: z.string().nullable(),
	component: componentWire.nullable(),
	run: componentRunWire.nullable(),
});

/** A single drifted resource (mirrors DriftDetail). */
export const driftDetailWire = z.object({
	address: z.string(),
	type: z.string(),
	kind: z.string(),
});
/**
 * GET /api/cli/projects/:id/drift result. `evaluated` is false when no DETECT_DRIFT job has
 * run yet — an honest "not proven" rather than a misleading in-sync=true.
 */
export const cliDriftResponse = z.object({
	evaluated: z.boolean(),
	in_sync: z.boolean(),
	drifted: z.number().int(),
	scanned_at: isoNullable,
	environment: z.string().nullable(),
	details: z.array(driftDetailWire),
});

/** A priced resource line (mirrors CostResourceLine). */
export const costResourceWire = z.object({
	address: z.string(),
	resource_type: z.string(),
	monthly_cost: z.number(),
});
/**
 * GET /api/cli/projects/:id/cost result. `priced` is false when no plan has ever priced the
 * environment — an honest "we don't know yet" rather than a fabricated zero.
 */
export const cliCostResponse = z.object({
	priced: z.boolean(),
	total_monthly: z.number().nullable(),
	currency: z.string(),
	captured_at: isoNullable,
	plan_job_id: z.string().nullable(),
	environment: z.string().nullable(),
	resources: z.array(costResourceWire),
});

/** One environment's promotion protection rules (mirrors ProtectionSummary). */
export const protectionRuleWire = z.object({
	environment_id: z.string(),
	environment: z.string(),
	require_predecessor: z.boolean(),
	require_verify_pass: z.boolean(),
	require_approval: z.boolean(),
	min_count: z.number().int().nullable(),
	soak_minutes: z.number().int().nullable(),
	cost_delta_threshold: z.number().nullable(),
});
/** GET /api/cli/projects/:id/protection result. */
export const cliProtectionResponse = z.object({
	rules: z.array(protectionRuleWire),
});

/**
 * GET/PATCH /api/cli/projects/:id/settings result — the project's own switches (`alethia project
 * update`). `rescan_on_push` is the opt-in for a re-scan on push (GIT-G12); the trigger still refuses
 * a Hobby org or a project that is not git-managed, whatever it says. `pr_plan_environments` (#8483)
 * names the environments that get a candidate plan on a pull request; null is the default, every
 * environment the pull request changes. The other changed environments are skipped by the setting.
 */
export const cliProjectSwitchesResponse = z.object({
	project_id: z.string(),
	rescan_on_push: z.boolean(),
	pr_plan_environments: z.array(z.string()).nullable(),
});

/**
 * GET/POST /api/cli/projects/:id/settings/management result — where a project's design lives
 * (`alethia project update --manage-in`, #8485; lib/management-mode/switch.ts `ManagementState`).
 * `switch` is a ui → git switch still waiting on its pull request or its first sync; `last_sync` is a
 * git-managed project's last merge. `cancelled_pull_request` is present only on a cancel's answer.
 */
export const cliProjectManagementResponse = z.object({
	project_id: z.string(),
	mode: z.enum(["ui", "git"]),
	repository: z.string().nullable(),
	branch: z.string().nullable(),
	path: z.string().nullable(),
	last_synced_sha: z.string().nullable(),
	switch: z
		.object({
			status: z.enum([
				"opening_pull_request",
				"pull_request_not_opened",
				"awaiting_merge",
				"pull_request_closed",
				"syncing",
				"sync_not_started",
				"refused",
			]),
			pull_request_number: z.number().int().nullable(),
			reason: z.enum(["plans_change", "design_failed", "design_refused", "new_environment", "no_actor"]).nullable(),
		})
		.nullable(),
	last_sync: z
		.object({
			status: z.enum(["synced", "syncing", "failed"]),
			merge_sha: z.string(),
			pull_request_number: z.number().int(),
		})
		.nullable(),
	cancelled_pull_request: z
		.object({ outcome: z.enum(["closed", "none", "left_open"]), number: z.number().int().nullable() })
		.optional(),
});

/**
 * POST /api/cli/projects/:id/sync/retry result — the sync job a retry queued or found running
 * (`alethia project retry-sync`, #8485; lib/git/sync/retry.ts). `created` is false when an attempt
 * of that merge commit was already running; `attempt` is its number (0 is the merge's own sync).
 */
export const cliSyncRetryResponse = z.object({
	job_id: z.string(),
	created: z.boolean(),
	merge_sha: z.string(),
	pull_request_number: z.number().int(),
	attempt: z.number().int(),
});

/** One environment's latest cluster-alive probe state (mirrors ProbeState). */
export const probeStateWire = z.object({
	environment_id: z.string(),
	environment: z.string(),
	// null = never probed; true = reachable; false = unreachable.
	reachable: z.boolean().nullable(),
	message: z.string().nullable(),
	probed_at: isoNullable,
});
/** GET /api/cli/projects/:id/probes result — one page of the project's environments. */
export const cliProbesResponse = z.object({
	probes: z.array(probeStateWire),
	page: pageInfoSchema,
});

/**
 * The catalogue's update offer for one installed add-on (#6537) — `lib/addons/update-notice.ts`.
 * `pin-behind`: pinned below the catalogue. `gitops`: the apps repo decides the version, so the
 * catalogue's is stated. Never acted on by the server: the pin and the repo are the user's.
 */
const addonUpdateWire = z.object({
	kind: z.enum(["pin-behind", "gitops"]),
	catalog_version: z.string(),
	/** True when the catalogue's version is a security release. */
	security: z.boolean(),
	/** What the security release fixes; null when `security` is false. */
	security_summary: z.string().nullable(),
	advisory_url: z.string().nullable(),
});

/** One installed catalog add-on in an environment. */
export const addonWire = z.object({
	addon_id: z.string(),
	enabled: z.boolean(),
	mode: z.string(),
	/** The effective chart version: the pin, else the catalog default (null for an unknown id). */
	version: z.string().nullable(),
	/** Whether `version` is a user pin (true) or the catalog default (false). */
	version_pinned: z.boolean(),
	/** What the catalogue offers this install (#6537), or null when it follows the catalogue. */
	update: addonUpdateWire.nullable(),
	namespace: z.string().nullable(),
	status: z.string(),
	health: z.string().nullable(),
	sync: z.string().nullable(),
	last_synced_at: isoNullable,
	/** The stored NON-secret settings (#5528). Secret settings are omitted, never masked. */
	settings: z.record(z.string(), z.unknown()),
	/** The stored Advanced Helm-values override, or null when there is none. */
	values_yaml: z.string().nullable(),
	/** Names of the add-on's secret settings — names only, so `plan` can refuse one in a file. */
	secret_keys: z.array(z.string()),
});
/** GET /api/cli/projects/:id/addons result (installed catalog add-ons for one environment). */
export const cliAddonsResponse = z.object({
	environment: z.string(),
	addons: z.array(addonWire),
	page: pageInfoSchema,
});

/** One catalog add-on as `GET /api/cli/schema/addons` publishes it (#5528). */
export const addonCatalogEntryWire = z.object({
	id: z.string(),
	/** The catalog's default chart version. */
	version: z.string(),
	/** Names of the add-on's secret settings. */
	secret_keys: z.array(z.string()),
	/** What each non-secret setting is when nothing is stored for it. */
	defaults: z.record(z.string(), z.unknown()),
	/** Every setting key the add-on declares; null when they cannot be read ("could not check"). */
	settings: z.array(z.string()).nullable(),
});
/** GET /api/cli/schema/addons — the add-on catalog the CLI checks `alethia.yaml` against. */
export const cliAddonCatalogResponse = z.object({
	addons: z.array(addonCatalogEntryWire),
	chart_version: z.object({
		pattern: z.string(),
		max_length: z.number().int(),
		refusal: z.string(),
	}),
});

/** One attached BYO Helm chart in an environment (scan_report omitted — status only). */
export const byoChartWire = z.object({
	id: z.string(),
	repo_url: z.string(),
	chart_path: z.string(),
	ref: z.string(),
	namespace: z.string(),
	status: z.string(),
	health: z.string().nullable(),
	sync: z.string().nullable(),
	scan_status: z.string(),
	scanned_at: isoNullable,
});
/** POST .../byo-charts — the attached chart's resolved (slugified) id, so a caller can address it
 *  afterwards without guessing how the server normalised what they sent. */
export const cliByoChartAttachResponse = z.object({
	ok: z.literal(true),
	id: z.string(),
});

/** POST .../byo-iac/scan and .../byo-charts/scan — the queued scan job, so a caller can follow it
 *  with `alethia jobs logs -f`. */
export const cliByoScanResponse = z.object({
	ok: z.literal(true),
	job_id: z.string(),
});

/** GET /api/cli/projects/:id/byo-charts result. */
export const cliByoChartsResponse = z.object({
	environment: z.string(),
	charts: z.array(byoChartWire),
	page: pageInfoSchema,
});

/** The BYO-IaC source attached to an environment (scan_report omitted — status only). */
export const iacSourceWire = z.object({
	id: z.string(),
	environment: z.string(),
	name: z.string(),
	repo_url: z.string(),
	ref: z.string().nullable(),
	path: z.string(),
	commit_sha: z.string().nullable(),
	deployed_commit_sha: z.string().nullable(),
	enabled: z.boolean(),
	scan_status: z.string(),
	scanned_at: isoNullable,
	status: z.string(),
	status_message: z.string().nullable(),
});
/** GET /api/cli/projects/:id/byo-iac result. `source` is null when no IaC source is attached. */
export const cliIacSourceResponse = z.object({
	source: iacSourceWire.nullable(),
});

/** One environment promotion (source → target), as listed. */
export const promotionWire = z.object({
	id: z.string(),
	source: z.string(),
	target: z.string(),
	status: z.string(),
	error_message: z.string().nullable(),
	created_at: iso,
	completed_at: isoNullable,
});
/** GET /api/cli/projects/:id/promotions result. */
export const cliPromotionsResponse = z.object({
	promotions: z.array(promotionWire),
	page: pageInfoSchema,
});

/** One approval slot on a promotion. */
export const promotionApprovalWire = z.object({
	id: z.string(),
	status: z.string(),
	name: z.string().nullable(),
	required_role: z.string().nullable(),
	comment: z.string().nullable(),
	decided_at: isoNullable,
});
/**
 * GET /api/cli/projects/:id/promotions/:pid result — a promotion with its approval slots. The
 * per-gate evaluation detail and the full config diff stay console-only; the CLI shows status,
 * the approval tally, and the approval slots.
 */
export const cliPromotionResponse = z.object({
	promotion: z.object({
		id: z.string(),
		source: z.string(),
		target: z.string(),
		status: z.string(),
		initiator: z.string().nullable(),
		error_message: z.string().nullable(),
		approved: z.number().int(),
		required: z.number().int(),
		approvals: z.array(promotionApprovalWire),
		created_at: iso,
		completed_at: isoNullable,
	}),
});

/** One staged (pending) change on an environment's canvas. */
export const stagedChangeWire = z.object({
	component_type: z.string(),
	op: z.string(),
	component_id: z.string().nullable(),
	created_at: iso,
});
/** GET /api/cli/projects/:id/staged result. */
export const cliStagedChangesResponse = z.object({
	environment: z.string(),
	changes: z.array(stagedChangeWire),
	page: pageInfoSchema,
});

/**
 * POST /api/cli/projects/:id/changes/pull-request result — `alethia changes open-pr` (#8481). The
 * staged rows are rendered into the design file by a DESIGN_FILE job; when it ends, the pull request
 * is opened (or the open one updated) on `branch`. `state` is `rendering` while that job runs and
 * `opened` when the same staged state already opened its pull request, which `pull_request` then
 * names. A refusal is not this shape: it is a 404 or 409 with `{ error, code, hint }`, `code` being
 * one of CHANGE_PULL_REQUEST_REFUSALS (lib/git/change-pr/outcome.ts).
 */
export const cliChangePullRequestResponse = z.object({
	project_id: z.string(),
	job_id: z.string(),
	branch: z.string(),
	created: z.boolean(),
	state: z.enum(["rendering", "opened"]),
	pull_request: z
		.object({
			number: z.number().int().positive(),
			url: z.string(),
			conflict: z.enum(CHANGE_CONFLICT_STATUSES),
		})
		.nullable(),
});

/** One discovered network in a cloud identity's inventory. */
export const cloudNetworkWire = z.object({
	native_id: z.string(),
	name: z.string().nullable(),
	region: z.string().nullable(),
	provider: z.string(),
	cidr_block: z.string().nullable(),
	is_default: z.boolean(),
});
/** One discovered subnet in a cloud identity's inventory. */
export const cloudSubnetWire = z.object({
	native_id: z.string(),
	name: z.string().nullable(),
	region: z.string().nullable(),
	availability_zone: z.string().nullable(),
	cidr_block: z.string().nullable(),
	is_public: z.boolean(),
});
/** GET /api/cli/cloud-identities/:id/inventory result (discovered networking + regions). */
export const cliCloudInventoryResponse = z.object({
	networks: z.array(cloudNetworkWire),
	subnets: z.array(cloudSubnetWire),
	regions: z.array(z.string()),
});

/** GET /api/cli/org-settings result. null when the caller is in community (personal) mode. */
export const cliOrgSettingsResponse = z.object({
	settings: z
		.object({
			name: z.string(),
			slug: z.string(),
			description: z.string(),
			logo: z.string().nullable(),
			region: z.string(),
			default_env: z.string(),
			terraform_version: z.string(),
		})
		.nullable(),
});

/** One agent identity (a machine/agent persona), as read by the CLI. */
export const agentWire = z.object({
	id: z.string(),
	persona: z.string(),
	mission: z.string(),
	tool_scope: z.array(z.string()),
	memory_namespace: z.string(),
	project_id: z.string().nullable(),
	version: z.number().int(),
	created_at: iso,
	updated_at: iso,
});
/** GET /api/cli/agents result. */
export const cliAgentsResponse = z.object({ agents: z.array(agentWire) });
/** GET /api/cli/agents/:id result. */
export const cliAgentResponse = z.object({ agent: agentWire });

/** DELETE member/team/channel/alert result. */
export const cliOkResponse = z.object({ ok: z.literal(true) });
/**
 * DELETE /api/cli/grants/:id and DELETE /api/cli/roles/:id result: `{ ok: true }`, plus whether the
 * access removed is gone everywhere (`revoked`) or its removal is still being retried (`propagating`,
 * lib/authz/grant-revoke.ts).
 */
export const cliAccessRemovalResponse = z.object({
	ok: z.literal(true),
	state: z.enum(["revoked", "propagating"]),
});

/**
 * POST /api/cli/projects/:id/addons/bump (#6549): the GitOps add-on bump pull request, or why none
 * was opened. Mirrors Go `api.GitopsBumpResult`. `file`, `field` and `version` are always present:
 * they are the manual instruction a refusal falls back to.
 */
export const cliGitopsBumpResponse = z.object({
	status: z.enum(["open", "merged", "declined", "refused"]),
	created: z.boolean(),
	version: z.string(),
	file: z.string(),
	field: z.literal("spec.source.targetRevision"),
	number: z.number().int().positive().nullable(),
	url: z.string().url().nullable(),
	reason: z.string().nullable(),
	message: z.string().nullable(),
});

// --- Short-lived kubeconfig mint (#5250 decisions 1–8; seams #5280) ---
//
// The channel, end to end:
//
//   1. client → POST /api/cli/clusters/:id/kubeconfig            body cliKubeconfigMintRequest
//      (the CLI, or the console via WebCrypto, generated an ephemeral X25519 keypair and sends ONLY
//      the public key)                                           → 202 cliKubeconfigMintResponse
//   2. runner → GET  /api/jobs/:id/kubeconfig-mint               → runnerKubeconfigMintSpec
//   3. runner mints in-network, HPKE-seals the kubeconfigMintCredential JSON to the client key with
//      the AAD bound to (mint id, cluster id) — packages/core/kubeaccess/seal.go
//   4. runner → POST /api/jobs/:id/kubeconfig-mint               body runnerKubeconfigMintResult
//                                                                → cliOkResponse
//   5. client → GET  /api/cli/clusters/:id/kubeconfig/:mintId    → cliKubeconfigMintPollResponse
//      (`ready` is served ONCE: the row is deleted on that read), then opens `sealed` locally.
//
// The console holds ciphertext only (kubeconfig_mint_requests.sealed_result) and can open nothing.
// kubeconfigMintCredential is the PLAINTEXT inside the seal: it is part of this contract because the
// CLI and the browser decode it and the runner encodes it, but it never crosses the console in the
// clear and no console route may ever return or accept it.

/** A 32-byte X25519 public key, base64url without padding (43 chars). Public material. */
export const kubeconfigMintPublicKey = z
	.string()
	.length(KUBECONFIG_MINT_PUBLIC_KEY_B64URL_LENGTH)
	.regex(/^[A-Za-z0-9_-]+$/, "must be unpadded base64url");

/** Smallest possible sealed blob: 32-byte `enc` + 16-byte GCM tag + 1 byte, base64url (66 chars). */
const KUBECONFIG_MINT_SEALED_MIN_LENGTH = 66;

/** HPKE `enc || ciphertext`, base64url without padding. Ciphertext only — never a credential. */
export const kubeconfigMintSealed = z
	.string()
	.min(KUBECONFIG_MINT_SEALED_MIN_LENGTH)
	.max(KUBECONFIG_MINT_SEALED_MAX_LENGTH)
	.regex(/^[A-Za-z0-9_-]+$/, "must be unpadded base64url");

/** Non-secret failure reason the runner reports (and the poll returns). Bounded so a runner cannot
 *  park an arbitrary blob — e.g. a credential in an error string — in the row. */
export const kubeconfigMintFailureReason = z.string().min(1).max(500);

const mintTier = z.enum(kubeconfigMintTier.enumValues);
const mintShape = z.enum(kubeconfigMintShape.enumValues);
const mintTtl = z
	.number()
	.int()
	.min(KUBECONFIG_MINT_TTL_MIN_SECONDS)
	.max(KUBECONFIG_MINT_TTL_MAX_SECONDS);

/** POST /api/cli/clusters/:id/kubeconfig — the mint request body. `tier` defaults to read-only and
 *  `ttl_seconds` to 1h (max 8h); `shape` is the client's explicit choice — the route refuses `exec`
 *  where the cloud can only mint a static certificate (Hetzner, Alibaba; decision 4). Strict: an
 *  unknown key (say, a `server` or a `cluster_name`) is refused — the cluster's identity comes from
 *  the row and the cloud, never from the request (mint-bind, #5250 §2). */
export const cliKubeconfigMintRequest = z
	.object({
		tier: mintTier.default("readonly"),
		ttl_seconds: mintTtl.default(KUBECONFIG_MINT_TTL_DEFAULT_SECONDS),
		shape: mintShape,
		client_public_key: kubeconfigMintPublicKey,
	})
	.strict();

/** The queued mint as the request route returns it. `expires_at` ends the POLL window, not the
 *  credential (that is `ttl_seconds`, counted by the cloud from the moment the runner mints). */
export const kubeconfigMintWire = z.object({
	id: z.uuid(),
	cluster_id: z.uuid(),
	job_id: z.uuid(),
	tier: mintTier,
	shape: mintShape,
	ttl_seconds: mintTtl,
	status: z.literal("pending"),
	expires_at: iso,
});

/** POST /api/cli/clusters/:id/kubeconfig result (202). */
export const cliKubeconfigMintResponse = z.object({ mint: kubeconfigMintWire });

/** GET /api/cli/clusters/:id/kubeconfig/:mintId — one poll. `private_endpoint` is null until the
 *  runner has reported it, and true means reaching the API needs network access (VPN/bastion) the
 *  laptop may not have (decision 6). A `ready` answer is served once; the next poll is a 404. */
export const cliKubeconfigMintPollResponse = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("pending"),
		private_endpoint: z.boolean().nullable(),
		expires_at: iso,
	}),
	z.object({
		status: z.literal("ready"),
		private_endpoint: z.boolean(),
		sealed: kubeconfigMintSealed,
	}),
	z.object({
		status: z.literal("failed"),
		private_endpoint: z.boolean().nullable(),
		reason: kubeconfigMintFailureReason,
	}),
	z.object({
		status: z.literal("expired"),
		private_endpoint: z.boolean().nullable(),
	}),
]);

/** GET /api/jobs/:id/kubeconfig-mint (runner-authenticated) — what the MINT_KUBECONFIG job must
 *  mint and whom to seal it to. Served only to the runner that owns the executing job. Holds no
 *  secret: the client key is public, and the runner resolves the cluster's endpoint and identity
 *  itself (mint-bind). */
export const runnerKubeconfigMintSpec = z.object({
	mint_id: z.uuid(),
	cluster_id: z.uuid(),
	tier: mintTier,
	shape: mintShape,
	ttl_seconds: mintTtl,
	client_public_key: kubeconfigMintPublicKey,
});

/** POST /api/jobs/:id/kubeconfig-mint (runner-authenticated) — the ONE-SHOT result channel. This
 *  is the only path a mint result takes: never execution_metadata, job_logs or the job status post
 *  (#5250 decision 3). A `ready` post carries ciphertext only. Strict, so a plaintext field cannot
 *  ride along unnoticed. */
export const runnerKubeconfigMintResult = z.discriminatedUnion("status", [
	z
		.object({
			status: z.literal("ready"),
			mint_id: z.uuid(),
			sealed: kubeconfigMintSealed,
			private_endpoint: z.boolean(),
		})
		.strict(),
	z
		.object({
			status: z.literal("failed"),
			mint_id: z.uuid(),
			reason: kubeconfigMintFailureReason,
			private_endpoint: z.boolean().nullable(),
		})
		.strict(),
]);

/**
 * The PLAINTEXT inside `sealed` — what the runner seals and the client opens. NEVER a console wire
 * shape: no route may accept or return it. `exec` carries what an ExecCredential and the kubeconfig's
 * cluster stanza need (`alethia cluster token` caches it until `expires_at`); `static` carries a
 * complete kubeconfig with the credential embedded. `certificate_authority_data` is the standard
 * base64 the kubeconfig field takes.
 */
export const kubeconfigMintCredential = z.discriminatedUnion("shape", [
	z
		.object({
			shape: z.literal("exec"),
			tier: mintTier,
			server: z.url(),
			certificate_authority_data: z.base64(),
			token: z.string().min(1),
			expires_at: iso,
		})
		.strict(),
	z
		.object({
			shape: z.literal("static"),
			tier: mintTier,
			kubeconfig: z.string().min(1),
			expires_at: iso,
		})
		.strict(),
]);

/**
 * The kubeconfig_mint_requests insert, derived from the table (drizzle-zod) with the column refined
 * to the channel's own validators. The request route builds the row from a parsed
 * cliKubeconfigMintRequest plus the resolved cluster and actor; `sealed_result`, `failure_reason`,
 * `status` and `private_endpoint` are the runner's to write and are omitted here.
 */
export const kubeconfigMintRequestInsert = createInsertSchema(kubeconfigMintRequests, {
	client_public_key: kubeconfigMintPublicKey,
	ttl_seconds: mintTtl,
}).omit({
	id: true,
	sealed_result: true,
	failure_reason: true,
	status: true,
	private_endpoint: true,
	created_at: true,
});

export type CliKubeconfigMintRequest = z.infer<typeof cliKubeconfigMintRequest>;
export type CliKubeconfigMintPollResponse = z.infer<typeof cliKubeconfigMintPollResponse>;
export type RunnerKubeconfigMintSpec = z.infer<typeof runnerKubeconfigMintSpec>;
export type RunnerKubeconfigMintResult = z.infer<typeof runnerKubeconfigMintResult>;
export type KubeconfigMintCredential = z.infer<typeof kubeconfigMintCredential>;

/**
 * The registry of every CLI contract schema, keyed by a stable name. cliJson
 * callers reference these directly; the A2 codegen step enumerates this map to
 * emit one Go type per entry. Keep the keys in sync with the Go struct names.
 */
export const cliContract = {
	RunnersResponse: cliRunnersResponse,
	ByoChartAttachResponse: cliByoChartAttachResponse,
	ByoScanResponse: cliByoScanResponse,
	RunnerRegistrationResponse: cliRunnerRegistrationResponse,
	DesignApplyResponse: cliDesignApplyResponse,
	ClustersPageResponse: cliClustersPageResponse,
	ClusterDetailResponse: cliClusterDetailResponse,
	CloudIdentitiesResponse: cliCloudIdentitiesResponse,
	JobsPageResponse: cliJobsPageResponse,
	JobResponse: cliJobResponse,
	PageInfo: cliPageInfo,
	Job: jobWire,
	JobLogsResponse: cliJobLogsResponse,
	RepositoriesResponse: cliRepositoriesResponse,
	ProviderStatus: providerStatusWire,
	InitIdentity: initIdentityWire,
	ConnectIdentity: connectIdentityWire,
	DeployRunnerResponse: deployRunnerWire,
	LatestRelease: cliLatestReleaseWire,
	WhoAmI: whoamiWire,
	GitHubAppStatus: githubAppStatusWire,
	OrgsResponse: cliOrgsResponse,
	MembersResponse: cliMembersResponse,
	TeamsResponse: cliTeamsResponse,
	ChannelsResponse: cliChannelsResponse,
	ChannelResponse: cliChannelResponse,
	AlertRulesResponse: cliAlertRulesResponse,
	AlertRuleResponse: cliAlertRuleResponse,
	ActivityResponse: cliActivityResponse,
	RolesResponse: cliRolesResponse,
	RoleResponse: cliRoleResponse,
	GrantsResponse: cliGrantsResponse,
	GrantResponse: cliGrantResponse,
	SsoProvidersResponse: cliSsoProvidersResponse,
	SsoProviderResponse: cliSsoProviderResponse,
	BillingResponse: cliBillingResponse,
	UsageResponse: cliUsageResponse,
	FleetPoolsResponse: cliFleetPoolsResponse,
	FleetPoolResponse: cliFleetPoolResponse,
	ProjectResponse: cliProjectResponse,
	ProjectNodeShapeRequest: cliProjectNodeShapeRequest,
	EnvironmentsResponse: cliEnvironmentsResponse,
	EnvironmentResponse: cliEnvironmentResponse,
	DestroyTreeResponse: cliDestroyTreeResponse,
	ReleaseResponse: cliReleaseResponse,
	ProjectDeletePreviewResponse: cliProjectDeletePreviewResponse,
	ProjectDeleteResponse: cliProjectDeleteResponse,
	ComponentsResponse: cliComponentsResponse,
	ComponentResponse: cliComponentResponse,
	ComponentConflictResponse: cliComponentConflictResponse,
	DriftResponse: cliDriftResponse,
	CostResponse: cliCostResponse,
	ProtectionResponse: cliProtectionResponse,
	ProjectSwitchesResponse: cliProjectSwitchesResponse,
	ProjectManagementResponse: cliProjectManagementResponse,
	SyncRetryResponse: cliSyncRetryResponse,
	ProbesResponse: cliProbesResponse,
	AddonsResponse: cliAddonsResponse,
	AddonCatalogResponse: cliAddonCatalogResponse,
	ByoChartsResponse: cliByoChartsResponse,
	IacSourceResponse: cliIacSourceResponse,
	PromotionsResponse: cliPromotionsResponse,
	PromotionResponse: cliPromotionResponse,
	StagedChangesResponse: cliStagedChangesResponse,
	ChangePullRequestResponse: cliChangePullRequestResponse,
	CloudInventoryResponse: cliCloudInventoryResponse,
	OrgSettingsResponse: cliOrgSettingsResponse,
	AgentsResponse: cliAgentsResponse,
	AgentResponse: cliAgentResponse,
	ClassificationDimensionsResponse: cliClassificationDimensionsResponse,
	ClassificationAssignmentsResponse: cliClassificationAssignmentsResponse,
	KubeconfigMintRequest: cliKubeconfigMintRequest,
	KubeconfigMintResponse: cliKubeconfigMintResponse,
	KubeconfigMintPollResponse: cliKubeconfigMintPollResponse,
	RunnerKubeconfigMintSpec: runnerKubeconfigMintSpec,
	RunnerKubeconfigMintResult: runnerKubeconfigMintResult,
	KubeconfigMintCredential: kubeconfigMintCredential,
	// The identity-governance features (EDN-P0, #8649), each from its own module.
	...ssoPolicyCliContract,
	...groupMappingCliContract,
	...scimCliContract,
	...auditStreamCliContract,
	...signInPolicyCliContract,
	// Repository proposals (#8730).
	...proposalsCliContract,
	// The instance license (#8937).
	...licenseCliContract,
	// An organization's connections, read from the Connectors page's own read.
	...connectionsCliContract,
	// The organization's agent policy, read from the Settings › Agents page's own read.
	...agentPolicyCliContract,
} as const;

export type CliContract = typeof cliContract;

/**
 * The fixture file of each identity-governance entry in {@link cliContract}, from the same modules.
 * `scripts/gen-cli-fixtures.ts` spreads it into its own table, so a feature that adds an entry names
 * its fixture beside it instead of in the generator.
 */
export const identityCliFixtures = {
	...ssoPolicyCliFixtures,
	...groupMappingCliFixtures,
	...scimCliFixtures,
	...auditStreamCliFixtures,
	...signInPolicyCliFixtures,
	// The instance license (#8937) is not an identity feature, but names its fixtures the same way.
	...licenseCliFixtures,
	// Connections are not an identity feature either; same convention.
	...connectionsCliFixtures,
	// Nor is the agent policy; same convention.
	...agentPolicyCliFixtures,
};
