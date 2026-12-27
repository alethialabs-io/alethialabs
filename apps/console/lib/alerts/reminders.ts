// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who hears about an alert AFTER it opened (alerts SPEC §6.4, §7 S6). An open alert is told once,
// when it opens. After that:
//   · the rule's `repeat` decides reminders — `once` (the default) never repeats; `1h` and `4h` tell
//     the rule's destinations again at that interval while the alert stays open, whether or not the
//     condition fired again in between (a sweep, below, not only the next event);
//   · a snooze that runs out WAKES the alert: it returns to open and is told again, once, by the
//     sweep below within a minute of its time — a snoozed alert must not need a new event to come
//     back, or a quiet failure stays hidden for good.
// An acknowledged alert is never reminded: someone has it.

import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	type Alert,
	type AlertRule,
	alertDeliveries,
	alertRuleChannels,
	alertRules,
	alerts,
	type NewAlertDelivery,
} from "@/lib/db/schema";
import type { AlertRepeat, AlertRuleMatch } from "@/types/jsonb.types";
import { alertsPageLink } from "./context";
import { dispatchDeliveries } from "./dispatch";
import { meetsSeverity } from "./events";
import { markNotified } from "./lifecycle";

/** A reminder interval in milliseconds, or null for a rule that never repeats. */
export function repeatIntervalMs(repeat: AlertRepeat | undefined): number | null {
	if (repeat === "1h") return 60 * 60 * 1000;
	if (repeat === "4h") return 4 * 60 * 60 * 1000;
	return null;
}

/**
 * Whether a repeat of an open alert is told: when nobody has been told since it opened (or woke
 * from a snooze), or when the rule repeats and its interval has passed since the last time.
 */
export function reminderDue(match: AlertRuleMatch | null | undefined, lastNotifiedAt: Date | null, now = new Date()): boolean {
	if (!lastNotifiedAt) return true;
	const interval = repeatIntervalMs(match?.repeat);
	return interval !== null && now.getTime() - lastNotifiedAt.getTime() >= interval;
}

/** Why an alert is being told again. */
export type ReminderKind = "reminder" | "woke";

/**
 * Writes and dispatches one delivery per destination of `rule` for `alert`, as a reminder or a
 * wake-up, and records that it was told. Returns how many deliveries it wrote.
 */
export async function remindAlert(alert: Alert, rule: AlertRule, kind: ReminderKind, now = new Date()): Promise<number> {
	const db = getServiceDb();
	const channels = await db
		.select({ channel_id: alertRuleChannels.channel_id, min_severity: alertRuleChannels.min_severity })
		.from(alertRuleChannels)
		.where(eq(alertRuleChannels.rule_id, rule.id));
	const link = alert.context?.link ?? (await alertsPageLink(alert.org_id, alert.id));
	const title = `${kind === "woke" ? "Snooze ended" : "Still open"}: ${alert.title}`;
	const stamp = now.toISOString();
	const rows: NewAlertDelivery[] = channels
		.filter((c) => !c.min_severity || meetsSeverity(alert.severity, c.min_severity))
		.map((c) => ({
			org_id: alert.org_id,
			rule_id: rule.id,
			channel_id: c.channel_id,
			alert_id: alert.id,
			event_key: alert.signal,
			dedupe_key: `${rule.id}:${c.channel_id}:${alert.signal}:${alert.subject_key}:${kind}:${stamp}`,
			context: {
				...(alert.context ?? { title: alert.title }),
				title,
				severity: alert.severity,
				subject_key: alert.subject_key,
				alert_id: alert.id,
				...(link ? { link } : {}),
			},
			status: "pending",
		}));
	await markNotified([alert.id]);
	if (rows.length === 0) return 0;
	const inserted = await db.insert(alertDeliveries).values(rows).returning();
	void dispatchDeliveries(inserted);
	return inserted.length;
}

/** The most alerts one sweep reminds or wakes. */
const SWEEP_BATCH = 100;

/**
 * Wakes every snoozed alert whose time is up — back to open — and tells its rule's destinations.
 * The UPDATE is the claim: two instances sweeping at once wake each alert once.
 */
export async function sweepSnoozeWakeups(now = new Date()): Promise<number> {
	const db = getServiceDb();
	const due = db
		.select({ id: alerts.id })
		.from(alerts)
		.where(and(eq(alerts.status, "snoozed"), lte(alerts.snoozed_until, now)))
		.limit(SWEEP_BATCH);
	const woken = await db
		.update(alerts)
		.set({ status: "open", snoozed_until: null, updated_at: now })
		.where(and(inArray(alerts.id, due), eq(alerts.status, "snoozed")))
		.returning();
	let told = 0;
	for (const alert of woken) {
		const rule = await ruleOf(alert);
		if (rule) told += await remindAlert(alert, rule, "woke", now).catch(() => 0);
	}
	return told;
}

/**
 * Reminds every open alert whose rule repeats and whose interval has passed since it was last told.
 * The claim is a conditional stamp of `last_notified_at`, so two instances remind each alert once.
 */
export async function sweepReminders(now = new Date()): Promise<number> {
	const db = getServiceDb();
	const candidates = await db
		.select({ alert: alerts, rule: alertRules })
		.from(alerts)
		.innerJoin(alertRules, eq(alertRules.id, alerts.rule_id))
		.where(
			and(
				eq(alerts.status, "open"),
				eq(alertRules.enabled, true),
				sql`${alertRules.match}->>'repeat' IN ('1h', '4h')`,
				sql`${alerts.last_notified_at} IS NOT NULL`,
				sql`${alerts.last_notified_at} <= ${now.toISOString()}::timestamptz - (CASE ${alertRules.match}->>'repeat' WHEN '1h' THEN interval '1 hour' ELSE interval '4 hours' END)`,
			),
		)
		.limit(SWEEP_BATCH);
	let told = 0;
	for (const { alert, rule } of candidates) {
		// Claim: only the instance that moves last_notified_at from the value it read reminds.
		const [claimed] = await db
			.update(alerts)
			.set({ last_notified_at: now })
			.where(and(eq(alerts.id, alert.id), alert.last_notified_at ? eq(alerts.last_notified_at, alert.last_notified_at) : isNull(alerts.last_notified_at)))
			.returning({ id: alerts.id });
		if (!claimed) continue;
		told += await remindAlert(alert, rule, "reminder", now).catch(() => 0);
	}
	return told;
}

/** The enabled rule that opened `alert`, or null (a built-in alert, or a rule since deleted). */
async function ruleOf(alert: Alert): Promise<AlertRule | null> {
	if (!alert.rule_id) return null;
	const [rule] = await getServiceDb()
		.select()
		.from(alertRules)
		.where(and(eq(alertRules.id, alert.rule_id), eq(alertRules.enabled, true)))
		.limit(1);
	return rule ?? null;
}
