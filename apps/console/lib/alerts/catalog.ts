// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The curated event catalog (dataroom/spec/mvp/25-alerting-notifications.md), modelled on the
// Claude alerts design: human-friendly events grouped into categories, each mapped to a
// real underlying emit KEY (or `*`-glob pattern) that a policy stores and emit matches.
// Keys are TEXT, not a DB enum, so the alertable surface grows with the product — no
// migration per event. Two key families under the hood:
//   authz.<resource>.<action>.<allowed|denied>  — every PDP decision (emitted from the
//                                                  single enforceDecision chokepoint)
//   system.<domain>.<event>                      — lifecycle events
//
// THE CATALOG LISTS ONLY WHAT FIRES. An event with no emitter is not listed: a customer could pick
// it and wait forever. Two groups are not a customer's at all and are kept out of what a customer is
// served ({@link catalogFor}): Platform health is Alethia's own operator paging, delivered only to the
// org named by ALETHIA_PLATFORM_ALERT_ORG_ID, and support cases are already in the bell and in email.
// Each removed key is also removed from existing rules by the migration that removed it, so a policy
// never stores a pattern the picker cannot show.
//
// `authz.*` keys are the security/governance half (advancedAlerting-gated).

import type { AlertSeverity } from "@/lib/db/schema/enums";

/** lucide icon names the UI resolves (data stays JSX-free). */
export type CategoryIcon =
	| "Boxes"
	| "ShieldCheck"
	| "KeyRound"
	| "Users"
	| "Fingerprint"
	| "CircleDollarSign"
	| "Cpu"
	| "LogIn";

export interface CatalogEvent {
	/** Stable display id (e.g. "deploy.failed"). */
	id: string;
	/** Underlying emit key/pattern a policy stores and emit matches. */
	key: string;
	label: string;
	/** The project's 3-tier severity — the category conveys the domain. */
	severity: AlertSeverity;
}

export interface CatalogCategory {
	id: string;
	label: string;
	icon: CategoryIcon;
	events: CatalogEvent[];
}

const ev = (id: string, key: string, label: string, severity: AlertSeverity): CatalogEvent => ({
	id,
	key,
	label,
	severity,
});

/** The emit keys of a failed lifecycle job, by job type (lib/alerts/job-failure.ts emits them). */
export const JOB_FAILURE_KEYS = {
	DEPLOY: "system.deploy.failed",
	DESTROY: "system.destroy.failed",
	PLAN: "system.plan.failed",
} as const;

/** The key of the included-usage threshold alert (lib/billing/ai-spend-alert.ts). */
export const USAGE_THRESHOLD_KEY = "system.usage.threshold";

/**
 * Raised by the tuple-repair worker (lib/authz/tuple-repair.ts) on the operator org when access changes
 * stay unenforced in the tuple store past the alert age, or are parked after repeated failures. It is
 * the operator's copy of the per-organization alert, which only organizations with advanced alerting
 * see.
 */
export const AUTHZ_REPAIR_OVERDUE_EVENT = "system.platform.authz_repair_overdue";

/**
 * Raised on the operator org when an Activity-log event could not be written (lib/events/lost-write.ts,
 * #10688): the record is missing a row, so a person must look at the log store. Latched per process.
 */
export const ACTIVITY_WRITE_LOST_EVENT = "system.platform.activity_write_lost";

