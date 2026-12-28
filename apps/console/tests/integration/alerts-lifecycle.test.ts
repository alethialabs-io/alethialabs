// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the alert lifecycle (lib/alerts/lifecycle.ts) against real Postgres — the partial
// unique index that admits one unresolved alert per condition, the upsert that bumps it, the
// acknowledge / snooze / wake / resolve transitions, the org binding of every write, and who is told
// on resolve. The senders are stubbed; the delivery ledger rows are what the assertions read.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn(async () => {}) }));

import {
	acknowledgeAlert,
	builtinRuleKey,
	raiseAlert,
	reopenAlert,
	resolveAlert,
	resolveAlertByPerson,
	resolveAlertsForRule,
	snoozeAlert,
} from "@/lib/alerts/lifecycle";
import { sweepReminders, sweepSnoozeWakeups } from "@/lib/alerts/reminders";
import { DESTINATION_FAILING_KEY } from "@/lib/alerts/signals";
import { checkNoisyRules, queryRuleStats, RULE_NOISY_KEY } from "@/lib/alerts/rule-stats";
import { getServiceDb } from "@/lib/db";
import { alertChannels, alertDeliveries, alertRuleChannels, alertRules, alerts } from "@/lib/db/schema";
import type { AlertRuleMatch } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const USER = randomUUID();
const SIGNAL = "system.deploy.failed";

const db = () => getServiceDb();

/** Seeds a rule bound to a PagerDuty destination and an email destination. */
async function seedRule(match: AlertRuleMatch = {}): Promise<{ rule: string; pager: string; mail: string }> {
	const [rule] = await db()
		.insert(alertRules)
		.values({ org_id: ORG, name: `r-${randomUUID()}`, event_patterns: [SIGNAL], match, created_by: USER })
		.returning({ id: alertRules.id });
	const [pager] = await db()
		.insert(alertChannels)
		.values({ org_id: ORG, type: "pagerduty", name: `p-${randomUUID()}`, created_by: USER })
		.returning({ id: alertChannels.id });
	const [mail] = await db()
		.insert(alertChannels)
		.values({ org_id: ORG, type: "email", name: `m-${randomUUID()}`, created_by: USER })
		.returning({ id: alertChannels.id });
	await db()
		.insert(alertRuleChannels)
		.values([
			{ rule_id: rule.id, channel_id: pager.id },
			{ rule_id: rule.id, channel_id: mail.id },
		]);
	return { rule: rule.id, pager: pager.id, mail: mail.id };
}

/** Raises one event for the rule and condition. */
function raise(rule: string, subject: string, title = "Deploy failed") {
	return raiseAlert({
		orgId: ORG,
		ruleId: rule,
		ruleKey: rule,
		signal: SIGNAL,
		subjectKey: subject,
		severity: "critical",
		context: { title, environment_id: randomUUID() },
	});
}

/** The resolve deliveries written for an alert. */
async function resolveDeliveries(alertId: string) {
	return db()
		.select({ channel_id: alertDeliveries.channel_id, context: alertDeliveries.context })
		.from(alertDeliveries)
		.where(eq(alertDeliveries.alert_id, alertId));
}

afterAll(async () => {
	await db().delete(alerts).where(inArray(alerts.org_id, [ORG, OTHER_ORG]));
	await db().delete(alertDeliveries).where(inArray(alertDeliveries.org_id, [ORG, OTHER_ORG]));
	await db().delete(alertRules).where(inArray(alertRules.org_id, [ORG, OTHER_ORG]));
	await db().delete(alertChannels).where(inArray(alertChannels.org_id, [ORG, OTHER_ORG]));
});

