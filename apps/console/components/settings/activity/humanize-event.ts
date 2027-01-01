// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Turns a raw Activity row into a natural-language line for the feed, plus the event
// taxonomy + matcher that back the event-type filter. Pure (no I/O / React): resource
// names are resolved through a caller-supplied lookup so this stays unit-friendly. The
// Activity log records every recorded action + denial, so the vocabulary here is the
// registry's (lib/authz/registry.ts) plus the ee/ resource types the org plugin writes
// (role / grant / team / member / invitation).

import type { ActivityRow } from "@/app/server/actions/activity";
import { isSystemActor, SYSTEM_ACTOR_LABEL } from "@/lib/authz/system-actor";
import { displayName } from "@/lib/user-display";
import type { GroupedFilterGroup } from "@repo/ui/grouped-filter-dialog";
import { OWNER_BYPASS_RESOURCE } from "@/lib/validations/sso-enforcement";
import type { ActivityDetails } from "@/types/jsonb.types";
import { formatMonthlyDelta } from "@repo/format";

/** A friendly singular noun for a resource type. */
const NOUNS: Record<string, string> = {
	org: "organization",
	project: "project",
	environment: "environment",
	runner: "runner",
	job: "job",
	fleet: "fleet pool",
	cloud_identity: "cloud account",
	connector: "connector",
	member: "member",
	invitation: "invitation",
	team: "team",
	role: "role",
	grant: "grant",
	billing: "billing",
	license: "license",
	alert: "alert",
	activity: "activity log",
	// The identity features (ee/src/{enforced-sso,group-mapping,scim,audit-stream,session-policy} and
	// the console actions that write their settings). tests/lib/alerts/identity-catalog.test.ts fails on
	// one of their rows whose resource type is not named here.
	session: "session",
	sso_provider: "SSO provider",
	sign_in_policy: "sign-in policy",
	org_sign_in_policy: "group-mapping settings",
	idp_group_mapping: "group mapping",
	idp_claim_group: "SSO group",
	scim_connection: "SCIM connection",
	audit_stream_destination: "audit-log stream",
	// Connector auto-pairing (lib/connectors/pairing-audit.ts).
	connector_pairing: "connector pairing",
	// GitLab and Bitbucket bot credentials (app/server/actions/git-bot-credentials.ts).
	git_bot_credential: "git bot credential",
};

/** Past-tense verb for the resource-scoped actions (allows). */
const PAST_VERB: Record<string, string> = {
	create: "created",
	edit: "updated",
	destroy: "deleted",
	deploy: "deployed",
	plan: "planned",
	view: "viewed",
	// Access-grant governance (recorded by grants.ts).
	assign: "assigned",
	revoke: "revoked",
	// The identity settings' writes (group mapping, SCIM).
	delete: "deleted",
	rotate: "rotated",
};

function noun(resourceType: string): string {
	return NOUNS[resourceType] ?? resourceType.replace(/_/g, " ");
}

/**
 * The identity features' own actions: a named predicate each, read before the generic verbs and for a
 * recorded refusal too (`sso_group_claim_missing` is written with `decision: false`).
 */