/** The events a customer organization can alert on. */
const CUSTOMER_CATEGORIES: CatalogCategory[] = [
	{
		id: "deploy",
		label: "Deploy & drift",
		icon: "Boxes",
		events: [
			ev("deploy.started", "system.job.started", "Deploy started", "info"),
			ev("deploy.succeeded", "system.job.succeeded", "Deploy succeeded", "info"),
			// One key per lifecycle job type. Probes, scans, drift checks and a pull request's candidate
			// plan raise none of these (lib/alerts/job-failure.ts).
			ev("deploy.failed", JOB_FAILURE_KEYS.DEPLOY, "Deploy failed", "critical"),
			ev("destroy.failed", JOB_FAILURE_KEYS.DESTROY, "Destroy failed", "critical"),
			ev("plan.failed", JOB_FAILURE_KEYS.PLAN, "Plan failed", "warning"),
			ev("job.cancelled", "system.job.cancelled", "Job cancelled", "warning"),
			ev("orphan.risk", "system.project.orphan_risk", "Possible orphaned resources", "critical"),
			ev("destroy.requested", "system.job.destroy_requested", "Destroy requested", "warning"),
			ev("destroy.completed", "system.project.destroyed", "Destroy completed", "warning"),
			ev("reap.gave_up", "system.project.reap_gave_up", "Auto-teardown gave up", "critical"),
			// A drift scan or probe newly found the cluster deleted outside Alethia (#6736). Raised
			// once per finding (lib/clusters/missing.ts); nothing changes the environment's status.
			ev("cluster.missing", "system.project.cluster_missing", "Cluster missing", "critical"),
			ev("cluster.unreachable", "system.project.cluster_unreachable", "Cluster unreachable", "critical"),
			ev("status.conflict", "system.project.status_conflict", "Environment status conflict", "warning"),
		],
	},
	{
		id: "policy",
		label: "Policy (PDP)",
		icon: "ShieldCheck",
		events: [
			ev("policy.denied", "authz.*.*.denied", "Action denied", "warning"),
			ev("policy.sensitive", "authz.*.destroy.allowed", "Sensitive action allowed", "warning"),
			ev("policy.rule_changed", "authz.role.edit", "Role permissions changed", "warning"),
		],
	},
	{
		id: "access",
		label: "Access & roles (RBAC)",
		icon: "KeyRound",
		events: [
			ev("access.granted", "authz.grant.assign", "Grant added", "info"),
			ev("access.revoked", "authz.grant.revoke", "Grant revoked", "warning"),
			ev("role.created", "authz.role.create", "Role created", "info"),
			ev("role.changed", "authz.role.edit", "Role permissions changed", "warning"),
			ev("role.deleted", "authz.role.delete", "Role deleted", "warning"),
			ev("sso.changed", "authz.sso.edit", "SSO provider updated", "warning"),
			ev("sso.deleted", "authz.sso.delete", "SSO provider removed", "warning"),
			ev("sso.domain_verified", "authz.sso.domain_verified", "SSO domain verified", "info"),
		],
	},
	{
		id: "members",
		label: "Members",
		icon: "Users",
		events: [
			ev("member.invited", "system.member.invited", "Member invited", "info"),
			ev("member.joined", "system.member.joined", "Member joined", "info"),
			ev("member.removed", "system.member.removed", "Member removed", "warning"),
		],
	},
	{
		id: "identity",
		label: "Cloud identities",
		icon: "Fingerprint",
		events: [
			ev("identity.connected", "system.identity.connected", "Identity connected", "info"),
			ev("identity.revoked", "system.identity.revoked", "Identity revoked", "warning"),
			// Raised when a git credential is REJECTED at use (lib/connectors/health.ts); nothing
			// predicts an expiry, so the label says what is detected.
			ev("credential.rejected", "system.connector.token_failed", "Git credential rejected", "warning"),
		],
	},
	{
		id: "usage",
		label: "Usage",
		icon: "CircleDollarSign",
		events: [
			// The organization's included AI credits for the week crossed 80% or 100%
			// (lib/billing/ai-spend-alert.ts). Delivered once per threshold per week.
			ev("usage.threshold", USAGE_THRESHOLD_KEY, "Included AI credits threshold crossed", "warning"),
		],
	},
	{
		id: "workers",
		label: "Workers & runners",
		icon: "Cpu",
		events: [ev("runner.offline", "system.runner.offline", "Runner offline", "warning")],
	},
	{
		id: "auth",
		label: "Authentication",
		icon: "LogIn",
		events: [
			// Enforced single sign-on (EDN-E5): an owner switching it on or off
			// (app/server/actions/sso-enforcement.ts), and an owner entering by email code while it is
			// on (ee/src/enforced-sso/owner-bypass.ts), raised once per session.
			ev("sso.enforcement_on", "system.sso.enforcement_on", "Single sign-on enforced", "warning"),
			ev("sso.enforcement_off", "system.sso.enforcement_off", "Single sign-on no longer enforced", "warning"),
			ev("sso.owner_bypass", "system.sso.owner_bypass", "Owner entered without single sign-on", "warning"),
		],
	},
	{
		id: "audit_stream",
		label: "Audit-log streaming",
		icon: "ShieldCheck",
		events: [
			// A destination moved between active, failing and invalid (ee/src/audit-stream/worker.ts, EDN-E8;
			// the console labels `invalid` "Stopped"). The emit carries its own severity — info on recovery,
			// warning on failing, critical on invalid — so this one names the middle of that range.
			ev(
				"audit_stream.state_changed",
				"system.audit_stream.state_changed",
				"Audit-log stream state changed",
				"warning",
			),
		],
	},
];

