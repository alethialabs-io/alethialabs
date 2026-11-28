// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// #8089: which pages render read-only after a gifted plan ended (lib/gifts/lapse.ts). The lapse is
// an org's, on a hosted deployment, below Pro's entitlements; a member the scope already marked
// read-only needs no second read, and an owner is asked about the org itself.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const org: { name: string }[] = [{ name: "Acme Cloud" }];
	return { mode: "hosted", lapsed: true, billing: true, org, lapsedCalls: 0 };
});

vi.mock("@/lib/billing/config", () => ({ deploymentMode: () => h.mode }));
vi.mock("@/lib/gifts/read-only", () => ({
	isGiftLapsedOrg: async () => {
		h.lapsedCalls += 1;
		return h.lapsed;
	},
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: async () => ({ allowed: h.billing }) }) }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({ select: () => ({ from: () => ({ where: () => ({ limit: async () => h.org }) }) }) }),
}));

import { readPlanLapse } from "@/lib/gifts/lapse";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

const OWNER = { userId: "u-owner", orgId: "org-1", entitlements: COMMUNITY_ENTITLEMENTS };

beforeEach(() => {
	h.mode = "hosted";
	h.lapsed = true;
	h.billing = true;
	h.org = [{ name: "Acme Cloud" }];
	h.lapsedCalls = 0;
});

describe("readPlanLapse", () => {
	it("answers the owner of a lapsed org: not read-only, may restore, with the org's name", async () => {
		expect(await readPlanLapse(OWNER)).toEqual({ viewerReadOnly: false, canRestore: true, orgName: "Acme Cloud" });
		expect(h.lapsedCalls).toBe(1);
	});

	it("answers a member the scope marked read-only without asking about the org again", async () => {
		h.billing = false;
		expect(await readPlanLapse({ ...OWNER, userId: "u-member", readOnly: "plan_lapsed" })).toEqual({
			viewerReadOnly: true,
			canRestore: false,
			orgName: "Acme Cloud",
		});
		expect(h.lapsedCalls).toBe(0);
	});

	it("is null for an org that is not lapsed, a personal workspace, Pro's entitlements or a self-managed instance", async () => {
		h.lapsed = false;
		expect(await readPlanLapse(OWNER)).toBeNull();
		h.lapsed = true;
		expect(await readPlanLapse({ ...OWNER, orgId: OWNER.userId })).toBeNull();
		expect(await readPlanLapse({ ...OWNER, entitlements: { ...COMMUNITY_ENTITLEMENTS, organizations: true } })).toBeNull();
		h.mode = "self-managed";
		expect(await readPlanLapse(OWNER)).toBeNull();
	});
});