const IDENTITY_PREDICATES: Record<string, (row: ActivityRow, ctx: ActivityContext) => Predicate> = {
	// ee/src/enforced-sso/owner-bypass.ts: an owner entered by email code while SSO is enforced.
	sso_owner_bypass: () => ({ lead: "entered with an email code while", target: "single sign-on is enforced" }),
	// app/server/actions/evidence-exceptions.ts: a verification exception ended before its expiry.
	"verify_exception.created": (row, ctx) => ({ lead: "deployed with a verification exception:", target: resourcePhrase(row, ctx) }),
	"verify_exception.ended": (row, ctx) => ({ lead: "ended the verification exception on", target: resourcePhrase(row, ctx) }),
	"verify_exception.renewed": (row, ctx) => ({ lead: "renewed the verification exception on", target: resourcePhrase(row, ctx) }),
	"verify_exception.renewal_withdrawn": (row, ctx) => ({
		lead: "withdrew the renewal of the verification exception on",
		target: resourcePhrase(row, ctx),
	}),
	update_exception_policy: (row) => ({ lead: "changed how long a verification exception may last", target: row.reason ?? "" }),
	// app/server/actions/sso-enforcement.ts.
	sso_enforcement_on: () => ({ lead: "enforced", target: "single sign-on" }),
	sso_enforcement_off: () => ({ lead: "stopped enforcing", target: "single sign-on" }),
	// ee/src/group-mapping/claims.ts: the sign-in carried no group claim, so no group was mapped.
	sso_group_claim_missing: (row, ctx) => ({
		lead: "signed in without a group claim through",
		target: resourcePhrase(row, ctx),
	}),
	// lib/audit-stream/destinations.ts: a person's writes to a destination.
	"audit_stream.created": (row, ctx) => ({ lead: "created", target: resourcePhrase(row, ctx) }),
	"audit_stream.updated": (row, ctx) => ({ lead: "updated", target: resourcePhrase(row, ctx) }),
	"audit_stream.revalidated": (row, ctx) => ({ lead: "re-checked", target: resourcePhrase(row, ctx) }),
	"audit_stream.paused": (row, ctx) => ({ lead: "paused", target: resourcePhrase(row, ctx) }),
	"audit_stream.resumed": (row, ctx) => ({ lead: "resumed", target: resourcePhrase(row, ctx) }),
	"audit_stream.deleted": (row, ctx) => ({ lead: "deleted", target: resourcePhrase(row, ctx) }),
	// ee/src/audit-stream/worker.ts: the stream's own events, written as the system actor.
	"audit_stream.state_changed": (row, ctx) => ({ lead: "changed the state of", target: resourcePhrase(row, ctx) }),
	"audit_stream.gap": (row, ctx) => ({ lead: "recorded a possible gap in", target: resourcePhrase(row, ctx) }),
	// lib/connectors/pairing-audit.ts: a connect sheet's one-time pairing code, minted and redeemed. The
	// redeem is written as the person whose code it was; its detail line names the account delivered.
	"connector_pairing.minted": (row) => ({
		lead: "started automatic filling on the",
		target: row.resourceName ?? "connect sheet",
	}),
	"connector_pairing.redeemed": (row) => ({
		lead: "received cloud IDs from a setup script on the",
		target: row.resourceName ?? "connect sheet",
	}),
	// app/server/actions/git-bot-credentials.ts: a GitLab or Bitbucket bot credential saved or removed.
	"git_bot_credential.saved": (row, ctx) => ({
		lead: "saved the bot credential",
		target: row.resourceName ?? resourcePhrase(row, ctx),
	}),
	"git_bot_credential.removed": (row, ctx) => ({
		lead: "removed the bot credential",
		target: row.resourceName ?? resourcePhrase(row, ctx),
	}),
	// lib/deletion/organization-purge.ts: what a deleted organization's purge removed, counts only.
	"org.purge": (row, ctx) => ({ lead: "removed what was left of", target: resourcePhrase(row, ctx) }),
};

/**
 * The environment lifecycle and approval events (#10688, DECISIONS A-34): the real names, written after
 * the thing they say happened. Each row's recorded name is the environment's (the catalogue's
 * `{environment}`), so "created environment staging", "asked to deploy production", "checked drift on
 * production: in sync". A row with no recorded name falls back to the live lookup, then "an environment".
 */
const LIFECYCLE_PREDICATES: Record<string, (env: string) => Predicate> = {
	"environment.created": (env) => ({ lead: "created environment", target: env }),
	"plan.queued": (env) => ({ lead: "planned", target: env }),
	"plan.succeeded": (env) => ({ lead: "finished the plan of", target: env }),
	"plan.failed": (env) => ({ lead: "failed to plan", target: env }),
	"plan.cancelled": (env) => ({ lead: "stopped the plan of", target: env }),
	"deploy.requested": (env) => ({ lead: "asked to deploy", target: env }),
	"deploy.succeeded": (env) => ({ lead: "shipped", target: env }),
	"deploy.failed": (env) => ({ lead: "failed to deploy", target: env }),
	"deploy.cancelled": (env) => ({ lead: "stopped deploying", target: env }),
	"environment.destroy_requested": (env) => ({ lead: "asked to destroy environment", target: env }),
	"environment.destroyed": (env) => ({ lead: "destroyed environment", target: env }),
	"environment.destroy_failed": (env) => ({ lead: "failed to destroy environment", target: env }),
	"environment.destroy_cancelled": (env) => ({ lead: "stopped destroying environment", target: env }),
	"drift.checked": (env) => ({ lead: "checked drift on", target: `${env}: in sync` }),
	"drift.found": (env) => ({ lead: "found drift on", target: env }),
	"drift.failed": (env) => ({ lead: "could not check drift on", target: env }),
	"approval.requested": (env) => ({ lead: "asked a person to approve a change to", target: env }),
	"approval.approved": (env) => ({ lead: "approved a change to", target: env }),
	"approval.denied": (env) => ({ lead: "declined a change to", target: env }),
	"approval.expired": (env) => ({ lead: "let the approval of a change to expire on", target: env }),
	"promotion.approved": (env) => ({ lead: "approved the promotion to", target: env }),
	"promotion.rejected": (env) => ({ lead: "rejected the promotion to", target: env }),
};

