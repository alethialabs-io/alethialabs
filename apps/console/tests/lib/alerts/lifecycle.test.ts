// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The alert lifecycle's decisions (lib/alerts/lifecycle.ts): what a raise reports, which person's
// change is refused and why, and who is told when an alert resolves — every on-call destination,
// the others only when the rule asks. The SQL runs against real Postgres in
// tests/integration/alerts-lifecycle.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn(async () => undefined) }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { dispatchDeliveries } from "@/lib/alerts/dispatch";
import {
	acknowledgeAlert,
	builtinRuleKey,
	markNotified,
	raiseAlert,
	reopenAlert,
	resolveAlert,
	resolveAlertByPerson,
	resolveAlertSafe,
	resolveAlertsForRule,
	ruleKeyOf,
	snoozeAlert,
	sweepAlertRetention,
} from "@/lib/alerts/lifecycle";
import { getServiceDb } from "@/lib/db";
import type { Alert } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { fakeDb } from "./fake-db";

const ORG = "11111111-1111-4111-8111-111111111111";
const RULE = "22222222-2222-4222-8222-222222222222";
const ALERT = "33333333-3333-4333-8333-333333333333";

/** An alert row as the database returns it. */
function alertRow(over: Partial<Alert> = {}): Alert {
	const at = new Date("2026-12-26T10:00:00Z");
	return {
		id: ALERT,
		org_id: ORG,
		rule_id: RULE,
		rule_key: RULE,
		signal: "system.deploy.failed",
		subject_key: "env:e1",
		project_id: null,
		environment_id: null,
		severity: "critical",
		status: "open",
		title: "Deploy failed",
		events: 1,
		first_at: at,
		last_at: at,
		last_notified_at: null,
		acknowledged_by: null,
		acknowledged_at: null,
		snoozed_until: null,
		resolved_by: null,
		resolved_at: null,
		resolved_reason: null,
		context: { title: "Deploy failed" },
		created_at: at,
		updated_at: at,
		...over,
	};
}

/** Points the service database at a fake answering `results`. */
function useDb(results: readonly unknown[]) {
	const fake = fakeDb(results);
	vi.mocked(getServiceDb).mockReturnValue(fake.db as never);
	return fake;
}

beforeEach(() => vi.clearAllMocks());

describe("rule keys", () => {
	it("a stored rule's key is its id; a built-in rule's is prefixed", () => {
		expect(ruleKeyOf(RULE)).toBe(RULE);
		expect(builtinRuleKey("problems-with-alerting")).toBe("builtin:problems-with-alerting");
	});
});

describe("raiseAlert", () => {
	const input = {
		orgId: ORG,
		ruleId: RULE,
		ruleKey: RULE,
		signal: "system.deploy.failed",
		subjectKey: "env:e1",
		severity: "critical" as const,
		context: { title: "Deploy failed", project_id: "p1", environment_id: "e1" },
	};

	it("the first event opens the alert and tells its destinations", async () => {
		const fake = useDb([[alertRow()]]);
		const raised = await raiseAlert(input);
		expect(raised).toMatchObject({ created: true, notify: true });
		expect(fake.argsOf("values")[0]).toMatchObject({ org_id: ORG, project_id: "p1", environment_id: "e1", status: "open" });
	});

	it("a repeat of an acknowledged alert counts and tells nobody", async () => {
		useDb([[alertRow({ events: 3, status: "acknowledged" })]]);
		expect(await raiseAlert({ ...input, context: { title: "Deploy failed" } })).toMatchObject({ created: false, notify: false });
	});
});

describe("markNotified", () => {
	it("writes nothing for no alerts, and stamps the ones it is given", async () => {
		const fake = useDb([[]]);
		await markNotified([]);
		expect(fake.calls).toHaveLength(0);
		await markNotified([ALERT]);
		expect(fake.argsOf("set")[0]).toHaveProperty("last_notified_at");
	});
});

