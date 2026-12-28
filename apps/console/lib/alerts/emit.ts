// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ingest seam (dataroom/spec/mvp/25-alerting-notifications.md). `emitActionEvent` is called
// from the single PDP chokepoint (enforceDecision) for EVERY decision, so any action is
// alertable by config; system sources call `emitAlertEvent` with a `system.*` key.
// emitAlertEvent matches the org's enabled rules (cached) by event-key glob + field `match`,
// applies the per-rule throttle, fans out to bound channels as `pending` deliveries, and
// dispatches. Fire-and-forget — a notification failure can never fail a deploy or an authz
// decision.
//
// Security events (`authz.*` keys) are the advanced alerting capability, and this module does not
// deliver them on its own: they go through lib/alerts/security-events.ts to the enterprise
// module's advanced alerting port, which builds the alert of a PDP decision and decides the
// `advancedAlerting` entitlement (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md, #8028). With no
// enterprise module loaded, a security event raises no alert.

import { and, eq, gt, ne } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	alertDeliveries,
	alertRuleChannels,
	type AlertRule,
	type NewAlertDelivery,
} from "@/lib/db/schema";
import type { Action, Resource } from "@/lib/authz/registry";
import type { ResolvedScope } from "@/lib/authz/types";
import type { AlertEventContext } from "@/types/jsonb.types";
import { authzEventKey, eventMatches, isSecurityKey } from "./catalog";
import { dispatchDeliveries } from "./dispatch";
import { matchesRule, meetsSeverity } from "./events";
import { alertsPageLink, enrichContext } from "./context";
import { markNotified, openAlertIfAbsent, raiseAlert, resolveAlert, ruleKeyOf } from "./lifecycle";
import { reminderDue } from "./reminders";
import { getEnabledRules } from "./rule-cache";
import { isNotice, opensAlert, subjectKeyOf } from "./signals";
import { type AlertPipeline, emitDecisionAlert, emitSecurityEvent } from "./security-events";
import { alertingAllowed } from "./plan-gate";
import { log } from "@/lib/observability/log";

/** The org's enabled rules that an event with this key and context matches (cached rules). */
async function matchedRules(
	orgId: string,
	eventKey: string,
	context: AlertEventContext,
): Promise<AlertRule[]> {
	const rules = await getEnabledRules(orgId);
	if (rules.length === 0) return [];
	return rules.filter(
		(r) =>
			r.event_patterns.some((p) => eventMatches(p, eventKey)) &&
			matchesRule(r.match, context, context.severity ?? r.severity),
	);
}

/**
 * Whether an enabled rule of the org matches this event. Reads the cached rules only, so the
 * advanced alerting port asks it before it reads the org's entitlements.
 */
async function alertEventMatches(
	orgId: string,
	eventKey: string,
	context: AlertEventContext,
): Promise<boolean> {
	return (await matchedRules(orgId, eventKey, context)).length > 0;
}

/** How one emit is delivered, beyond the org's rules. */
export interface EmitOptions {
	/**
	 * A once-only identity for this event (for example `ai-credits:2026-12-24:0.8`). When set, each
	 * rule × destination delivers it AT MOST ONCE, ever — whatever the rule's throttle, and even when
	 * the same event is emitted concurrently from several instances: the delivery carries
	 * `latch_key = rule:channel:once`, which a unique index admits once.
	 */
	once?: string;
	/**
	 * The catch-up of rules just turned on (./catch-up.ts): only these rules are matched, and a rule
	 * that already has the condition open is left as it is — neither counted onto nor told again — so
	 * the catch-up is never an event to the rules that were already watching.
	 */
	catchUp?: { ruleIds: readonly string[] };
}

/**
 * Emits an event for an org against its configured rules. Returns the number of
 * deliveries created. No-op (and no insert) when no rule matches. A security (`authz.*`) event is
 * handed to the advanced alerting port (./security-events) and delivers only when the port does.
 */