/** The environment a lifecycle row names: its recorded name, else the live lookup, else "an environment". */
function environmentOf(row: ActivityRow, ctx: ActivityContext): string {
	return row.resourceName ?? (row.environmentId ? ctx.resolveName("environment", row.environmentId) : null) ?? "an environment";
}

/**
 * A plan reference as one detail line: the digest it is bound to and the monthly cost change — the
 * numbers an approval or a finished plan carries (never plan output). Null for a row with none.
 */
export function planDetail(details: ActivityDetails | null | undefined): string | null {
	if (!details || details.kind !== "plan") return null;
	const digest = details.plan_sha256;
	const parts = [`plan sha256 ${digest.slice(0, 4)}…${digest.slice(-4)}`];
	if (details.cost_delta_monthly !== null) parts.push(formatMonthlyDelta(details.cost_delta_monthly));
	return parts.join(" · ");
}

/**
 * The release's own actions (#6927, lib/deletion/release.ts). Both rows are written on the project
 * with the `project/environment` reference as their name, so the name is the target as it is.
 */
const RELEASE_PREDICATES: Record<string, (row: ActivityRow, ctx: ActivityContext) => Predicate> = {
	release: (row, ctx) => ({ lead: "released environment", target: row.resourceName ?? resourcePhrase(row, ctx) }),
	download_handover: (row, ctx) => ({
		lead: "downloaded the handover bundle of",
		target: row.resourceName ?? resourcePhrase(row, ctx),
	}),
};

/**
 * A release's record as its detail line: what was handed over, the bundle's digest, whether it ran
 * under an agent's approval, and the reason the person gave — the facts the design's Activity entry
 * names. Null for a row with no release details.
 */
export function releaseDetail(details: ActivityDetails | null | undefined): string | null {
	if (!details || details.kind !== "release") return null;
	const digest = details.bundle_sha256;
	return [
		`${details.resources} ${details.resources === 1 ? "resource" : "resources"} handed over`,
		`bundle sha256 ${digest.slice(0, 4)}…${digest.slice(-4)}`,
		details.approval_id ? "ran under an approval" : "released by a person, no approval",
		`reason: ${details.reason}`,
	].join(" · ");
}

/** Actions whose recorded reason is the row's evidence, shown as its detail line. */
const EVIDENCE_ACTIONS = new Set([
	"cluster_missing",
	"mark_destroyed",
	"sso_group_claim_missing",
	"audit_stream.state_changed",
	"audit_stream.gap",
	"connector_pairing.redeemed",
	"git_bot_credential.saved",
	"git_bot_credential.removed",
	"org.purge",
	// A declined approval's reason is the decider's own words, shown as data (#10688).
	"approval.denied",
]);

/**
 * Whether a row of `action` on `resourceType` reads as a sentence in the feed rather than the raw
 * action and type: the action has a named predicate or a past-tense verb, and the type a noun.
 */
export function hasFeedLabel(action: string, resourceType: string): boolean {
	return (
		(Object.hasOwn(IDENTITY_PREDICATES, action) ||
			Object.hasOwn(RELEASE_PREDICATES, action) ||
			Object.hasOwn(LIFECYCLE_PREDICATES, action) ||
			Object.hasOwn(PAST_VERB, action)) &&
		Object.hasOwn(NOUNS, resourceType)
	);
}

/** Context for resolving a resource id to a human name (projects/members/…). */
export interface ActivityContext {
	/** Friendly name for a `(resourceType, resourceId)`, or null when unknown. */
	resolveName: (resourceType: string, resourceId: string | null) => string | null;
}

