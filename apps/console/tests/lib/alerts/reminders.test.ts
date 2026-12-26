// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// When an open alert is told again (lib/alerts/reminders.ts): the rule's `repeat` interval, and an
// alert nobody has been told about since it opened or woke. The sweeps themselves run against real
// Postgres in tests/integration/alerts-lifecycle.test.ts.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn() }));
vi.mock("@/lib/alerts/context", () => ({ alertsPageLink: vi.fn(async () => null) }));

import { reminderDue, repeatIntervalMs } from "@/lib/alerts/reminders";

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
