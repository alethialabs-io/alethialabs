// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The alert lifecycle (design: management/design/alerts-final-2026-12-26, data model §6.1–2).
//
//   open ──ack──▶ acknowledged ──────────────┐
//    │  ◀─wake── snoozed ◀──snooze── (open)   ├──▶ resolved
//    └────────────────────────────────────────┘
//
// A matched event opens one alert per rule and condition (org, rule, signal, subject key), or bumps
// the one already unresolved: the partial unique index `idx_alerts_open_condition` admits a single
// unresolved row per condition, and the upsert below converges concurrent emits on it. A repeat of
// an acknowledged alert is counted and told to nobody; a repeat of a snoozed alert whose time is up
// wakes it. The condition ending resolves it ({@link resolveAlert}, reason `auto` or `expired`), and
// so do a person ({@link resolveAlertByPerson}) and a change to its rule
// ({@link resolveAlertsForRule}). Resolving tells on-call destinations always, so their incident
// closes, and the rule's other destinations only when the rule asks (`notify_on_resolve`).
//
// Every function here uses the service database and takes the org explicitly: the callers are emit
// sites (no session) and server actions that have already authorized the person (the `alert`
// resource in the PDP). Each write names its org in the predicate, so an id from another org matches
// nothing.

import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	type Alert,
	alertChannels,
	alertDeliveries,
	alertRuleChannels,
	alertRules,
	alerts,
	type NewAlertDelivery,
} from "@/lib/db/schema";
import type { AlertChannelType, AlertSeverity } from "@/lib/db/schema/enums";
import { log } from "@/lib/observability/log";
import type { AlertEventContext, AlertResolvedReason } from "@/types/jsonb.types";
import { dispatchDeliveries } from "./dispatch";
import { DESTINATION_FAILING_KEY } from "./signals";

/** The destination types told about every resolve, whatever the rule says: their incident must close. */
export const ALWAYS_TOLD_ON_RESOLVE: ReadonlySet<AlertChannelType> = new Set<AlertChannelType>(["pagerduty", "incident_io"]);

/** How long a resolved alert is kept. */
export const ALERT_RETENTION_DAYS = 90;

/** The `rule_key` of an alert opened by a stored rule. */
export function ruleKeyOf(ruleId: string): string {
	return ruleId;
}

/** The `rule_key` of an alert opened by a built-in rule, which has no alert_rules row. */
export function builtinRuleKey(name: string): string {
	return `builtin:${name}`;
}

/** One event raised against one rule. */
export interface RaiseInput {
	orgId: string;
	/** The stored rule, or null for a built-in rule. */
	ruleId: string | null;
	ruleKey: string;
	signal: string;
	subjectKey: string;
	severity: AlertSeverity;
	context: AlertEventContext;
}

/** What raising an event did to its alert. */
export interface RaisedAlert {
	alert: Alert;
	/** True when this event opened the alert; false when it bumped an unresolved one. */
	created: boolean;
	/**
	 * Whether the rule's destinations may be told about this event: the alert is open (new, still
	 * open, or a snooze that just ran out). An acknowledged or snoozed alert counts the repeat and
	 * tells nobody. Whether an open alert's repeat is told is the rule's `repeat`
	 * (lib/alerts/reminders.ts, reminderDue).
	 */
	notify: boolean;
}

/**
 * Opens the alert for this condition, or bumps the unresolved one: one more event, the latest
 * context and severity, and a snooze whose time is up returns to `open`. Concurrent raises of one
 * condition converge on one row (the conflict target is the partial unique index).
 */