export async function emitAlertEvent(
	orgId: string,
	eventKey: string,
	context: AlertEventContext,
	options: EmitOptions = {},
): Promise<number> {
	if (isSecurityKey(eventKey)) return emitSecurityEvent(orgId, eventKey, context, PIPELINE);
	return deliverAlertEvent(orgId, eventKey, context, options);
}

/**
 * The delivery half of the pipeline: matches the event against the org's enabled rules, applies
 * the throttle, writes one `pending` delivery per bound channel and dispatches them. It decides no
 * entitlement, and it is not exported: every core source reaches it through
 * {@link emitAlertEvent}, and a security event reaches it only as the `deliver` the advanced
 * alerting port is handed (./security-events), after the port has decided the org may have it.
 */
async function deliverAlertEvent(
	orgId: string,
	eventKey: string,
	emitted: AlertEventContext,
	options: EmitOptions = {},
): Promise<number> {
	// The environment's stage and project, which rules match on (./context.ts).
	const context = await enrichContext(emitted);
	const subject = subjectKeyOf(context);
	// An emit that says its condition has ENDED resolves the condition's alerts instead of raising
	// one (lib/alerts/lifecycle.ts) — whichever rules opened them, even one edited since.
	if (context.resolved && opensAlert(eventKey)) {
		return (await resolveAlert(orgId, eventKey, subject, "auto", context)).deliveries;
	}

	const only = options.catchUp ? new Set(options.catchUp.ruleIds) : null;
	const matched = (await matchedRules(orgId, eventKey, context)).filter((r) => !only || only.has(r.id));
	if (matched.length === 0) return 0;
	// A plan without alerting keeps its rules and sends nothing (./plan-gate.ts, SPEC D5). Asked only
	// once a rule matched, so an org with no rule for the event never reads its plan.
	if (!(await alertingAllowed(orgId))) return 0;

	const db = getServiceDb();
	const rows: NewAlertDelivery[] = [];

	for (const rule of matched) {
		const severity = context.severity ?? rule.severity;
		// A signal in the alert catalogue opens (or bumps) this rule's alert for the condition. A repeat
		// of an acknowledged or snoozed alert is counted and told to nobody; a NEW alert is always told.
		// A notice, and an event outside the catalogue, opens none and keeps the rule's throttle.
		let alertId: string | null = null;
		let fresh = false;
		if (opensAlert(eventKey) && options.catchUp) {
			const opened = await openAlertIfAbsent({
				orgId,
				ruleId: rule.id,
				ruleKey: ruleKeyOf(rule.id),
				signal: eventKey,
				subjectKey: subject,
				severity,
				context: { ...context, severity, subject_key: subject, caught_up: true },
			});
			if (!opened) continue;
			alertId = opened.id;
			fresh = true;
		} else if (opensAlert(eventKey)) {
			const raised = await raiseAlert({
				orgId,
				ruleId: rule.id,
				ruleKey: ruleKeyOf(rule.id),
				signal: eventKey,
				subjectKey: subject,
				severity,
				context: { ...context, severity, subject_key: subject },
			});
			if (!raised.notify) continue;
			// A repeat of an open alert is told only when the rule asks for reminders and the interval
			// has passed, or when nobody was told since it opened or woke (lib/alerts/reminders.ts).
			// What is told is decided here, so the throttle is not asked again.
			if (!raised.created && !reminderDue(rule.match, raised.alert.last_notified_at)) continue;
			alertId = raised.alert.id;
			fresh = true;
		}
		// A message about an alert links to it in the console unless the site linked somewhere itself.
		const link = context.link ?? (alertId ? await alertsPageLink(orgId, alertId) : undefined);
		const channels = await db
			.select({
				channel_id: alertRuleChannels.channel_id,
				min_severity: alertRuleChannels.min_severity,
			})
			.from(alertRuleChannels)
			.where(eq(alertRuleChannels.rule_id, rule.id));

		for (const { channel_id, min_severity } of channels) {
			// Per-channel routing floor: skip channels that only want higher severities.
			if (min_severity && !meetsSeverity(severity, min_severity)) continue;
			// A notice about an environment is sent at most once a minute per environment, whatever the
			// rule's throttle (alerts SPEC §6.8): its throttle key is the environment, not the subject.
			const notice = isNotice(eventKey);
			const dedupeKey =
				notice && context.environment_id
					? `${rule.id}:${channel_id}:${eventKey}:env:${context.environment_id}`
					: `${rule.id}:${channel_id}:${eventKey}:${subject}`;
			const windowSeconds = notice ? Math.max(rule.throttle_seconds, NOTICE_MIN_INTERVAL_SECONDS) : rule.throttle_seconds;
			// A once-only event is held back by its latch (the insert below), not by the throttle.
			const latchKey = options.once ? `${rule.id}:${channel_id}:${options.once}` : null;
			if (!latchKey && !fresh && (await isThrottled(windowSeconds, dedupeKey))) continue;
			rows.push({
				org_id: orgId,
				rule_id: rule.id,
				channel_id,
				alert_id: alertId,
				event_key: eventKey,
				dedupe_key: dedupeKey,
				latch_key: latchKey,
				context: alertId
					? { ...context, severity, subject_key: subject, alert_id: alertId, ...(link ? { link } : {}) }
					: { ...context, severity },
				status: "pending",
			});
		}
	}
	if (rows.length === 0) return 0;

	// A row whose latch key already exists conflicts on idx_alert_deliveries_latch and is skipped, so
	// only the deliveries actually written are dispatched.
	const insert = db.insert(alertDeliveries).values(rows);
	const inserted = rows.some((r) => r.latch_key)
		? await insert.onConflictDoNothing().returning()
		: await insert.returning();
	if (inserted.length === 0) return 0;
	const told = [...new Set(inserted.flatMap((d) => (d.alert_id ? [d.alert_id] : [])))];
	if (told.length > 0) await markNotified(told);
	void dispatchDeliveries(inserted);
	return inserted.length;
}

