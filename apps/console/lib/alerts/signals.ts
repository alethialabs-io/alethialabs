// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which events open an alert, which are notices, and how an event names the condition it reports.
//
// The beta catalogue has 17 alert signals, two built-in signals and one notice (the founder-approved
// catalogue, 2026-12-26). An ALERT SIGNAL opens or bumps one row of `alerts` per rule and condition
// (lib/alerts/lifecycle.ts), and is told to the rule's destinations. A NOTICE (Deploy succeeded) is
// told to the rules that ask for it and never opens an alert, so it never shows in Open now or the
// bell. Every other event a rule can still match (the Enterprise security pack, the operator's
// platform paging) is delivered as a message and opens no alert either: Open now lists the
// conditions a person acts on, not a feed.

import type { AlertEventContext } from "@/types/jsonb.types";
import { JOB_FAILURE_KEYS, USAGE_THRESHOLD_KEY } from "./catalog";

/** The built-in alert a destination raises when it stops delivering (lib/alerts/builtin.ts). */
export const DESTINATION_FAILING_KEY = "system.alerts.destination_failing";

/** The built-in alert a rule raises when it sends far more than usual (lib/alerts/rule-stats.ts). */
export const RULE_NOISY_KEY = "system.alerts.rule_noisy";

/**
 * The built-in alert an organization raises when its plan no longer includes alerting while rules
 * still match (alerts SPEC D5, lib/alerts/plan-gate.ts): sending stops, the rules are kept, and the
 * owners and admins are told once.
 */
export const ALERTING_PAUSED_KEY = "system.alerts.paused";

/** The emit keys of the signals that open an alert, with whether the condition ends on its own. */
export const ALERT_SIGNALS: ReadonlyMap<string, { selfResolving: boolean }> = new Map<
	string,
	{ selfResolving: boolean }
>([
	[JOB_FAILURE_KEYS.DEPLOY, { selfResolving: true }],
	[JOB_FAILURE_KEYS.DESTROY, { selfResolving: true }],
	[JOB_FAILURE_KEYS.PLAN, { selfResolving: true }],
	// An interrupted apply: event only, a person resolves it.
	["system.project.orphan_risk", { selfResolving: false }],
	["system.job.waiting_for_runner", { selfResolving: true }],
	["system.approval.waiting", { selfResolving: true }],
	["system.promotion.blocked", { selfResolving: true }],
	["system.project.drift", { selfResolving: true }],
	["system.project.cluster_unreachable", { selfResolving: true }],
	["system.project.cluster_missing", { selfResolving: true }],
	["system.project.reap_gave_up", { selfResolving: true }],
	["system.cloud_connection.failing", { selfResolving: true }],
	["system.connector.token_failed", { selfResolving: true }],
	["system.gitops_credential.needs_attention", { selfResolving: true }],
	["system.runner.offline", { selfResolving: true }],
	// Latched once per org, meter, period and threshold: event only.
	[USAGE_THRESHOLD_KEY, { selfResolving: false }],
	["system.audit_stream.state_changed", { selfResolving: true }],
	// Built in: the "Problems with alerting" rule, which nobody can edit or turn off.
	[DESTINATION_FAILING_KEY, { selfResolving: true }],
	[RULE_NOISY_KEY, { selfResolving: true }],
	[ALERTING_PAUSED_KEY, { selfResolving: true }],
]);

/** The notices: told to the rules that ask, never an alert. */
export const NOTICE_KEYS: ReadonlySet<string> = new Set(["system.job.succeeded"]);

/** Whether an event with this key opens (or bumps) an alert. */
export function opensAlert(eventKey: string): boolean {
	return ALERT_SIGNALS.has(eventKey);
}

/** Whether an event with this key is a notice. */
export function isNotice(eventKey: string): boolean {
	return NOTICE_KEYS.has(eventKey);
}

/**
 * The identity of the condition an event reports, within its signal. An emit site that knows its
 * condition sets `subject_key` (env:<id>, runner:<id>, approval:<id>, …) and that wins. Otherwise
 * the most specific id the context carries names it, so two events about the same environment
 * group onto one alert and events about two environments do not. An event that names nothing is
 * one org-wide condition.
 */
export function subjectKeyOf(context: AlertEventContext): string {
	if (context.subject_key) return context.subject_key;
	if (context.approval_id) return `approval:${context.approval_id}`;
	if (context.promotion_id) return `promotion:${context.promotion_id}`;
	if (context.runner_id) return `runner:${context.runner_id}`;
	if (context.connection_id) return `connection:${context.connection_id}`;
	if (context.cluster_id) return `cluster:${context.cluster_id}`;
	if (context.environment_id) return `env:${context.environment_id}`;
	if (context.resource_id) return `resource:${context.resource_id}`;
	if (context.job_id) return `job:${context.job_id}`;
	if (context.project_id) return `project:${context.project_id}`;
	if (context.connector_slug) return `connector:${context.connector_slug}`;
	return "org";
}