export async function raiseAlert(input: RaiseInput): Promise<RaisedAlert> {
	const now = new Date();
	const [row] = await getServiceDb()
		.insert(alerts)
		.values({
			org_id: input.orgId,
			rule_id: input.ruleId,
			rule_key: input.ruleKey,
			signal: input.signal,
			subject_key: input.subjectKey,
			project_id: input.context.project_id ?? null,
			environment_id: input.context.environment_id ?? null,
			severity: input.severity,
			status: "open",
			title: input.context.title,
			context: input.context,
			first_at: now,
			last_at: now,
		})
		.onConflictDoUpdate({
			target: [alerts.org_id, alerts.rule_key, alerts.signal, alerts.subject_key],
			targetWhere: sql`status <> 'resolved'`,
			set: {
				events: sql`${alerts.events} + 1`,
				last_at: now,
				severity: sql`excluded.severity`,
				title: sql`excluded.title`,
				context: sql`excluded.context`,
				project_id: sql`coalesce(excluded.project_id, ${alerts.project_id})`,
				environment_id: sql`coalesce(excluded.environment_id, ${alerts.environment_id})`,
				status: sql`CASE WHEN ${alerts.status} = 'snoozed' AND ${alerts.snoozed_until} <= now()
					THEN 'open'::alert_status ELSE ${alerts.status} END`,
				snoozed_until: sql`CASE WHEN ${alerts.status} = 'snoozed' AND ${alerts.snoozed_until} <= now()
					THEN NULL ELSE ${alerts.snoozed_until} END`,
				// A snooze that ran out is told again (lib/alerts/reminders.ts reads a null as "nobody
				// told since it came back").
				last_notified_at: sql`CASE WHEN ${alerts.status} = 'snoozed' AND ${alerts.snoozed_until} <= now()
					THEN NULL ELSE ${alerts.last_notified_at} END`,
				updated_at: now,
			},
		})
		.returning();
	return { alert: row, created: row.events === 1, notify: row.status === "open" };
}

/**
 * Opens the alert for this condition only if none is unresolved; returns null when one is. The
 * catch-up of a rule just turned on (./catch-up.ts) uses it: a condition the rule already has open is
 * not an event, so it must not be counted onto that alert or told again.
 */
export async function openAlertIfAbsent(input: RaiseInput): Promise<Alert | null> {
	const now = new Date();
	const [row] = await getServiceDb()
		.insert(alerts)
		.values({
			org_id: input.orgId,
			rule_id: input.ruleId,
			rule_key: input.ruleKey,
			signal: input.signal,
			subject_key: input.subjectKey,
			project_id: input.context.project_id ?? null,
			environment_id: input.context.environment_id ?? null,
			severity: input.severity,
			status: "open",
			title: input.context.title,
			context: input.context,
			first_at: now,
			last_at: now,
		})
		.onConflictDoNothing({
			target: [alerts.org_id, alerts.rule_key, alerts.signal, alerts.subject_key],
			where: sql`status <> 'resolved'`,
		})
		.returning();
	return row ?? null;
}

/** Records that an alert's destinations were told (the opening send, a reminder, a wake-up). */
export async function markNotified(alertIds: readonly string[]): Promise<void> {
	if (alertIds.length === 0) return;
	await getServiceDb()
		.update(alerts)
		.set({ last_notified_at: new Date() })
		.where(inArray(alerts.id, [...alertIds]));
}

/** What resolving a condition did. */
export interface ResolveOutcome {
	/** The alerts that were unresolved and are now resolved (one per rule that had opened one). */
	resolved: Alert[];
	/** The deliveries written to tell destinations about it. */
	deliveries: number;
}

/**
 * Resolves every unresolved alert of this condition, whichever rule opened it: the counterpart each
 * self-resolving emit site calls when its condition ends. `expired` is the approval that ran out
 * unanswered; it is told like any other resolve. Never throws into the caller (an emit site must
 * not fail because alerting did): a failure is logged and reported as nothing resolved.
 */
export async function resolveAlert(
	orgId: string,
	signal: string,
	subjectKey: string,
	reason: Extract<AlertResolvedReason, "auto" | "expired"> = "auto",
	context: Partial<AlertEventContext> = {},
): Promise<ResolveOutcome> {
	try {
		const resolved = await getServiceDb()
			.update(alerts)
			.set({ status: "resolved", resolved_at: new Date(), resolved_reason: reason, updated_at: new Date() })
			.where(
				and(
					eq(alerts.org_id, orgId),
					eq(alerts.signal, signal),
					eq(alerts.subject_key, subjectKey),
					ne(alerts.status, "resolved"),
				),
			)
			.returning();
		const deliveries = await tellResolved(resolved, context);
		return { resolved, deliveries };
	} catch (err) {
		log.error(`[alerts] resolve failed (${signal})`, { event_key: signal, err });
		return { resolved: [], deliveries: 0 };
	}
}

/** Fire-and-forget {@link resolveAlert} for hot paths. */
export function resolveAlertSafe(
	orgId: string,
	signal: string,
	subjectKey: string,
	reason: Extract<AlertResolvedReason, "auto" | "expired"> = "auto",
	context: Partial<AlertEventContext> = {},
): void {
	void resolveAlert(orgId, signal, subjectKey, reason, context);
}