/** The two halves of this pipeline the security path hands the advanced alerting port. */
const PIPELINE: AlertPipeline = { matches: alertEventMatches, deliver: deliverAlertEvent };

/** The least time between two notices of one rule, destination and environment. */
const NOTICE_MIN_INTERVAL_SECONDS = 60;

/** True if a non-dead delivery with this dedupe_key exists inside the last `windowSeconds`. */
async function isThrottled(windowSeconds: number, dedupeKey: string): Promise<boolean> {
	if (windowSeconds <= 0) return false;
	const since = new Date(Date.now() - windowSeconds * 1000);
	const [recent] = await getServiceDb()
		.select({ id: alertDeliveries.id })
		.from(alertDeliveries)
		.where(
			and(
				eq(alertDeliveries.dedupe_key, dedupeKey),
				ne(alertDeliveries.status, "dead"),
				gt(alertDeliveries.created_at, since),
			),
		)
		.limit(1);
	return Boolean(recent);
}

/** Fire-and-forget wrapper for hot paths; never throws into the caller. */
export function emitAlertEventSafe(
	orgId: string,
	eventKey: string,
	context: AlertEventContext,
	options: EmitOptions = {},
): void {
	void emitAlertEvent(orgId, eventKey, context, options).catch((err) =>
		log.error(`[alerts] emit failed (${eventKey})`, { event_key: eventKey, err }),
	);
}

/**
 * Raises the security alert of a PDP decision — the universal action seam (enforceDecision).
 * Fire-and-forget. The alert is built and gated by the advanced alerting port
 * (./security-events); cheap when the org has no rule for the event (cached rules, no entitlement
 * read).
 */
export function emitActionEvent(
	actor: ResolvedScope,
	action: Action,
	resource: { type: Resource; id?: string },
	allowed: boolean,
): void {
	void emitDecisionAlert(actor, action, resource, allowed, PIPELINE).catch((err) => {
		const key = authzEventKey(resource.type, action, allowed);
		log.error(`[alerts] emit failed (${key})`, { event_key: key, err });
	});
}