describeIfDb("alert lifecycle", () => {
	it("opens one alert per condition and bumps it on a repeat", async () => {
		const { rule } = await seedRule();
		const first = await raise(rule, "env:a");
		expect(first).toMatchObject({ created: true, notify: true });
		expect(first.alert).toMatchObject({ status: "open", events: 1, rule_key: rule, subject_key: "env:a" });

		const again = await raise(rule, "env:a", "Deploy failed again");
		expect(again.created).toBe(false);
		expect(again.alert.id).toBe(first.alert.id);
		expect(again.alert).toMatchObject({ events: 2, title: "Deploy failed again" });

		// Another condition of the same signal is another alert.
		const other = await raise(rule, "env:b");
		expect(other.alert.id).not.toBe(first.alert.id);
	});

	it("converges concurrent raises of one condition on one row", async () => {
		const { rule } = await seedRule();
		const raised = await Promise.all(Array.from({ length: 6 }, () => raise(rule, "env:race")));
		expect(new Set(raised.map((r) => r.alert.id)).size).toBe(1);
		const [row] = await db().select().from(alerts).where(eq(alerts.id, raised[0].alert.id));
		expect(row.events).toBe(6);
		expect(raised.filter((r) => r.created)).toHaveLength(1);
	});

	it("a repeat of an acknowledged alert is counted and told to nobody", async () => {
		const { rule } = await seedRule();
		const { alert } = await raise(rule, "env:ack");
		const acked = await acknowledgeAlert(ORG, alert.id, USER);
		expect(acked).toMatchObject({ ok: true, alert: { status: "acknowledged", acknowledged_by: USER } });
		const repeat = await raise(rule, "env:ack");
		expect(repeat).toMatchObject({ created: false, notify: false });
		expect(repeat.alert).toMatchObject({ status: "acknowledged", events: 2 });
	});

	it("a snoozed alert stays quiet until its time is up, then a repeat wakes it", async () => {
		const { rule } = await seedRule();
		const { alert } = await raise(rule, "env:snooze");
		expect(await snoozeAlert(ORG, alert.id, new Date(Date.now() - 1000))).toEqual({ ok: false, reason: "past" });
		const snoozed = await snoozeAlert(ORG, alert.id, new Date(Date.now() + 60 * 60 * 1000));
		expect(snoozed).toMatchObject({ ok: true, alert: { status: "snoozed" } });
		expect(await raise(rule, "env:snooze")).toMatchObject({ notify: false });

		// The snooze runs out (moved into the past directly): the next repeat reopens and tells.
		await db()
			.update(alerts)
			.set({ snoozed_until: new Date(Date.now() - 1000) })
			.where(eq(alerts.id, alert.id));
		const woken = await raise(rule, "env:snooze");
		expect(woken).toMatchObject({ notify: true, alert: { status: "open", snoozed_until: null } });
	});

	it("reopen undoes an acknowledge", async () => {
		const { rule } = await seedRule();
		const { alert } = await raise(rule, "env:undo");
		await acknowledgeAlert(ORG, alert.id, USER);
		expect(await reopenAlert(ORG, alert.id)).toMatchObject({
			ok: true,
			alert: { status: "open", acknowledged_by: null },
		});
	});

	it("resolveAlert ends the condition, tells on-call destinations only, and a new event opens a fresh alert", async () => {
		const { rule, pager } = await seedRule();
		const { alert } = await raise(rule, "env:heal");
		const outcome = await resolveAlert(ORG, SIGNAL, "env:heal");
		expect(outcome.resolved.map((a) => a.id)).toEqual([alert.id]);
		expect(outcome.resolved[0]).toMatchObject({ status: "resolved", resolved_reason: "auto" });
		const told = await resolveDeliveries(alert.id);
		expect(told.map((d) => d.channel_id)).toEqual([pager]);
		expect(told[0].context).toMatchObject({ resolved: true, alert_id: alert.id, subject_key: "env:heal" });

		// Resolving again resolves nothing; a new failure is a new alert.
		expect((await resolveAlert(ORG, SIGNAL, "env:heal")).resolved).toEqual([]);
		const fresh = await raise(rule, "env:heal");
		expect(fresh.created).toBe(true);
		expect(fresh.alert.id).not.toBe(alert.id);
	});

	it("notify_on_resolve also tells the rule's other destinations", async () => {
		const { rule, pager, mail } = await seedRule({ notify_on_resolve: true });
		const { alert } = await raise(rule, "env:tell");
		await resolveAlert(ORG, SIGNAL, "env:tell", "expired");
		const told = await resolveDeliveries(alert.id);
		expect(told.map((d) => d.channel_id).sort()).toEqual([pager, mail].sort());
		const [row] = await db().select().from(alerts).where(eq(alerts.id, alert.id));
		expect(row.resolved_reason).toBe("expired");
	});

	it("a person resolves an alert; a second resolve and another org's actor are refused", async () => {
		const { rule } = await seedRule();
		const { alert } = await raise(rule, "env:person");
		expect(await acknowledgeAlert(OTHER_ORG, alert.id, USER)).toEqual({ ok: false, reason: "not_found" });
		expect(await resolveAlertByPerson(OTHER_ORG, alert.id, USER)).toEqual({ ok: false, reason: "not_found" });
		const done = await resolveAlertByPerson(ORG, alert.id, USER);
		expect(done).toMatchObject({ ok: true, alert: { status: "resolved", resolved_by: USER, resolved_reason: "person" } });
		expect(await resolveAlertByPerson(ORG, alert.id, USER)).toEqual({ ok: false, reason: "resolved" });
		expect(await acknowledgeAlert(ORG, alert.id, USER)).toEqual({ ok: false, reason: "resolved" });
	});

	it("Destination failing cannot be resolved by a person: it ends when the destination delivers", async () => {
		const { rule } = await seedRule();
		const { alert } = await raiseAlert({
			orgId: ORG,
			ruleId: rule,
			ruleKey: rule,
			signal: DESTINATION_FAILING_KEY,
			subjectKey: "channel:refused",
			severity: "critical",
			context: { title: "Destination failing" },
		});
		expect(await resolveAlertByPerson(ORG, alert.id, USER)).toEqual({ ok: false, reason: "ends_itself" });
		const [row] = await db().select().from(alerts).where(eq(alerts.id, alert.id));
		expect(row.status).not.toBe("resolved");
	});

	it("a rule change resolves only the alerts of signals it stops watching", async () => {
		const { rule } = await seedRule();
		const kept = await raise(rule, "env:keep");
		const ended = await raiseAlert({
			orgId: ORG,
			ruleId: rule,
			ruleKey: rule,
			signal: "system.plan.failed",
			subjectKey: "env:keep",
			severity: "warning",
			context: { title: "Plan failed" },
		});
		const resolved = await resolveAlertsForRule(ORG, rule, (s) => s === SIGNAL);
		expect(resolved.map((a) => a.id)).toEqual([ended.alert.id]);
		expect(resolved[0].resolved_reason).toBe("rule_changed");
		const [still] = await db().select().from(alerts).where(eq(alerts.id, kept.alert.id));
		expect(still.status).toBe("open");
		// Another org's actor naming this rule resolves nothing.
		expect(await resolveAlertsForRule(OTHER_ORG, rule)).toEqual([]);
	});

	it("a built-in rule's alerts are keyed apart and resolve with nobody stored to tell", async () => {
		const key = builtinRuleKey("problems-with-alerting");
		const raised = await raiseAlert({
			orgId: ORG,
			ruleId: null,
			ruleKey: key,
			signal: "system.alerts.destination_failing",
			subjectKey: "channel:x",
			severity: "critical",
			context: { title: "Destination failing" },
		});
		const again = await raiseAlert({
			orgId: ORG,
			ruleId: null,
			ruleKey: key,
			signal: "system.alerts.destination_failing",
			subjectKey: "channel:x",
			severity: "critical",
			context: { title: "Destination failing" },
		});
		expect(again.alert.id).toBe(raised.alert.id);
		const outcome = await resolveAlert(ORG, "system.alerts.destination_failing", "channel:x");
		expect(outcome).toMatchObject({ deliveries: 0 });
		const rows = await db()
			.select({ status: alerts.status })
			.from(alerts)
			.where(and(eq(alerts.org_id, ORG), eq(alerts.rule_key, key)));
		expect(rows).toEqual([{ status: "resolved" }]);
	});

	it("a snooze whose time is up wakes on the sweep, with no new event, and is told once", async () => {
		const { rule, pager, mail } = await seedRule();
		const { alert } = await raise(rule, "env:wake-sweep");
		await snoozeAlert(ORG, alert.id, new Date(Date.now() + 60 * 60 * 1000));
		await db()
			.update(alerts)
			.set({ snoozed_until: new Date(Date.now() - 1000) })
			.where(eq(alerts.id, alert.id));

		await sweepSnoozeWakeups();
		const [woken] = await db().select().from(alerts).where(eq(alerts.id, alert.id));
		expect(woken).toMatchObject({ status: "open", snoozed_until: null });
		expect(woken.last_notified_at).not.toBeNull();
		const told = await resolveDeliveries(alert.id);
		expect(told.map((d) => d.channel_id).sort()).toEqual([pager, mail].sort());
		expect(told[0].context.title).toBe("Snooze ended: Deploy failed");

		// A second sweep finds nothing left to wake.
		await sweepSnoozeWakeups();
		expect(await resolveDeliveries(alert.id)).toHaveLength(2);
	});

	it("a rule that repeats every hour reminds an open alert after an hour; a rule that does not, never", async () => {
		const hourly = await seedRule({ repeat: "1h" });
		const quiet = await seedRule();
		const { alert: a } = await raise(hourly.rule, "env:remind");
		const { alert: b } = await raise(quiet.rule, "env:remind");
		const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
		await db().update(alerts).set({ last_notified_at: twoHoursAgo }).where(inArray(alerts.id, [a.id, b.id]));

		await sweepReminders();
		const reminded = await resolveDeliveries(a.id);
		expect(reminded).toHaveLength(2);
		expect(reminded[0].context.title).toBe("Still open: Deploy failed");
		expect(await resolveDeliveries(b.id)).toHaveLength(0);

		// Told just now: the next sweep within the hour reminds nobody.
		await sweepReminders();
		expect(await resolveDeliveries(a.id)).toHaveLength(2);
	});

	it("a rule that sends 25 messages in an hour with no history is noisy; the alert resolves once it calms", async () => {
		const { rule, pager } = await seedRule();
		const rows = Array.from({ length: 25 }, (_, i) => ({
			org_id: ORG,
			rule_id: rule,
			channel_id: pager,
			event_key: SIGNAL,
			dedupe_key: `noisy:${rule}:${i}`,
			context: { title: "Deploy failed" },
			status: "sent" as const,
		}));
		await db().insert(alertDeliveries).values(rows);

		await checkNoisyRules(db());
		const open = () =>
			db()
				.select({ status: alerts.status, title: alerts.title })
				.from(alerts)
				.where(and(eq(alerts.org_id, ORG), eq(alerts.signal, RULE_NOISY_KEY), eq(alerts.subject_key, `rule:${rule}`)));
		expect(await open()).toEqual([{ status: "open", title: expect.stringContaining("Rule is noisy") }]);

		const stats = await queryRuleStats(db(), ORG);
		expect(stats.get(rule)).toMatchObject({ sent7d: 25, today: 25, fired7d: 1 });

		// The hour passes: the messages move out of it, and the next check resolves the alert.
		await db()
			.update(alertDeliveries)
			.set({ created_at: new Date(Date.now() - 3 * 60 * 60 * 1000) })
			.where(eq(alertDeliveries.rule_id, rule));
		await checkNoisyRules(db());
		expect(await open()).toEqual([{ status: "resolved", title: expect.stringContaining("Rule is noisy") }]);
	});
});
