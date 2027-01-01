// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `readAgentPolicyFor` — the one read the Settings › Agents page and `alethia agent policy` share.
// Held here: the capability flag is the PDP's answer to `org:manage_agents`; who holds that verb is
// asked ONLY for a viewer who lacks it (a manager is never handed other members' names), and is asked
// of `decidersFor`, which names people only to a viewer who may see members; the edition comes from
// the actor's own entitlements; the org's name is read for the actor's own org.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	can: vi.fn(),
	decidersFor: vi.fn(),
	settings: vi.fn(),
	orgRows: [] as { name: string }[],
	orgWhere: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: h.can }) }));
vi.mock("@/lib/approvals/deciders", () => ({ decidersFor: h.decidersFor }));
vi.mock("@/lib/agents/policy", () => ({
	APPROVAL_TTL_PRESETS: [15, 30, 60, 240, 1440],
	readAgentPolicySettings: h.settings,
}));
vi.mock("@/lib/db", () => ({
	withActorScope: async (_actor: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({}),
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: (cond: unknown) => {
					h.orgWhere.push(cond);
					return { limit: async () => h.orgRows };
				},
			}),
		}),
	}),
}));

import { readAgentPolicyFor } from "@/lib/rpc/procedures/agents";
import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";

/** A person in Acme, with the plan's entitlements as given. */
function actor(agentPolicy: boolean): Actor {
	return {
		userId: "u-rafael",
		orgId: "org-acme",
		credential: "session",
		entitlements: { ...COMMUNITY_ENTITLEMENTS, agentPolicy },
	};
}

const SETTINGS = {
	agentAccessEnabled: true,
	agentsMayNotApplyToProduction: true,
	approvalTtlMinutes: 60,
	requireDifferentApprover: false,
	allowedOauthClientIds: null,
	updatedBy: { id: "u-dana", name: "Dana Okoye" },
	updatedAt: "2026-12-29T10:00:00.000Z",
};

beforeEach(() => {
	h.can.mockReset();
	h.decidersFor.mockReset().mockResolvedValue(
		new Map([["manage_agents", { names: ["Dana Okoye"], more: 1, partial: false, viewerAt: null, refused: null }]]),
	);
	h.settings.mockReset().mockResolvedValue(SETTINGS);
	h.orgRows = [{ name: "Acme Cloud" }];
	h.orgWhere = [];
});

describe("readAgentPolicyFor", () => {
	it("a manager: canManage from the PDP, and nobody else is named", async () => {
		h.can.mockResolvedValue({ allowed: true });
		const read = await readAgentPolicyFor(actor(true));
		expect(h.can).toHaveBeenCalledWith(expect.objectContaining({ userId: "u-rafael" }), "manage_agents", { type: "org" });
		expect(read.canManage).toBe(true);
		expect(read.managers).toBeNull();
		expect(h.decidersFor).not.toHaveBeenCalled();
		expect(read.orgName).toBe("Acme Cloud");
		expect(read.entitled).toBe(true);
		expect(read.settings).toEqual(SETTINGS);
	});

	it("a viewer without the verb: who holds it, asked of decidersFor for org:manage_agents", async () => {
		h.can.mockResolvedValue({ allowed: false });
		const read = await readAgentPolicyFor(actor(false));
		expect(read.canManage).toBe(false);
		expect(h.decidersFor).toHaveBeenCalledWith(expect.objectContaining({ userId: "u-rafael" }), [
			{ key: "manage_agents", action: "manage_agents", resource: { type: "org" }, exclude: null },
		]);
		expect(read.managers).toEqual({ names: ["Dana Okoye"], more: 1 });
		expect(read.entitled).toBe(false);
	});

	it("no answer from decidersFor is nobody named, never a guess", async () => {
		h.can.mockResolvedValue({ allowed: false });
		h.decidersFor.mockResolvedValue(new Map());
		expect((await readAgentPolicyFor(actor(true))).managers).toEqual({ names: [], more: 0 });
	});

	it("a personal scope has no organization row: no name", async () => {
		h.can.mockResolvedValue({ allowed: true });
		h.orgRows = [];
		expect((await readAgentPolicyFor(actor(false))).orgName).toBeNull();
	});
});
