// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7974 — the plan ladder lives in ee/, so a build without the enterprise module grants from
// nothing but the community baseline. `getActiveScope` is where an organization's entitlements are
// resolved for every request: with no enterprise module it must answer the all-off baseline, and it
// must not read the billing record (core holds no ladder to read it with), even for an organization
// whose record says a paid plan is in force. With a module registered, the module's resolver is the
// only answer. Expected values are written out by hand.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import type { OrgPlanStanding } from "@/lib/billing/plan";

/** The slice of the enterprise module the scope reads. */
interface EnterpriseStub {
	resolveEntitlements: (orgId: string) => Promise<Entitlements>;
}

const h = vi.hoisted(() => {
	/** The registered enterprise module, or null for a build without one. */
	const enterprise: { current: EnterpriseStub | null } = { current: null };
	/** A billing record that says a paid plan is in force. */
	const standing = vi.fn(async (): Promise<OrgPlanStanding> => ({ plan: "enterprise", inForce: true }));
	return { enterprise, standing };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({
	getEnterprise: () => h.enterprise.current,
	editionState: () => ({ kind: "community", reason: "configured" }),
}));
vi.mock("@/lib/billing/queries", () => ({ getOrgPlanStanding: h.standing, getOrgBilling: vi.fn() }));
vi.mock("@/lib/gifts/read-only", () => ({ isGiftLapsedReadOnly: vi.fn(async () => false) }));

import { getActiveScope } from "@/lib/auth/scope";

/** Every capability off, with the community allowances. */
const BASELINE: Entitlements = {
	organizations: false,
	teams: false,
	sso: false,
	customRoles: false,
	activityExport: false,
	alerting: false,
	advancedAlerting: false,
	byoRunners: false,
	managedPools: false,
	agentPolicy: false,
	enforcedSso: false,
	scim: false,
	groupMapping: false,
	auditStream: false,
	sessionPolicy: false,
	requireSecondFactor: false,
	quotas: { maxConcurrentJobs: 2, priorityLevel: 0, includedRunnerMinutes: 200, activityRetentionDays: 7 },
};

beforeEach(() => {
	h.enterprise.current = null;
	h.standing.mockClear();
});

describe("getActiveScope — entitlements by edition", () => {
	it("community build: the personal scope with the all-off baseline, and no billing read", async () => {
		expect(await getActiveScope("user-1", "org-1")).toEqual({
			userId: "user-1",
			orgId: "user-1",
			entitlements: BASELINE,
		});
		expect(h.standing).not.toHaveBeenCalled();
	});

	it("enterprise build: the module's resolver is the answer, for the scope's organization", async () => {
		const granted: Entitlements = { ...BASELINE, organizations: true, teams: true };
		const resolveEntitlements = vi.fn(async () => granted);
		h.enterprise.current = { resolveEntitlements };
		const scope = await getActiveScope("user-1");
		expect(scope.entitlements).toEqual(granted);
		expect(resolveEntitlements).toHaveBeenCalledWith("user-1");
		expect(h.standing).not.toHaveBeenCalled();
	});
});
