// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// #8089: which pages render read-only after a gifted plan ended (lib/gifts/lapse.ts). The lapse is
// an org's, on a hosted deployment, below Pro's entitlements; a member the scope already marked
// read-only needs no second read, and an owner is asked about the org itself.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const org: { name: string }[] = [{ name: "Acme Cloud" }];
	const windDown: { ends_ms: number | null }[] = [];
	return { mode: "hosted", lapsed: true, billing: true, org, lapsedCalls: 0, windDown, executeFails: false };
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
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: () => ({ limit: async () => h.org }) }) }),
		execute: async () => {
			if (h.executeFails) throw new Error("db down");
			return h.windDown;
		},
	}),
}));

import { readPlanLapse, readRunnerWindDownEnd } from "@/lib/gifts/lapse";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

const OWNER = { userId: "u-owner", orgId: "org-1", entitlements: COMMUNITY_ENTITLEMENTS };

beforeEach(() => {
	h.mode = "hosted";
	h.lapsed = true;
	h.billing = true;
	h.org = [{ name: "Acme Cloud" }];
	h.lapsedCalls = 0;
	h.windDown = [];
	h.executeFails = false;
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

// #8143: the Runners strip's date comes from the claim path's own SQL (org_lapsed_since + lapse_wind_down).
describe("readRunnerWindDownEnd", () => {
	it("answers the instant the wind-down ends while it is still ahead", async () => {
		const ends = Date.UTC(2026, 11, 10);
		h.windDown = [{ ends_ms: ends }];
		expect(await readRunnerWindDownEnd("org-1")).toBe(new Date(ends).toISOString());
	});

	it("is null once the wind-down is over (no row), and when it cannot be read", async () => {
		expect(await readRunnerWindDownEnd("org-1")).toBeNull();
		h.windDown = [{ ends_ms: null }];
		expect(await readRunnerWindDownEnd("org-1")).toBeNull();
		h.executeFails = true;
		expect(await readRunnerWindDownEnd("org-1")).toBeNull();
	});
});
