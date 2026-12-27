// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// When an open alert is told again (lib/alerts/reminders.ts): the rule's `repeat` interval, and an
// alert nobody has been told about since it opened or woke. The sweeps themselves run against real
// Postgres in tests/integration/alerts-lifecycle.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn(async () => undefined) }));
vi.mock("@/lib/alerts/context", () => ({ alertsPageLink: vi.fn(async () => null) }));

import { alertsPageLink } from "@/lib/alerts/context";
import { dispatchDeliveries } from "@/lib/alerts/dispatch";
import { remindAlert, reminderDue, repeatIntervalMs, sweepReminders, sweepSnoozeWakeups } from "@/lib/alerts/reminders";
import { getServiceDb } from "@/lib/db";
import type { Alert, AlertRule } from "@/lib/db/schema";
import { fakeDb } from "./fake-db";

const HOUR = 60 * 60 * 1000;

describe("repeatIntervalMs", () => {
	it("maps 1h and 4h to their interval, and once or nothing to never", () => {
		expect(repeatIntervalMs("1h")).toBe(HOUR);
		expect(repeatIntervalMs("4h")).toBe(4 * HOUR);
		expect(repeatIntervalMs("once")).toBeNull();
		expect(repeatIntervalMs(undefined)).toBeNull();
	});
});

describe("reminderDue", () => {
	const now = new Date("2026-12-26T12:00:00Z");
	const ago = (ms: number) => new Date(now.getTime() - ms);

	it("an alert nobody has been told about is always due", () => {
		expect(reminderDue({}, null, now)).toBe(true);
		expect(reminderDue(null, null, now)).toBe(true);
	});

	it("a rule that does not repeat is never due again once told", () => {
		expect(reminderDue({}, ago(10 * HOUR), now)).toBe(false);
		expect(reminderDue({ repeat: "once" }, ago(10 * HOUR), now)).toBe(false);
	});

	it("a repeating rule is due once its interval has passed, not before", () => {
		expect(reminderDue({ repeat: "1h" }, ago(HOUR - 1000), now)).toBe(false);
		expect(reminderDue({ repeat: "1h" }, ago(HOUR), now)).toBe(true);
		expect(reminderDue({ repeat: "4h" }, ago(2 * HOUR), now)).toBe(false);
		expect(reminderDue({ repeat: "4h" }, ago(4 * HOUR), now)).toBe(true);
	});
});

const ORG = "11111111-1111-4111-8111-111111111111";
const RULE = "22222222-2222-4222-8222-222222222222";
const ALERT = "33333333-3333-4333-8333-333333333333";
const AT = new Date("2026-12-26T10:00:00Z");

/** An open alert row. */
function alertRow(over: Partial<Alert> = {}): Alert {
	return {
		id: ALERT,
		org_id: ORG,
		rule_id: RULE,
		rule_key: RULE,
		signal: "system.deploy.failed",
		subject_key: "env:e1",
		project_id: null,
		environment_id: null,
		severity: "warning",
		status: "open",
		title: "Deploy failed",
		events: 2,
		first_at: AT,
		last_at: AT,
		last_notified_at: AT,
		acknowledged_by: null,
		acknowledged_at: null,
		snoozed_until: null,
		resolved_by: null,
		resolved_at: null,
		resolved_reason: null,
		context: { title: "Deploy failed" },
		created_at: AT,
		updated_at: AT,
		...over,
	};
}

/** A stored rule that repeats every hour. */
function ruleRow(): AlertRule {
	return {
		id: RULE,
		org_id: ORG,
		name: "Deploys",
		description: null,
		event_patterns: ["system.deploy.failed"],
		match: { repeat: "1h" },
		severity: "warning",
		throttle_seconds: 0,
		escalate: false,
		recipient: null,
		enabled: true,
		created_by: "44444444-4444-4444-8444-444444444444",
		created_at: AT,
		updated_at: AT,
	};
}

/** Points the service database at a fake answering `results`. */
function useDb(results: readonly unknown[]) {
	const fake = fakeDb(results);
	vi.mocked(getServiceDb).mockReturnValue(fake.db as never);
	return fake;
}

describe("remindAlert", () => {
	beforeEach(() => vi.clearAllMocks());

	it("tells each destination whose floor the alert meets, linked to the alert, and stamps it", async () => {
		vi.mocked(alertsPageLink).mockResolvedValueOnce("https://console.test/acme/~/alerts?alert=a");
		const fake = useDb([
			[
				{ channel_id: "c1", min_severity: null },
				{ channel_id: "c2", min_severity: "critical" },
			],
			[],
			[{ id: "d1" }],
		]);
		expect(await remindAlert(alertRow(), ruleRow(), "reminder", AT)).toBe(1);
		const rows = fake.argsOf("values")[0];
		expect(rows).toEqual([
			expect.objectContaining({
				channel_id: "c1",
				alert_id: ALERT,
				context: expect.objectContaining({ title: "Still open: Deploy failed", link: "https://console.test/acme/~/alerts?alert=a" }),
			}),
		]);
		expect(fake.argsOf("set")[0]).toHaveProperty("last_notified_at");
		expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: "d1" }]);
	});

	it("a woken alert says so, keeps the link it carries, and with no destination writes nothing", async () => {
		const fake = useDb([[], []]);
		const alert = alertRow({ context: { title: "Deploy failed", link: "https://kept" } });
		expect(await remindAlert(alert, ruleRow(), "woke", AT)).toBe(0);
		expect(alertsPageLink).not.toHaveBeenCalled();
		expect(fake.argsOf("insert")).toHaveLength(0);
	});
});

describe("the sweeps", () => {
	beforeEach(() => vi.clearAllMocks());

	it("wakes due snoozes and tells the rule's destinations; a built-in alert wakes silently", async () => {
		useDb([
			[alertRow({ status: "open" }), alertRow({ id: "builtin", rule_id: null })],
			[ruleRow()],
			[{ channel_id: "c1", min_severity: null }],
			[],
			[{ id: "d1" }],
		]);
		expect(await sweepSnoozeWakeups(AT)).toBe(1);
	});

	it("a woken alert whose rule is gone or off tells nobody", async () => {
		useDb([[alertRow()], []]);
		expect(await sweepSnoozeWakeups(AT)).toBe(0);
	});

	it("reminds only the alerts this instance claims", async () => {
		useDb([
			[
				{ alert: alertRow(), rule: ruleRow() },
				{ alert: alertRow({ id: "taken" }), rule: ruleRow() },
			],
			[{ id: ALERT }],
			[{ channel_id: "c1", min_severity: null }],
			[],
			[{ id: "d1" }],
			[],
		]);
		expect(await sweepReminders(AT)).toBe(1);
	});

	it("a reminder that fails counts as none told", async () => {
		useDb([[{ alert: alertRow({ last_notified_at: null }), rule: ruleRow() }], [{ id: ALERT }], new Error("db down")]);
		expect(await sweepReminders(AT)).toBe(0);
	});
});