/** Alethia's own operator paging. Served only to the operator org (see {@link catalogFor}). */
const OPERATOR_CATEGORIES: CatalogCategory[] = [
	{
		id: "platform",
		label: "Platform health",
		icon: "Cpu",
		events: [
			// Raised by the loop supervisor (lib/observability/heartbeats.ts) when a background loop
			// stops succeeding within N× its interval; recovered clears it. Routed to the operator org
			// via ALETHIA_PLATFORM_ALERT_ORG_ID. Throttled to one per degraded episode.
			ev("platform.loop_degraded", "system.platform.loop_degraded", "Background loop degraded", "critical"),
			ev("platform.loop_recovered", "system.platform.loop_recovered", "Background loop recovered", "info"),
			// Raised by the purchase flow (lib/billing/payment-alert.ts) when a subscription it cancelled, or
			// tried to, is not proven settled: a refund that failed, a payment still processing after the
			// cancel, payments it could not read or recognise, an invoice it could not void, or a cancel it
			// could not confirm. That purchase is refused; nothing records it for the next one, so this alert
			// is what a person acts on. Routed the same way.
			ev("platform.payment_needs_support", "system.platform.payment_needs_support", "Customer payment needs manual review", "critical"),
			// Raised by the abuse ceilings (lib/abuse/platform-alert.ts, REL-L11): a cost guard whose count
			// query failed and admitted the request anyway (the free job quota, the free AI pool), and the
			// free AI pool reaching its global daily ceiling. Routed the same way, latched per process.
			ev("platform.cost_guard_failed_open", "system.platform.cost_guard_failed_open", "Cost guard failed open", "critical"),
			ev("platform.free_ai_paused", "system.platform.free_ai_paused", "Free AI paused at its daily ceiling", "warning"),
			// Raised by the job claim (app/api/jobs/claim/route.ts) when a MANAGED runner is refused a job for a
			// capability it lacks: the managed pool is behind the console, and only Alethia can roll it.
			ev("platform.managed_runner_outdated", "system.platform.managed_runner_outdated", "Managed runner refused a job it cannot run", "critical"),
			// Raised by the tuple-repair worker (lib/authz/tuple-repair.ts): access changes not enforced in
			// the tuple store after 15 minutes, or parked after repeated failures, in any organization.
			ev("platform.authz_repair_overdue", AUTHZ_REPAIR_OVERDUE_EVENT, "Access changes not enforced in the tuple store", "critical"),
			// Raised by the Activity log's writers (lib/events/lost-write.ts) when an event could not be written:
			// the team record is missing a row. Counted on alethia.activity.write_lost too; latched per process.
			ev("platform.activity_write_lost", ACTIVITY_WRITE_LOST_EVENT, "Activity log write lost", "critical"),
		],
	},
];

/** Every category, the operator's included: the platform-paging setup script derives its rules from this. */
export const CATEGORIES: CatalogCategory[] = [...CUSTOMER_CATEGORIES, ...OPERATOR_CATEGORIES];

/**
 * The catalog an organization's policy editor is served: the customer events, plus Platform health
 * only for the operator org (ALETHIA_PLATFORM_ALERT_ORG_ID), the one org those events are routed to.
 */
export function catalogFor(orgId: string): CatalogCategory[] {
	const operatorOrg = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
	return operatorOrg && orgId === operatorOrg ? CATEGORIES : CUSTOMER_CATEGORIES;
}

export const ALL_EVENTS: CatalogEvent[] = CATEGORIES.flatMap((c) => c.events);
const KEY_LABEL = new Map(ALL_EVENTS.map((e) => [e.key, e.label]));

/**
 * Builds the concrete key for a PDP decision (the enforceDecision seam). Takes plain strings
 * because the advanced alerting port (`AlertCatalog.decisionKey` in @alethia/enterprise-api) names
 * a decision's resource and action as strings; core callers pass a `Resource` and an `Action`.
 */
export function authzEventKey(
	resource: string,
	action: string,
	allowed: boolean,
): string {
	return `authz.${resource}.${action}.${allowed ? "allowed" : "denied"}`;
}

/** Security keys (PDP-sourced) are the open-core gate; system keys are free. */
export function isSecurityKey(key: string): boolean {
	return key.startsWith("authz.");
}

/**
 * Matches an event `key` against a policy `pattern`. `*` matches exactly one segment;
 * a trailing `*` matches the remainder (`authz.*` = every authz key, `authz.*.*.denied`
 * = any denial, `system.job.*` = both job outcomes). Exact patterns match only that key.
 */
export function eventMatches(pattern: string, key: string): boolean {
	const p = pattern.split(".");
	const k = key.split(".");
	for (let i = 0; i < p.length; i++) {
		if (p[i] === "*" && i === p.length - 1) return true; // trailing * = rest
		if (i >= k.length) return false;
		if (p[i] === "*") continue; // single-segment wildcard
		if (p[i] !== k[i]) return false;
	}
	return p.length === k.length;
}

/** Friendly label for a concrete key (delivery rows, email subject). */
export function labelForKey(key: string): string {
	const known = KEY_LABEL.get(key);
	if (known) return known;
	const [ns, resource, action, outcome] = key.split(".");
	if (ns === "authz" && resource && action) {
		return `${resource} · ${action}${outcome === "denied" ? " denied" : outcome === "allowed" ? " allowed" : ""}`;
	}
	return key;
}