/** A person's change to one alert, refused when the alert is not in a state it applies to. */
export type AlertChange =
	| { ok: true; alert: Alert }
	| { ok: false; reason: "not_found" | "resolved" | "ends_itself" };

/** Reads an alert of the org, or null. */
async function alertOf(orgId: string, alertId: string): Promise<Alert | null> {
	const [row] = await getServiceDb()
		.select()
		.from(alerts)
		.where(and(eq(alerts.id, alertId), eq(alerts.org_id, orgId)))
		.limit(1);
	return row ?? null;
}

/** Why a change matched no row: the alert is not the org's, or it is already resolved. */
async function refusalOf(orgId: string, alertId: string): Promise<AlertChange> {
	const row = await alertOf(orgId, alertId);
	return { ok: false, reason: row ? "resolved" : "not_found" };
}

/**
 * Acknowledges an unresolved alert: someone is on it, so repeats and reminders stop. A snoozed alert
 * can be acknowledged too (its snooze ends).
 */
export async function acknowledgeAlert(orgId: string, alertId: string, userId: string): Promise<AlertChange> {
	const [row] = await getServiceDb()
		.update(alerts)
		.set({
			status: "acknowledged",
			acknowledged_by: userId,
			acknowledged_at: new Date(),
			snoozed_until: null,
			updated_at: new Date(),
		})
		.where(and(eq(alerts.id, alertId), eq(alerts.org_id, orgId), ne(alerts.status, "resolved")))
		.returning();
	return row ? { ok: true, alert: row } : refusalOf(orgId, alertId);
}

/**
 * Snoozes an unresolved alert until `until`: nobody is told about it until then. When the time is
 * up and the condition is still there, the snooze wake-up sweep (or the next repeat) reopens it and
 * tells the rule's destinations again.
 */
export async function snoozeAlert(
	orgId: string,
	alertId: string,
	until: Date,
): Promise<AlertChange | { ok: false; reason: "past" }> {
	if (until.getTime() <= Date.now()) return { ok: false, reason: "past" };
	const [row] = await getServiceDb()
		.update(alerts)
		.set({ status: "snoozed", snoozed_until: until, updated_at: new Date() })
		.where(and(eq(alerts.id, alertId), eq(alerts.org_id, orgId), ne(alerts.status, "resolved")))
		.returning();
	return row ? { ok: true, alert: row } : refusalOf(orgId, alertId);
}

/**
 * Returns an acknowledged or snoozed alert to open — the undo of {@link acknowledgeAlert} and
 * {@link snoozeAlert}. Tells nobody: the alert was already told when it opened.
 */
export async function reopenAlert(orgId: string, alertId: string): Promise<AlertChange> {
	const [row] = await getServiceDb()
		.update(alerts)
		.set({ status: "open", acknowledged_by: null, acknowledged_at: null, snoozed_until: null, updated_at: new Date() })
		.where(and(eq(alerts.id, alertId), eq(alerts.org_id, orgId), ne(alerts.status, "resolved")))
		.returning();
	return row ? { ok: true, alert: row } : refusalOf(orgId, alertId);
}

/** A person resolves an alert. On-call destinations are told, so their incident closes. */
export async function resolveAlertByPerson(orgId: string, alertId: string, userId: string): Promise<AlertChange> {
	const [row] = await getServiceDb()
		.update(alerts)
		.set({
			status: "resolved",
			resolved_by: userId,
			resolved_at: new Date(),
			resolved_reason: "person",
			updated_at: new Date(),
		})
		.where(
			and(
				eq(alerts.id, alertId),
				eq(alerts.org_id, orgId),
				ne(alerts.status, "resolved"),
				// Destination failing ends when the destination delivers again: resolving it by hand
				// would only hide a destination that is still not delivering until its next failure.
				ne(alerts.signal, DESTINATION_FAILING_KEY),
			),
		)
		.returning();
	if (!row) {
		const current = await alertOf(orgId, alertId);
		if (current && current.status !== "resolved" && current.signal === DESTINATION_FAILING_KEY)
			return { ok: false, reason: "ends_itself" };
		return { ok: false, reason: current ? "resolved" : "not_found" };
	}
	await tellResolved([row], {});
	return { ok: true, alert: row };
}

