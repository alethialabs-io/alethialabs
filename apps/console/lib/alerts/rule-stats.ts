// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How much each rule sends (alerts SPEC §6.7, §7 S3), and the built-in "Rule is noisy" alert that
// watches it. Both read the delivery ledger by (org_id, rule_id, created_at)
// (idx_alert_deliveries_org_rule_created).
//
// "Fired" counts the events that produced messages and "sent" counts the messages: one event fans out
// to one delivery per destination, and the deliveries of one event are written by one INSERT, so they
// share one `created_at` (Postgres `now()` is the transaction's time). Counting distinct
// `created_at` per rule therefore counts events. A repeat that the rule chose not to tell writes no
// delivery and is not counted here: it is the alert's `events`.

import { and, eq, gte, isNotNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { alertDeliveries, alertRules, alerts } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { PROBLEMS_RULE_KEY, raiseBuiltinProblem } from "./builtin";
import { resolveAlert } from "./lifecycle";
import { RULE_NOISY_KEY } from "./signals";

/**
 * A Date as a SQL timestamptz. A raw `sql` template does not encode its values through a column, and
 * the driver refuses a bare Date parameter there, so a time bound is sent as ISO text and cast.
 */
const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** How many days the daily series covers. */
export const RULE_SERIES_DAYS = 14;

/** One rule's volume. */
export interface RuleStats {
	ruleId: string;
	/** Events that produced messages in the last 7 days. */
	fired7d: number;
	/** Messages written in the last 7 days. */
	sent7d: number;
	/** Messages written since 00:00 UTC today. */
	today: number;
	/** Messages per UTC day, oldest first, {@link RULE_SERIES_DAYS} entries ending today. */
	daily: number[];
}

/** The UTC day start of `d`. */
function utcDay(d: Date): Date {
	return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * The volume of every rule of org `orgId` that wrote a delivery in the last
 * {@link RULE_SERIES_DAYS} days, keyed by rule id. A rule absent from the map sent nothing.
 */
export async function queryRuleStats(db: Db, orgId: string, now = new Date()): Promise<Map<string, RuleStats>> {
	const today = utcDay(now);
	const seriesStart = new Date(today.getTime() - (RULE_SERIES_DAYS - 1) * DAY);
	const weekAgo = new Date(now.getTime() - 7 * DAY);
	const rows = await db
		.select({
			rule_id: alertDeliveries.rule_id,
			day: sql<string>`to_char(date_trunc('day', ${alertDeliveries.created_at} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
			sent: sql<number>`count(*)::int`,
			sent_7d: sql<number>`count(*) FILTER (WHERE ${alertDeliveries.created_at} >= ${ts(weekAgo)})::int`,
			fired_7d: sql<number>`count(DISTINCT ${alertDeliveries.created_at}) FILTER (WHERE ${alertDeliveries.created_at} >= ${ts(weekAgo)})::int`,
		})
		.from(alertDeliveries)
		.where(
			and(
				eq(alertDeliveries.org_id, orgId),
				isNotNull(alertDeliveries.rule_id),
				gte(alertDeliveries.created_at, seriesStart),
			),
		)
		.groupBy(alertDeliveries.rule_id, sql`2`);
	return foldRuleStats(rows, seriesStart);
}

/** One (rule, UTC day) group of the stats query. */
export interface RuleDayRow {
	rule_id: string | null;
	day: string;
	sent: number;
	sent_7d: number;
	fired_7d: number;
}

/**
 * Folds per-(rule, day) groups into per-rule stats. A 7-day count is a sum over days, which is exact
 * for `sent` and, for `fired`, exact unless one event's deliveries straddle midnight (they share one
 * timestamp, so they cannot).
 */
export function foldRuleStats(rows: readonly RuleDayRow[], seriesStart: Date): Map<string, RuleStats> {
	const out = new Map<string, RuleStats>();
	const todayKey = new Date(seriesStart.getTime() + (RULE_SERIES_DAYS - 1) * DAY).toISOString().slice(0, 10);
	for (const r of rows) {
		if (!r.rule_id) continue;
		let s = out.get(r.rule_id);
		if (!s) {
			s = { ruleId: r.rule_id, fired7d: 0, sent7d: 0, today: 0, daily: Array(RULE_SERIES_DAYS).fill(0) };
			out.set(r.rule_id, s);
		}
		const index = Math.round((Date.parse(`${r.day}T00:00:00Z`) - seriesStart.getTime()) / DAY);
		if (index >= 0 && index < RULE_SERIES_DAYS) s.daily[index] += r.sent;
		if (r.day === todayKey) s.today += r.sent;
		s.sent7d += r.sent_7d;
		s.fired7d += r.fired_7d;
	}
	return out;
}

/** The signal of the built-in "Rule sending too much" alert. */
export { RULE_NOISY_KEY };

/** A rule is noisy when one hour carries more than this many times its 14-day hourly average… */
export const NOISY_FACTOR = 4;
/** …and at least this many messages. */
export const NOISY_FLOOR = 20;

/** The subject key of a rule's noisy condition. */
export function ruleSubject(ruleId: string): string {
	return `rule:${ruleId}`;
}

/** Whether `lastHour` messages is noisy against `last14d` messages over the 14 days before it. */
export function isNoisy(lastHour: number, last14d: number): boolean {
	const hourlyAverage = last14d / (RULE_SERIES_DAYS * 24);
	return lastHour >= NOISY_FLOOR && lastHour > NOISY_FACTOR * hourlyAverage;
}

/**
 * The hourly noisy-rule check: raises "Rule is noisy" for every enabled rule whose last hour is
 * noisy against its 14-day hourly average ({@link isNoisy}), and resolves the alert of a rule that
 * is no longer noisy (or no longer exists). Built-in rule: owners and admins hear about it once, when
 * it opens. Returns how many rules are noisy now.
 */
export async function checkNoisyRules(db: Db, now = new Date()): Promise<number> {
	const hourAgo = new Date(now.getTime() - HOUR);
	const windowStart = new Date(hourAgo.getTime() - RULE_SERIES_DAYS * DAY);
	const volume = await db
		.select({
			org_id: alertDeliveries.org_id,
			rule_id: alertDeliveries.rule_id,
			name: alertRules.name,
			last_hour: sql<number>`count(*) FILTER (WHERE ${alertDeliveries.created_at} >= ${ts(hourAgo)})::int`,
			before: sql<number>`count(*) FILTER (WHERE ${alertDeliveries.created_at} < ${ts(hourAgo)})::int`,
		})
		.from(alertDeliveries)
		.innerJoin(alertRules, and(eq(alertRules.id, alertDeliveries.rule_id), eq(alertRules.enabled, true)))
		.where(gte(alertDeliveries.created_at, windowStart))
		.groupBy(alertDeliveries.org_id, alertDeliveries.rule_id, alertRules.name)
		.having(sql`count(*) FILTER (WHERE ${alertDeliveries.created_at} >= ${ts(hourAgo)}) >= ${NOISY_FLOOR}`);

	const noisy = new Set<string>();
	for (const v of volume) {
		if (!v.rule_id || !isNoisy(v.last_hour, v.before)) continue;
		noisy.add(v.rule_id);
		const average = v.before / (RULE_SERIES_DAYS * 24);
		await raiseBuiltinProblem({
			orgId: v.org_id,
			signal: RULE_NOISY_KEY,
			subjectKey: ruleSubject(v.rule_id),
			severity: "warning",
			context: {
				title: `Rule is noisy: ${v.name}`,
				summary: `${v.name} sent ${v.last_hour} messages in the last hour, against about ${Math.max(1, Math.round(average))} an hour over the last ${RULE_SERIES_DAYS} days. Narrow what it matches, raise its severity floor, or route it to fewer destinations.`,
				resource_type: "alert_rule",
				resource_id: v.rule_id,
			},
		});
	}

	// Resolve the open noisy alerts of rules that calmed down (or were turned off or deleted).
	const open = await db
		.select({ org_id: alerts.org_id, subject_key: alerts.subject_key })
		.from(alerts)
		.where(
			and(
				eq(alerts.rule_key, PROBLEMS_RULE_KEY),
				eq(alerts.signal, RULE_NOISY_KEY),
				sql`${alerts.status} <> 'resolved'`,
			),
		);
	for (const a of open) {
		const ruleId = a.subject_key.startsWith("rule:") ? a.subject_key.slice(5) : null;
		if (ruleId && noisy.has(ruleId)) continue;
		await resolveAlert(a.org_id, RULE_NOISY_KEY, a.subject_key).catch((err: unknown) =>
			log.warn("[alerts] could not resolve a noisy-rule alert", { org_id: a.org_id, err }),
		);
	}
	return noisy.size;
}
