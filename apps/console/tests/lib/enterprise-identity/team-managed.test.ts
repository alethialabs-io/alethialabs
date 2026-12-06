// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// EDN-S4 — a person's hand edit of a team the identity provider manages is refused, through the one
// roster write path both the console and the CLI call (lib/authz/team-membership.ts). The question
// is the enterprise module's identity group port; with no port, no team is managed and every roster
// stays editable, which is today's behaviour. EDN-E6-UI (#8651): the refusal names the group the team
// follows (Q5), and an owner may still join or leave a linked team by hand (Q11).

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const answers: unknown[][] = [];
	const calls: string[] = [];
	const chain: Record<string, unknown> = {};
	for (const m of ["select", "from", "where", "limit", "insert", "values", "onConflictDoNothing", "returning", "update", "set", "delete", "count"]) {
		chain[m] = () => {
			calls.push(m);
			return chain;
		};
	}
	chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
		const next = answers.shift();
		if (next === undefined) return Promise.reject(new Error("no answer queued")).then(resolve, reject);
		return Promise.resolve(next).then(resolve, reject);
	};
	chain.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(chain);
	const port: { current: { isTeamManaged: (input: { organizationId: string; teamId: string }) => Promise<boolean> } | null } = {
		current: null,
	};
	return { answers, calls, chain, port };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => h.chain }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => ({ syncTeamMember: vi.fn(), removeTeamMember: vi.fn() }) }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/enterprise", () => ({ getIdentityGroupsPort: () => h.port.current }));
vi.mock("@/lib/queries/idp-managed", () => ({
	teamsManagedBy: vi.fn(async (_org: string, ids: string[]) =>
		new Map(ids.map((id) => [id, { mappingId: "m-1", group: "Platform engineers", sourceKind: "claim", providerId: "okta" }])),
	),
}));

import {
	addTeamMembership,
	removeTeamMembership,
	TEAM_MANAGED_BY_IDP,
	teamManagedByIdp,
	teamManagedByIdpRefusal,
} from "@/lib/authz/team-membership";

/** The refusal for the mocked group. */
const NAMED = teamManagedByIdpRefusal("Platform engineers");

const REQ = { actorUserId: "admin-1", orgId: "org-1", teamId: "team-1", userId: "user-2" };

/** A tuple writer that records what it was asked to mirror. */
function recordingSync() {
	return { syncTeamMember: vi.fn(async () => {}), removeTeamMember: vi.fn(async () => {}) };
}

beforeEach(() => {
	h.answers.length = 0;
	h.calls.length = 0;
	h.port.current = null;
});

describe("a hand edit of an IdP-managed team", () => {
	it("is refused on add, after the team is known to be the org's, with nothing written or mirrored", async () => {
		h.answers.push([{ role: "admin" }], [{ role: "viewer" }], [{ id: "team-1" }]);
		const sync = recordingSync();
		const managed = vi.fn(async () => true);
		expect(await addTeamMembership(REQ, sync, managed)).toEqual({ ok: false, refusal: NAMED });
		expect(managed).toHaveBeenCalledWith("org-1", "team-1");
		expect(h.calls).not.toContain("insert");
		expect(sync.syncTeamMember).not.toHaveBeenCalled();
	});

	it("is refused on removal, with nothing deleted or mirrored", async () => {
		h.answers.push([{ role: "admin" }], [{ id: "team-1" }], [{ role: "viewer" }]);
		const sync = recordingSync();
		expect(await removeTeamMembership(REQ, sync, async () => true)).toEqual({
			ok: false,
			refusal: NAMED,
		});
		expect(h.calls).not.toContain("delete");
		expect(sync.removeTeamMember).not.toHaveBeenCalled();
	});

	it("says the identity provider manages it, naming the group, as a `forbidden` the roster's callers already map", () => {
		expect(NAMED.kind).toBe("forbidden");
		expect(NAMED.message).toBe(
			'This team\'s members are managed by your identity provider through the group "Platform engineers". Change the group in your identity provider instead.',
		);
		// A group with no name (a SCIM group since deleted) keeps the generic sentence.
		expect(teamManagedByIdpRefusal(null)).toEqual(TEAM_MANAGED_BY_IDP);
		expect(TEAM_MANAGED_BY_IDP.message).toMatch(/managed by your identity provider/);
	});

	it("lets an owner join a linked team by hand: the identity provider never moves an owner", async () => {
		h.answers.push([{ role: "admin" }], [{ role: "owner" }], [{ id: "team-1" }], [], [{ id: "tm-1" }], [{ n: 1 }], [], [
			{ userId: "user-2", email: "o@example.com", name: "Owner" },
		]);
		const sync = recordingSync();
		const out = await addTeamMembership(REQ, sync, async () => true);
		expect(out.ok).toBe(true);
		expect(h.calls).toContain("insert");
		expect(sync.syncTeamMember).toHaveBeenCalledWith("team-1", "user-2");
	});

	it("lets an owner leave a linked team by hand", async () => {
		h.answers.push([{ role: "admin" }], [{ id: "team-1" }], [{ role: "owner,admin" }], [{ id: "tm-1" }], [{ n: 0 }], []);
		const sync = recordingSync();
		expect(await removeTeamMembership(REQ, sync, async () => true)).toEqual({ ok: true, value: { removed: true } });
		expect(sync.removeTeamMember).toHaveBeenCalledWith("team-1", "user-2");
	});

	it("does not reveal that a team of another organization is managed: not found comes first", async () => {
		h.answers.push([{ role: "admin" }], []);
		const managed = vi.fn(async () => true);
		expect(await removeTeamMembership(REQ, recordingSync(), managed)).toEqual({
			ok: false,
			refusal: { kind: "not-found", message: "Team not found." },
		});
		expect(managed).not.toHaveBeenCalled();
	});
});

describe("teamManagedByIdp — the default reader", () => {
	it("answers not managed while no enterprise module provides the identity group port", async () => {
		expect(await teamManagedByIdp("org-1", "team-1")).toBe(false);
	});

	it("asks the port when one is provided", async () => {
		const isTeamManaged = vi.fn(async () => true);
		h.port.current = { isTeamManaged };
		expect(await teamManagedByIdp("org-1", "team-1")).toBe(true);
		expect(isTeamManaged).toHaveBeenCalledWith({ organizationId: "org-1", teamId: "team-1" });
	});
});