/**
 * The noun phrase for a row's resource: "project my-api", "runner web", else "a project".
 *
 * The name RECORDED with the event wins (#6735): it is what the thing was called when it happened,
 * and it is the only name a deleted resource still has. The live lookup is for rows written before
 * names were recorded.
 */
function resourcePhrase(row: ActivityRow, ctx: ActivityContext): string {
	const n = noun(row.resourceType);
	const name = row.resourceName ?? ctx.resolveName(row.resourceType, row.resourceId);
	if (name) return `${n} ${name}`;
	return /^[aeiou]/.test(n) ? `an ${n}` : `a ${n}`;
}

/**
 * The denied action as a noun phrase ("was denied {…}"): "member management",
 * "an activity-log export", "deploying project my-api". Becomes the bold `target`.
 */
function deniedTarget(row: ActivityRow, ctx: ActivityContext): string {
	switch (row.action) {
		case "manage_members":
			return "member management";
		case "manage_identities":
			return "cloud-account management";
		case "manage_connectors":
			return "connector management";
		case "manage_billing":
			return "billing management";
		case "export_activity":
			return "an activity-log export";
		case "view_activity":
			return "viewing the activity log";
		case "view_alerts":
			return "viewing alerts";
		case "manage_alerts":
			return "alert management";
		case "respond_alerts":
			return "responding to alerts";
		case "test":
			return `testing ${resourcePhrase(row, ctx)}`;
		default:
			return `${row.action.replace(/_/g, " ")} ${resourcePhrase(row, ctx)}`;
	}
}

/** The split between the plain connective (`lead`) and the bold object (`target`). */
interface Predicate {
	lead: string;
	target: string | null;
}

/** The past-tense predicate for an allowed, recorded action, split lead + bold target. */
function pastPredicate(row: ActivityRow, ctx: ActivityContext): Predicate {
	// Member lifecycle (recorded by the ee org-plugin hooks; actor = the affected member).
	if (row.resourceType === "member") {
		switch (row.action) {
			case "join":
				return { lead: "joined", target: "the organization" };
			case "remove":
				return { lead: "was removed from", target: "the organization" };
			case "role_change":
				return { lead: "had their role changed", target: null };
		}
	}
	// A missing cluster (#6736): Alethia's own finding, and a person's ruling on it.
	if (row.action === "cluster_missing") {
		return { lead: "found the cluster deleted outside Alethia in", target: resourcePhrase(row, ctx) };
	}
	if (row.action === "mark_destroyed") {
		return { lead: "marked as destroyed", target: resourcePhrase(row, ctx) };
	}
	const release = Object.hasOwn(RELEASE_PREDICATES, row.action) ? RELEASE_PREDICATES[row.action] : undefined;
	if (release) return release(row, ctx);
	const verb = PAST_VERB[row.action];
	if (verb) return { lead: verb, target: resourcePhrase(row, ctx) };
	switch (row.action) {
		case "manage_members":
			return { lead: "updated", target: "member access" };
		case "manage_identities":
			return { lead: "updated", target: "cloud accounts" };
		case "manage_connectors":
			return { lead: "updated", target: "connectors" };
		case "manage_billing":
			return { lead: "updated", target: "billing" };
		// Recorded when a card is SAVED (billing.ts `confirmCardSaved`), never when the form opens (#6733).
		case "add_payment_method":
			return { lead: "added", target: "a payment method" };
		case "export_activity":
			return { lead: "exported", target: "the activity log" };
		case "view_activity":
			return { lead: "viewed", target: "the activity log" };
		case "view_alerts":
			return { lead: "viewed", target: "alert settings" };
		case "manage_alerts":
			return { lead: "updated", target: "alert settings" };
		case "respond_alerts":
			return { lead: "responded to", target: "alerts" };
		case "test":
			return { lead: "tested", target: resourcePhrase(row, ctx) };
		default:
			return { lead: row.action.replace(/_/g, " "), target: resourcePhrase(row, ctx) };
	}
}

export interface DescribedEvent {
	/** Who acted (bold) — name → username → email, else a short id. */
	actor: string;
	/** The plain connective between actor and target, e.g. "updated" / "was denied". */
	lead: string;
	/** The object of the action (bold), e.g. "alert settings" / "project my-api"; null if none. */
	target: string | null;
	denied: boolean;
	/** Secondary muted line: the actor email (when not already the label), or a deny reason. */
	detail: string | null;
	/** The structured record the action carries, as one line (a release's, {@link releaseDetail}); null when none. */
	record: string | null;
}

