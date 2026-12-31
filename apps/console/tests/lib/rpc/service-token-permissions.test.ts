// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The service tokens route's permission read (org settings design 2026-12-31, Δ5 and Δ6): the two
// capability flags, and — only for a verb the viewer LACKS — who holds it, asked of `decidersFor`
// (the PDP per member, names only to a viewer who may see members). A viewer who holds both verbs
// costs no member lookup at all, and a viewer without manage_tokens is asked about nothing else,
// because the no-access render is all they will see.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/approvals/deciders", () => ({ decidersFor: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(() => ({})), withActorScope: vi.fn() }));

import { decidersFor } from "@/lib/approvals/deciders";
import { getPdp } from "@/lib/authz";
import { authorizeQuiet } from "@/lib/authz/guard";
import { readServiceTokenPermissions } from "@/lib/rpc/procedures/agents";

const ACTOR = { orgId: "org-1", userId: "user-1", entitlements: {} };
const can = vi.fn();

/** Grants the viewer exactly the verbs in `held`. */
function holds(...held: string[]) {
	can.mockImplementation(async (_actor: unknown, action: string) => ({ allowed: held.includes(action) }));
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorizeQuiet).mockResolvedValue(ACTOR as never);
	vi.mocked(getPdp).mockReturnValue({ can } as never);
	vi.mocked(decidersFor).mockImplementation(async (_viewer, questions) => {
		const out = new Map();
		for (const q of questions) {
			out.set(q.key, { names: q.key === "manage_agents" ? ["Dana Okoye"] : ["Dana Okoye", "Rafael Costa"], more: 0, partial: false, viewerAt: null, refused: null });
		}
		return out;
	});
});

describe("readServiceTokenPermissions", () => {
	it("an owner holds both verbs: no holders are asked for", async () => {
		holds("manage_tokens", "manage_agents");
		const read = await readServiceTokenPermissions();
		expect(read).toEqual({
			canManageTokens: true,
			canManageAgents: true,
			manageTokensHolders: null,
			manageAgentsHolders: null,
		});
		expect(vi.mocked(decidersFor).mock.calls[0]?.[1]).toEqual([]);
	});

	it("an admin without manage_agents: who holds it, for the picker's notice", async () => {
		holds("manage_tokens");
		const read = await readServiceTokenPermissions();
		expect(read.canManageAgents).toBe(false);
		expect(read.manageAgentsHolders).toEqual({ names: ["Dana Okoye"], more: 0 });
		expect(read.manageTokensHolders).toBeNull();
		expect(decidersFor).toHaveBeenCalledWith(ACTOR, [
			{ key: "manage_agents", action: "manage_agents", resource: { type: "org" }, exclude: null },
		]);
	});

	it("a viewer without manage_tokens: who holds it, and nothing about agents", async () => {
		holds();
		const read = await readServiceTokenPermissions();
		expect(read.canManageTokens).toBe(false);
		expect(read.manageTokensHolders).toEqual({ names: ["Dana Okoye", "Rafael Costa"], more: 0 });
		expect(read.manageAgentsHolders).toBeNull();
		expect(vi.mocked(decidersFor).mock.calls[0]?.[1]).toEqual([
			{ key: "manage_tokens", action: "manage_tokens", resource: { type: "org" }, exclude: null },
		]);
	});

	it("asks org:view quietly first, as before", async () => {
		holds("manage_tokens", "manage_agents");
		await readServiceTokenPermissions();
		expect(authorizeQuiet).toHaveBeenCalledWith("view", { type: "org" });
	});
});
