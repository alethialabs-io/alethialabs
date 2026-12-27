// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The beta catalogue as the routing map draws it (alerts final design §2): the signals a rule can
// route, in the page's groups and order, each with the emit key it matches, its severity and whether
// it is an alert, a notice or built in. Labels are the console catalogue's (`alerts.map.signal.<id>`),
// so this file holds no copy.
//
// Which keys open an alert is lib/alerts/signals.ts; a test holds the two in step, so a signal added
// there and not here (or the reverse) fails rather than silently missing from the map.

import type { Messages } from "@/i18n/messages";
import type { AlertSeverity } from "@/lib/db/schema/enums";
import { eventMatches, JOB_FAILURE_KEYS, USAGE_THRESHOLD_KEY } from "./catalog";
import { ALERTING_PAUSED_KEY, DESTINATION_FAILING_KEY, RULE_NOISY_KEY } from "./signals";

/** What a signal does when it matches: opens an alert, sends a notice, or is a built-in alert. */
export type MapSignalKind = "alert" | "notice" | "builtin";

/**
 * A signal's id: exactly the keys of `alerts.map.signal` (and `alerts.map.desc`, which has the same
 * keys), so a signal without its words fails type-checking rather than rendering a raw key.
 */
export type MapSignalId = keyof Messages["alerts"]["map"]["signal"];

/** One signal on the map. */
export interface MapSignal {
	/** Stable id, also the i18n key under `alerts.map.signal` and `alerts.map.desc`. */
	id: MapSignalId;
	/** The emit key a rule's pattern matches. */
	key: string;
	severity: AlertSeverity;
	kind: MapSignalKind;
	/** The plan that can route it; an Enterprise signal reaches nobody on Pro and has no `+`. */
	plan: "pro" | "enterprise";
	/** Whether it is about an environment (a rule's scope applies) or the organization (always matches). */
	scope: "env" | "org";
}

/** One group of the map's signal column. */
export interface MapGroup {
	/** Stable id, also the i18n key under `alerts.map.group`. */
	id: "deploys" | "approvals" | "clusters" | "access" | "usage" | "enterprise" | "alerting";
	/** The built-in group (Alerting itself), routed only by the built-in rule. */
	builtin: boolean;
	signals: readonly MapSignal[];
}

/** The signals about the organization rather than an environment: a rule's scope never narrows them. */
const ORG_SCOPED: ReadonlySet<MapSignalId> = new Set<MapSignalId>([
	"cloudConnectionFailing",
	"gitCredentialRejected",
	"runnerOffline",
	"usageThreshold",
	"auditStreamFailing",
	"destinationFailing",
	"ruleNoisy",
	"alertingPaused",
]);

const s = (
	id: MapSignalId,
	key: string,
	severity: AlertSeverity,
	kind: MapSignalKind = "alert",
	plan: MapSignal["plan"] = "pro",
): MapSignal => ({ id, key, severity, kind, plan, scope: ORG_SCOPED.has(id) ? "org" : "env" });

/** The map's groups, in the order the page lists them. */
export const MAP_GROUPS: readonly MapGroup[] = [
	{
		id: "deploys",
		builtin: false,
		signals: [
			s("deployFailed", JOB_FAILURE_KEYS.DEPLOY, "critical"),
			s("destroyFailed", JOB_FAILURE_KEYS.DESTROY, "critical"),
			s("planFailed", JOB_FAILURE_KEYS.PLAN, "warning"),
			s("orphanRisk", "system.project.orphan_risk", "critical"),
			s("waitingForRunner", "system.job.waiting_for_runner", "warning"),
			s("deploySucceeded", "system.job.succeeded", "info", "notice"),
		],
	},
	{
		id: "approvals",
		builtin: false,
		signals: [
			s("approvalWaiting", "system.approval.waiting", "warning"),
			s("promotionBlocked", "system.promotion.blocked", "warning"),
		],
	},
	{
		id: "clusters",
		builtin: false,
		signals: [
			s("driftDetected", "system.project.drift", "warning"),
			s("clusterUnreachable", "system.project.cluster_unreachable", "critical"),
			s("clusterMissing", "system.project.cluster_missing", "critical"),
			s("teardownGaveUp", "system.project.reap_gave_up", "critical"),
		],
	},
	{
		id: "access",
		builtin: false,
		signals: [
			s("cloudConnectionFailing", "system.cloud_connection.failing", "warning"),
			s("gitCredentialRejected", "system.connector.token_failed", "warning"),
			s("gitopsCredential", "system.gitops_credential.needs_attention", "warning"),
			s("runnerOffline", "system.runner.offline", "warning"),
		],
	},
	{ id: "usage", builtin: false, signals: [s("usageThreshold", USAGE_THRESHOLD_KEY, "warning")] },
	{
		id: "enterprise",
		builtin: false,
		signals: [s("auditStreamFailing", "system.audit_stream.state_changed", "warning", "alert", "enterprise")],
	},
	{
		id: "alerting",
		builtin: true,
		signals: [
			s("destinationFailing", DESTINATION_FAILING_KEY, "warning", "builtin"),
			s("ruleNoisy", RULE_NOISY_KEY, "warning", "builtin"),
			s("alertingPaused", ALERTING_PAUSED_KEY, "warning", "builtin"),
		],
	},
];

/** Every signal on the map, in order. */
export const MAP_SIGNALS: readonly MapSignal[] = MAP_GROUPS.flatMap((g) => g.signals);

/** The map signals a rule with these event patterns routes. */
export function signalsRoutedBy(patterns: readonly string[]): MapSignal[] {
	return MAP_SIGNALS.filter((sig) => sig.kind !== "builtin" && patterns.some((p) => eventMatches(p, sig.key)));
}
