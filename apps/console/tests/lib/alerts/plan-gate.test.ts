// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan gate at emit time (lib/alerts/plan-gate.ts, alerts SPEC D5): a plan without alerting sends
// nothing and raises "Alerts paused by the plan" once; a plan with it resolves that alert; a plan that
// cannot be read keeps the last answer (delivers when there is none); one read serves an organization
// for a minute, unless a billing or entitlements-ledger change is heard first.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	resolve: vi.fn<(orgId: string) => Promise<{ alerting: boolean }>>(),
	withResolver: true,
	tap: null as null | ((value: unknown) => void),
	reconnect: null as null | (() => void),
}));
vi.mock("@/lib/realtime", () => ({
	getChangeTransport: () => ({
		tap: (cb: (value: unknown) => void) => {
			h.tap = cb;
			return () => {
				h.tap = null;
			};
		},
		onReconnect: (cb: () => void) => {
			h.reconnect = cb;
			return () => {
				h.reconnect = null;
			};
		},
	}),
}));
vi.mock("@/lib/enterprise", () => ({
	getEnterprise: () => (h.withResolver ? { resolveEntitlements: h.resolve } : null),
}));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlert: vi.fn() }));
vi.mock("@/lib/alerts/builtin", () => ({ raiseBuiltinProblem: vi.fn() }));

import { raiseBuiltinProblem } from "@/lib/alerts/builtin";
import { resolveAlert } from "@/lib/alerts/lifecycle";
import { alertingAllowed, forgetPlanGate, listenForPlanChanges, PLAN_GATE_TTL_MS, PLAN_SUBJECT } from "@/lib/alerts/plan-gate";
import { ALERTING_PAUSED_KEY } from "@/lib/alerts/signals";

beforeEach(() => {
	vi.clearAllMocks();
	forgetPlanGate();
	h.withResolver = true;
});

describe("alertingAllowed", () => {
	it("a plan with alerting sends, and resolves a paused alert left from a lapse", async () => {
		h.resolve.mockResolvedValue({ alerting: true });
		expect(await alertingAllowed("org-1", 0)).toBe(true);
		expect(resolveAlert).toHaveBeenCalledWith("org-1", ALERTING_PAUSED_KEY, PLAN_SUBJECT);
		expect(raiseBuiltinProblem).not.toHaveBeenCalled();
	});

	it("a plan without alerting sends nothing and raises the paused alert for the owners", async () => {
		h.resolve.mockResolvedValue({ alerting: false });
		expect(await alertingAllowed("org-1", 0)).toBe(false);
		expect(raiseBuiltinProblem).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org-1", signal: ALERTING_PAUSED_KEY, subjectKey: PLAN_SUBJECT }),
		);
	});

	it("reads the plan once a minute per organization", async () => {
		h.resolve.mockResolvedValue({ alerting: false });
		await alertingAllowed("org-1", 0);
		await alertingAllowed("org-1", PLAN_GATE_TTL_MS - 1);
		expect(h.resolve).toHaveBeenCalledTimes(1);
		expect(raiseBuiltinProblem).toHaveBeenCalledTimes(1);
		await alertingAllowed("org-1", PLAN_GATE_TTL_MS);
		expect(h.resolve).toHaveBeenCalledTimes(2);
		await alertingAllowed("org-2", 0);
		expect(h.resolve).toHaveBeenCalledTimes(3);
	});

	it("delivers when the plan cannot be read", async () => {
		h.resolve.mockRejectedValue(new Error("billing down"));
		expect(await alertingAllowed("org-1", 0)).toBe(true);
		expect(raiseBuiltinProblem).not.toHaveBeenCalled();
	});

	it("keeps the last answer when the plan cannot be read: a switched-off org stays off, a paying org keeps its pages", async () => {
		h.resolve.mockResolvedValueOnce({ alerting: false }).mockResolvedValueOnce({ alerting: true });
		expect(await alertingAllowed("off-org", 0)).toBe(false);
		expect(await alertingAllowed("paying-org", 0)).toBe(true);
		vi.clearAllMocks();
		h.resolve.mockRejectedValue(new Error("database down"));
		expect(await alertingAllowed("off-org", PLAN_GATE_TTL_MS * 5)).toBe(false);
		expect(await alertingAllowed("paying-org", PLAN_GATE_TTL_MS * 5)).toBe(true);
		// An error never moves the paused alert either way.
		expect(raiseBuiltinProblem).not.toHaveBeenCalled();
		expect(resolveAlert).not.toHaveBeenCalled();
		// And it is asked again next time rather than trusted for another minute.
		expect(await alertingAllowed("off-org", PLAN_GATE_TTL_MS * 5 + 1)).toBe(false);
		expect(h.resolve).toHaveBeenCalledTimes(3);
	});

	it("a build without the plan ladder has the community entitlements, which leave alerting off", async () => {
		h.withResolver = false;
		expect(await alertingAllowed("org-1", 0)).toBe(false);
	});
});

describe("listenForPlanChanges", () => {
	it("re-reads an organization as soon as its billing or ledger change is heard, not a minute later", async () => {
		const stop = listenForPlanChanges();
		await vi.waitFor(() => expect(h.tap).not.toBeNull());
		h.resolve.mockResolvedValue({ alerting: true });
		expect(await alertingAllowed("org-1", 0)).toBe(true);
		expect(await alertingAllowed("org-2", 0)).toBe(true);

		// Staff switched alerting off for org-1 in another console process.
		h.resolve.mockResolvedValue({ alerting: false });
		h.tap?.({ kind: "change", t: "billing", id: null, o: "org-1", u: null, p: null });
		expect(await alertingAllowed("org-1", 1)).toBe(false);
		// Another organization's answer is untouched, and another topic changes nothing.
		h.tap?.({ kind: "change", t: "alerts", id: null, o: "org-2", u: null, p: null });
		expect(await alertingAllowed("org-2", 1)).toBe(true);
		stop();
	});

	it("re-reads every organization after the LISTEN reconnects, since a notice may have been missed", async () => {
		const stop = listenForPlanChanges();
		await vi.waitFor(() => expect(h.reconnect).not.toBeNull());
		h.resolve.mockResolvedValue({ alerting: true });
		await alertingAllowed("org-1", 0);
		h.resolve.mockResolvedValue({ alerting: false });
		h.reconnect?.();
		expect(await alertingAllowed("org-1", 1)).toBe(false);
		stop();
	});
});