describe("resolveAlert", () => {
	it("tells on-call destinations always, the others only when the rule notifies on resolve", async () => {
		const fake = useDb([
			[alertRow()],
			[
				{ rule_id: RULE, channel_id: "pd", type: "pagerduty", notify_on_resolve: false },
				{ rule_id: RULE, channel_id: "slack", type: "slack", notify_on_resolve: false },
				{ rule_id: RULE, channel_id: "mail", type: "email", notify_on_resolve: true },
				{ rule_id: "other-rule", channel_id: "x", type: "pagerduty", notify_on_resolve: true },
			],
			[{ id: "d1" }, { id: "d2" }],
		]);
		const out = await resolveAlert(ORG, "system.deploy.failed", "env:e1", "auto", { summary: "back" });
		expect(out.resolved).toHaveLength(1);
		expect(out.deliveries).toBe(2);
		const written = fake.argsOf("values").at(-1);
		expect(Array.isArray(written) ? written.map((r: { channel_id: string }) => r.channel_id) : []).toEqual(["pd", "mail"]);
		expect(written).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					alert_id: ALERT,
					context: expect.objectContaining({ title: "Resolved: Deploy failed", resolved: true, summary: "back" }),
				}),
			]),
		);
		expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: "d1" }, { id: "d2" }]);
	});

	it("a built-in rule's alert resolves without telling anyone", async () => {
		const fake = useDb([[alertRow({ rule_id: null, rule_key: "builtin:x" })]]);
		expect(await resolveAlert(ORG, "s", "k")).toMatchObject({ deliveries: 0 });
		expect(fake.pending()).toBe(0);
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});

	it("bindings that tell nobody write no deliveries", async () => {
		useDb([[alertRow()], [{ rule_id: RULE, channel_id: "slack", type: "slack", notify_on_resolve: false }]]);
		expect(await resolveAlert(ORG, "s", "k")).toMatchObject({ deliveries: 0 });
		expect(dispatchDeliveries).not.toHaveBeenCalled();
	});

	it("never throws into the emit site: a failure is logged and resolves nothing", async () => {
		useDb([new Error("db down")]);
		expect(await resolveAlert(ORG, "s", "k")).toEqual({ resolved: [], deliveries: 0 });
		expect(log.error).toHaveBeenCalled();
	});

	it("the fire-and-forget form does not wait or throw", async () => {
		useDb([new Error("db down")]);
		expect(resolveAlertSafe(ORG, "s", "k")).toBeUndefined();
		await vi.waitFor(() => expect(log.error).toHaveBeenCalled());
	});
});

describe("a person's change", () => {
	it("acknowledges an unresolved alert", async () => {
		const fake = useDb([[alertRow({ status: "acknowledged" })]]);
		expect(await acknowledgeAlert(ORG, ALERT, "u1")).toMatchObject({ ok: true });
		expect(fake.argsOf("set")[0]).toMatchObject({ status: "acknowledged", acknowledged_by: "u1", snoozed_until: null });
	});

	it("is refused as not found when the alert is not the org's, and as resolved when it is", async () => {
		useDb([[], []]);
		expect(await acknowledgeAlert(ORG, ALERT, "u1")).toEqual({ ok: false, reason: "not_found" });
		useDb([[], [alertRow({ status: "resolved" })]]);
		expect(await reopenAlert(ORG, ALERT)).toEqual({ ok: false, reason: "resolved" });
	});

	it("snoozes only into the future", async () => {
		useDb([]);
		expect(await snoozeAlert(ORG, ALERT, new Date(Date.now() - 1000))).toEqual({ ok: false, reason: "past" });
		const until = new Date(Date.now() + 60_000);
		const fake = useDb([[alertRow({ status: "snoozed", snoozed_until: until })]]);
		expect(await snoozeAlert(ORG, ALERT, until)).toMatchObject({ ok: true });
		expect(fake.argsOf("set")[0]).toMatchObject({ status: "snoozed", snoozed_until: until });
		useDb([[], []]);
		expect(await snoozeAlert(ORG, ALERT, until)).toEqual({ ok: false, reason: "not_found" });
	});

	it("reopens an acknowledged or snoozed alert", async () => {
		const fake = useDb([[alertRow()]]);
		expect(await reopenAlert(ORG, ALERT)).toMatchObject({ ok: true });
		expect(fake.argsOf("set")[0]).toMatchObject({ status: "open", acknowledged_by: null, snoozed_until: null });
	});

	it("a person's resolve tells on-call destinations", async () => {
		useDb([
			[alertRow({ status: "resolved" })],
			[{ rule_id: RULE, channel_id: "pd", type: "pagerduty", notify_on_resolve: false }],
			[{ id: "d1" }],
		]);
		expect(await resolveAlertByPerson(ORG, ALERT, "u1")).toMatchObject({ ok: true });
		expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: "d1" }]);
		useDb([[], [alertRow({ status: "resolved" })]]);
		expect(await resolveAlertByPerson(ORG, ALERT, "u1")).toEqual({ ok: false, reason: "resolved" });
	});
});

describe("resolveAlertsForRule", () => {
	it("resolves nothing when the edited rule still watches every open signal", async () => {
		const fake = useDb([[{ id: ALERT, signal: "system.deploy.failed" }]]);
		expect(await resolveAlertsForRule(ORG, RULE, () => true)).toEqual([]);
		expect(fake.argsOf("set")).toHaveLength(0);
	});

	it("a deleted rule resolves its open alerts as rule_changed and tells on-call", async () => {
		const fake = useDb([
			[{ id: ALERT, signal: "system.deploy.failed" }],
			[alertRow({ status: "resolved" })],
			[{ rule_id: RULE, channel_id: "pd", type: "pagerduty", notify_on_resolve: false }],
			[{ id: "d1" }],
		]);
		expect(await resolveAlertsForRule(ORG, RULE)).toHaveLength(1);
		expect(fake.argsOf("set")[0]).toMatchObject({ status: "resolved", resolved_reason: "rule_changed" });
	});
});

describe("sweepAlertRetention", () => {
	it("deletes a bounded batch of old resolved alerts and counts them", async () => {
		const fake = useDb([[{ id: "a" }, { id: "b" }]]);
		expect(await sweepAlertRetention(2)).toBe(2);
		expect(fake.argsOf("limit")).toContain(2);
	});
});