/** Describes one Activity row as a feed entry split into bold-able segments. */
export function describeEvent(row: ActivityRow, ctx: ActivityContext): DescribedEvent {
	const actor = isSystemActor(row.actorId)
		? SYSTEM_ACTOR_LABEL
		: displayName({
				name: row.actorName,
				email: row.actorEmail,
				username: row.actorUsername,
			}) || `${row.actorId.slice(0, 8)}…`;
	const denied = !row.decision;
	const identity = Object.hasOwn(IDENTITY_PREDICATES, row.action) ? IDENTITY_PREDICATES[row.action] : undefined;
	// A lifecycle or approval row is named by its event (#10688); older rows carry none and read as before.
	const lifecycleKey = row.event ?? row.action;
	const lifecycle = Object.hasOwn(LIFECYCLE_PREDICATES, lifecycleKey) ? LIFECYCLE_PREDICATES[lifecycleKey] : undefined;
	const { lead, target } = lifecycle && !denied
		? lifecycle(environmentOf(row, ctx))
		: identity
		? identity(row, ctx)
		: denied
			? { lead: "was denied", target: deniedTarget(row, ctx) }
			: pastPredicate(row, ctx);
	// The evidence a finding was recorded on is its detail line: a missing cluster and the ruling on it
	// (#6736), a sign-in without its group claim, an audit-log stream's state change or gap.
	const evidence = EVIDENCE_ACTIONS.has(row.action);
	const detail = denied || evidence
		? (row.reason ?? null)
		: row.actorEmail && row.actorEmail !== actor
			? row.actorEmail
			: null;
	// A release carries its record in `details` (#6927): what was handed over, and why.
	const record = denied ? null : (releaseDetail(row.details) ?? planDetail(row.details));
	return { actor, lead, target, denied, detail, record };
}

// ── Event-type taxonomy (filter) ────────────────────────────────────────────────

/** The `settings.activity` group and type keys the Event type dialog is built from, in display order. */
type GroupKey = "infrastructure" | "cloud" | "people" | "access" | "billing" | "alerts" | "activity" | "signIn";
type TypeKey =
	| "project"
	| "environment"
	| "runner"
	| "job"
	| "fleet"
	| "cloud_identity"
	| "connector"
	| "member"
	| "invitation"
	| "team"
	| "role"
	| "grant"
	| "org"
	| "billing"
	| "alert"
	| "activity"
	| "ownerBypass";

/** Each category and its resource types: the filter value, and the message key it is named by. */
const CATEGORIES: { key: GroupKey; types: [string, TypeKey][] }[] = [
	{
		key: "infrastructure",
		types: [
			["project", "project"],
			["environment", "environment"],
			["runner", "runner"],
			["job", "job"],
			["fleet", "fleet"],
		],
	},
	{
		key: "cloud",
		types: [
			["cloud_identity", "cloud_identity"],
			["connector", "connector"],
		],
	},
	{
		key: "people",
		types: [
			["member", "member"],
			["invitation", "invitation"],
			["team", "team"],
		],
	},
	{
		key: "access",
		types: [
			["role", "role"],
			["grant", "grant"],
			["org", "org"],
		],
	},
	{ key: "billing", types: [["billing", "billing"]] },
	{ key: "alerts", types: [["alert", "alert"]] },
	{ key: "activity", types: [["activity", "activity"]] },
	{ key: "signIn", types: [[OWNER_BYPASS_RESOURCE, "ownerBypass"]] },
];

/** The `settings.activity` translator the Event type dialog's labels come from. */
export type ActivityT = (key: `groups.${GroupKey | "result"}` | `types.${TypeKey}` | `result.${"allow" | "deny"}`) => string;

/** The Event type dialog's groups (resource-type categories, then the decision), named in the interface language. */
export function eventGroups(t: ActivityT): GroupedFilterGroup[] {
	return [
		...CATEGORIES.map((c) => ({
			label: t(`groups.${c.key}`),
			options: c.types.map(([value, key]) => ({ value: `type:${value}`, label: t(`types.${key}`) })),
		})),
		{
			label: t("groups.result"),
			options: [
				{ value: "result:allow", label: t("result.allow") },
				{ value: "result:deny", label: t("result.deny") },
			],
		},
	];
}