/**
 * Resolves the unresolved alerts of a rule that is being deleted, turned off, or edited, with
 * reason `rule_changed`. Called BEFORE the change, while the rule's bindings still exist, so on-call
 * destinations still hear the resolve. `stillWatched` keeps the alerts of signals the edited rule
 * still matches open; a deleted or disabled rule keeps none.
 */
export async function resolveAlertsForRule(
	orgId: string,
	ruleId: string,
	stillWatched: (signal: string) => boolean = () => false,
): Promise<Alert[]> {
	const db = getServiceDb();
	const open = await db
		.select({ id: alerts.id, signal: alerts.signal })
		.from(alerts)
		.where(and(eq(alerts.org_id, orgId), eq(alerts.rule_id, ruleId), ne(alerts.status, "resolved")));
	const ending = open.filter((a) => !stillWatched(a.signal)).map((a) => a.id);
	if (ending.length === 0) return [];
	const resolved = await db
		.update(alerts)
		.set({ status: "resolved", resolved_at: new Date(), resolved_reason: "rule_changed", updated_at: new Date() })
		.where(and(eq(alerts.org_id, orgId), inArray(alerts.id, ending), ne(alerts.status, "resolved")))
		.returning();
	await tellResolved(resolved, {});
	return resolved;
}

/**
 * Writes and dispatches the deliveries that tell destinations an alert resolved: every on-call
 * destination of the rule, and its other destinations when the rule's `notify_on_resolve` is on.
 * An alert of a built-in rule, or of a deleted rule, has no stored bindings here.
 */
async function tellResolved(resolved: readonly Alert[], extra: Partial<AlertEventContext>): Promise<number> {
	const withRule = resolved.filter((a): a is Alert & { rule_id: string } => a.rule_id !== null);
	if (withRule.length === 0) return 0;
	const db = getServiceDb();
	const ruleIds = [...new Set(withRule.map((a) => a.rule_id))];
	const bindings = await db
		.select({
			rule_id: alertRuleChannels.rule_id,
			channel_id: alertRuleChannels.channel_id,
			type: alertChannels.type,
			notify_on_resolve: sql<boolean>`coalesce((${alertRules.match} ->> 'notify_on_resolve')::boolean, false)`,
		})
		.from(alertRuleChannels)
		.innerJoin(alertChannels, eq(alertChannels.id, alertRuleChannels.channel_id))
		.innerJoin(alertRules, eq(alertRules.id, alertRuleChannels.rule_id))
		.where(and(inArray(alertRuleChannels.rule_id, ruleIds), eq(alertChannels.enabled, true)));

	const rows: NewAlertDelivery[] = [];
	for (const alert of withRule) {
		for (const b of bindings) {
			if (b.rule_id !== alert.rule_id) continue;
			if (!ALWAYS_TOLD_ON_RESOLVE.has(b.type) && !b.notify_on_resolve) continue;
			rows.push({
				org_id: alert.org_id,
				rule_id: alert.rule_id,
				channel_id: b.channel_id,
				alert_id: alert.id,
				event_key: alert.signal,
				// A resolve is never throttled away: its dedupe key is its own.
				dedupe_key: `${alert.rule_id}:${b.channel_id}:${alert.signal}:${alert.subject_key}:resolved:${alert.id}`,
				context: {
					...alert.context,
					...extra,
					title: `Resolved: ${alert.title}`,
					severity: alert.severity,
					subject_key: alert.subject_key,
					alert_id: alert.id,
					resolved: true,
				},
				status: "pending",
			});
		}
	}
	if (rows.length === 0) return 0;
	const inserted = await db.insert(alertDeliveries).values(rows).returning();
	void dispatchDeliveries(inserted);
	return inserted.length;
}

/**
 * Deletes resolved alerts older than the retention window, a bounded batch at a time (the alert
 * scheduler calls it each tick). Deliveries keep their history: their `alert_id` is SET NULL.
 */
export async function sweepAlertRetention(limit = 500): Promise<number> {
	const cutoff = new Date(Date.now() - ALERT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
	const db = getServiceDb();
	const old = db
		.select({ id: alerts.id })
		.from(alerts)
		.where(and(eq(alerts.status, "resolved"), lt(alerts.resolved_at, cutoff)))
		.limit(limit);
	const deleted = await db.delete(alerts).where(inArray(alerts.id, old)).returning({ id: alerts.id });
	return deleted.length;
}
