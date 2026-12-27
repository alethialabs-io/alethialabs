// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		reads.n += 1;
		throw new Error("the catch-up read the database");
	},
}));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(), emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { CAUGHT_UP, catchUpRules, NOT_CAUGHT_UP } from "@/lib/alerts/catch-up";
import { ALERT_SIGNALS } from "@/lib/alerts/signals";

describe("which signals a rule turned on catches up", () => {
	it("decides every self-resolving signal: caught up, or not with a reason", () => {
		const undecided = [...ALERT_SIGNALS]
			.filter(([, s]) => s.selfResolving)
			.map(([key]) => key)
			.filter((key) => !CAUGHT_UP.has(key) && !NOT_CAUGHT_UP.has(key));
		expect(undecided).toEqual([]);
	});

	it("names only real alert signals, and none in both lists", () => {
		for (const key of [...CAUGHT_UP.keys(), ...NOT_CAUGHT_UP.keys()]) expect(ALERT_SIGNALS.has(key)).toBe(true);
		for (const key of CAUGHT_UP.keys()) expect(NOT_CAUGHT_UP.has(key)).toBe(false);
	});

	it("catches up no event-only signal (a failed deploy has no 'now')", () => {
		for (const [key, s] of ALERT_SIGNALS) if (!s.selfResolving) expect(CAUGHT_UP.has(key)).toBe(false);
	});

	it("reads nothing for a rule that is off, or one that watches no caught-up signal", async () => {
		reads.n = 0;
		expect(await catchUpRules("org-1", [{ id: "r1", enabled: false, event_patterns: ["system.project.drift"] }])).toBe(0);
		expect(await catchUpRules("org-1", [{ id: "r2", enabled: true, event_patterns: ["system.deploy.failed"] }])).toBe(0);
		expect(reads.n).toBe(0);
	});

	it("a read that fails is logged and never thrown into the rule save", async () => {
		reads.n = 0;
		await expect(
			catchUpRules("org-1", [{ id: "r3", enabled: true, event_patterns: ["system.project.drift"] }]),
		).resolves.toBe(0);
		expect(reads.n).toBe(1);
	});
});
