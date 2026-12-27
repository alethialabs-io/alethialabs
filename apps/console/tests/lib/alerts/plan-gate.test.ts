// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan gate at emit time (lib/alerts/plan-gate.ts, alerts SPEC D5): a plan without alerting sends
// nothing and raises "Alerts paused by the plan" once; a plan with it resolves that alert; a plan that
// cannot be read delivers anyway; one read serves an organization for a minute.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	resolve: vi.fn<(orgId: string) => Promise<{ alerting: boolean }>>(),
	withResolver: true,
}));
vi.mock("@/lib/enterprise", () => ({
	getEnterprise: () => (h.withResolver ? { resolveEntitlements: h.resolve } : null),
}));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlert: vi.fn() }));
vi.mock("@/lib/alerts/builtin", () => ({ raiseBuiltinProblem: vi.fn() }));

import { raiseBuiltinProblem } from "@/lib/alerts/builtin";
import { resolveAlert } from "@/lib/alerts/lifecycle";
import { alertingAllowed, forgetPlanGate, PLAN_GATE_TTL_MS, PLAN_SUBJECT } from "@/lib/alerts/plan-gate";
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

	it("a build without the plan ladder has the community entitlements, which leave alerting off", async () => {
		h.withResolver = false;
		expect(await alertingAllowed("org-1", 0)).toBe(false);
	});
});
