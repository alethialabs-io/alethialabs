// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The tuple-removal order of a team delete (lib/authz/team-delete.ts): every ALLOW grant's tuples go
// before any DENY's, whatever order the rows came back in, and a removal still being retried makes the
// answer `propagating`. The checks and the row writes are exercised against real Postgres in
// tests/integration/member-team-deny-flows.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	removed: [] as { id: string; effect: string }[],
	removeGrantAccess: vi.fn(async (_orgId: string, _grant: { id: string }) => "revoked"),
	removeTeamMember: vi.fn(async () => undefined),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/team-membership", () => ({ activeMembershipRole: async () => "admin" }));
vi.mock("@/lib/authz/org-access-control", () => ({ membershipMayManageTeams: () => true }));
vi.mock("@/lib/authz/access-guards", () => ({ teamDeleteRefusal: async () => null }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => ({ removeTeamMember: h.removeTeamMember }) }));
vi.mock("@/lib/authz/grant-revoke", () => ({
	removeGrantAccess: h.removeGrantAccess,
	scopedGrantOfRow: (row: { id: string }) => ({ id: row.id }),
}));
vi.mock("@/lib/db", () => {
	/** A chain whose every step returns itself, ending in `rows`. */
	const chain = (rows: unknown[]) => {
		const c: { [k: string]: unknown } = {};
		for (const k of ["from", "where", "limit", "returning"]) c[k] = () => c;
		c.then = (resolve: (v: unknown) => void) => resolve(rows);
		return c;
	};
	const tx = {
		select: () => chain([{ userId: "u-1" }]),
		delete: () => chain(h.removed),
	};
	return {
		getServiceDb: () => ({
			select: () => chain([{ id: "team-1", name: "Platform" }]),
			transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
		}),
	};
});

import { deleteTeamAndGrants } from "@/lib/authz/team-delete";

const ACTOR = { userId: "caller-1", orgId: "org-1", credential: "session" as const };

beforeEach(() => {
	vi.clearAllMocks();
	h.removeGrantAccess.mockResolvedValue("revoked");
});

describe("deleteTeamAndGrants — tuple removal", () => {
	it("removes every allow's tuples before any deny's, whatever the row order", async () => {
		h.removed = [
			{ id: "deny-1", effect: "deny" },
			{ id: "allow-1", effect: "allow" },
			{ id: "deny-2", effect: "deny" },
			{ id: "allow-2", effect: "allow" },
		];
		expect(await deleteTeamAndGrants(ACTOR, "team-1")).toEqual({ kind: "done", state: "revoked" });
		expect(h.removeGrantAccess.mock.calls.map((c) => c[1].id)).toEqual(["allow-1", "allow-2", "deny-1", "deny-2"]);
		expect(h.removeTeamMember).toHaveBeenCalledWith("team-1", "u-1");
	});

	it("answers propagating when one removal is still being retried", async () => {
		h.removed = [{ id: "allow-1", effect: "allow" }];
		h.removeGrantAccess.mockResolvedValueOnce("propagating");
		expect(await deleteTeamAndGrants(ACTOR, "team-1")).toEqual({ kind: "done", state: "propagating" });
	});
});
