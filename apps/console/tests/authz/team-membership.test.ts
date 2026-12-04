// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8316 — the ORDER of the shared team-roster write path's decisions, and that a refusal stops it
// before any write or mirror. The SQL itself (the WHERE clauses, the membership key's uniqueness, the
// re-count) runs against real Postgres in tests/integration/team-membership.test.ts; here the
// database is a thenable chain that answers each awaited query from a queue, in call order, so what is
// asserted is which question is asked when and what happens with each answer.

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	/** What each awaited query resolves to, in the order the code awaits them. */
	const answers: unknown[][] = [];
	/** Each chain method the code called, in order — enough to tell an insert from a delete. */
	const calls: string[] = [];
	/** A drizzle-shaped chain: every builder method returns it, and awaiting it pops an answer. */
	const chain: Record<string, unknown> = {};
	for (const m of [
		"select",
		"from",
		"where",
		"limit",
		"innerJoin",
		"orderBy",
		"insert",
		"values",
		"onConflictDoNothing",
		"returning",
		"update",
		"set",
		"delete",
	]) {
		chain[m] = (...args: unknown[]) => {
			calls.push(m);
			if (m === "values") calls.push(`values:${JSON.stringify(args[0])}`);
			return chain;
		};
	}
	chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
		const next = answers.shift();
		if (next === undefined) return Promise.reject(new Error("no answer queued")).then(resolve, reject);
		return Promise.resolve(next).then(resolve, reject);
	};
	chain.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(chain);
	return { answers, calls, chain, defaultSync: { syncTeamMember: vi.fn(), removeTeamMember: vi.fn() } };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => h.chain }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => h.defaultSync }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
// No identity group port: whether a team is managed by an identity provider is
// tests/lib/enterprise-identity/team-managed.test.ts's question, and with the group-mapping module
// built (EDN-E6) an enterprise build would otherwise answer it from this file's scripted database.
vi.mock("@/lib/enterprise", () => ({ getIdentityGroupsPort: () => null }));

import {
	activeMembershipRole,
	addTeamMembership,
	listTeamMembership,
	removeTeamMembership,
	teamMembershipKey,
} from "@/lib/authz/team-membership";
import { log } from "@/lib/observability/log";

const REQ = { actorUserId: "admin-1", orgId: "org-1", teamId: "team-1", userId: "user-2" };
const ADA = { userId: "user-2", email: "ada@example.com", name: "Ada" };

/** Queues the answers for the next awaited queries, in order. */
function answer(...rows: unknown[][]): void {
	h.answers.push(...rows);
}

/** A tuple writer that records what it was asked to mirror. */
function recordingSync() {
	return { syncTeamMember: vi.fn(async () => {}), removeTeamMember: vi.fn(async () => {}) };
}

beforeEach(() => {
	h.answers.length = 0;
	h.calls.length = 0;
	vi.clearAllMocks();
});

describe("teamMembershipKey", () => {
	it("is better-auth's key: unpadded base64url of SHA-256 over the JSON pair", () => {
		const expected = createHash("sha256")
			.update('["team-1","user-2"]')
			.digest("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		expect(teamMembershipKey("team-1", "user-2")).toBe(expected);
	});
});

describe("activeMembershipRole", () => {
	it("answers the active row's role, or null when there is none", async () => {
		answer([{ role: "admin" }], []);
		expect(await activeMembershipRole("u", "o")).toBe("admin");
		expect(await activeMembershipRole("u", "o")).toBeNull();
	});
});

describe("addTeamMembership", () => {
	it("checks the caller, the person and the team, then inserts with the key, re-counts and mirrors", async () => {
		answer(
			[{ role: "admin" }], // caller's active role
			[{ role: "viewer" }], // the person is an active member
			[{ id: "team-1" }], // the team is the org's
			[], // not already on the team
			[{ id: "tm-1" }], // inserted
			[{ n: 1 }], // re-count
			[], // member_count update
			[ADA], // the answer's roster entry
		);
		const sync = recordingSync();
		const out = await addTeamMembership(REQ, sync);
		expect(out).toEqual({ ok: true, value: { member: ADA, added: true } });
		expect(h.calls).toContain(
			`values:${JSON.stringify({ teamId: "team-1", userId: "user-2", membershipKey: teamMembershipKey("team-1", "user-2") })}`,
		);
		expect(h.calls).toContain("onConflictDoNothing");
		expect(sync.syncTeamMember).toHaveBeenCalledWith("team-1", "user-2");
	});

	it("someone already on the team: no insert, added: false, and the tuple is still mirrored", async () => {
		answer([{ role: "owner" }], [{ role: "viewer" }], [{ id: "team-1" }], [{ id: "tm-1" }], [ADA]);
		const sync = recordingSync();
		const out = await addTeamMembership(REQ, sync);
		expect(out).toEqual({ ok: true, value: { member: ADA, added: false } });
		expect(h.calls).not.toContain("insert");
		expect(sync.syncTeamMember).toHaveBeenCalledOnce();
	});

	it("a concurrent add that lost the key race answers added: false", async () => {
		answer([{ role: "admin" }], [{ role: "viewer" }], [{ id: "team-1" }], [], [], [{ n: 1 }], [], [ADA]);
		const out = await addTeamMembership(REQ, recordingSync());
		expect(out.ok && out.value.added).toBe(false);
	});

	it.each([
		["no active membership", []],
		["a role without member:update", [{ role: "operator" }]],
		["Better Auth's own `member` role", [{ role: "member" }]],
	])("refuses a caller with %s, before asking anything else", async (_why, callerRows) => {
		answer(callerRows);
		const sync = recordingSync();
		const out = await addTeamMembership(REQ, sync);
		expect(out).toEqual({
			ok: false,
			refusal: { kind: "forbidden", message: "Only an organization owner or admin can add people to a team." },
		});
		expect(h.answers).toHaveLength(0);
		expect(h.calls).not.toContain("insert");
		expect(sync.syncTeamMember).not.toHaveBeenCalled();
	});

	it("refuses a person without an active membership as invalid", async () => {
		answer([{ role: "admin" }], []);
		const out = await addTeamMembership(REQ, recordingSync());
		expect(out).toEqual({
			ok: false,
			refusal: { kind: "invalid", message: "Only an active member of the organization can be added to a team." },
		});
	});

	it("answers a team of another org as not found, and writes nothing", async () => {
		answer([{ role: "admin" }], [{ role: "viewer" }], []);
		const out = await addTeamMembership(REQ, recordingSync());
		expect(out).toEqual({ ok: false, refusal: { kind: "not-found", message: "Team not found." } });
		expect(h.calls).not.toContain("insert");
	});

	it("a failed mirror is logged, and the committed add still succeeds", async () => {
		answer([{ role: "admin" }], [{ role: "viewer" }], [{ id: "team-1" }], [], [{ id: "tm-1" }], [{ n: 1 }], [], [ADA]);
		const sync = recordingSync();
		sync.syncTeamMember.mockRejectedValueOnce(new Error("fga down"));
		const out = await addTeamMembership(REQ, sync);
		expect(out.ok).toBe(true);
		expect(log.error).toHaveBeenCalledWith("[authz] team member tuple sync failed", expect.anything());
	});

	it("a user row gone by the time the answer is read is reported, not a crash", async () => {
		answer([{ role: "admin" }], [{ role: "viewer" }], [{ id: "team-1" }], [{ id: "tm-1" }], []);
		const out = await addTeamMembership(REQ, recordingSync());
		expect(out).toEqual({ ok: false, refusal: { kind: "invalid", message: "User not found." } });
	});

	it("mirrors through getTupleSync() when no writer is passed", async () => {
		answer([{ role: "admin" }], [{ role: "viewer" }], [{ id: "team-1" }], [{ id: "tm-1" }], [ADA]);
		await addTeamMembership(REQ);
		expect(h.defaultSync.syncTeamMember).toHaveBeenCalledWith("team-1", "user-2");
	});
});

describe("removeTeamMembership", () => {
	it("checks the caller and the team, deletes, re-counts and removes the tuple", async () => {
		answer([{ role: "admin" }], [{ id: "team-1" }], [{ id: "tm-1" }], [{ n: 0 }], []);
		const sync = recordingSync();
		const out = await removeTeamMembership(REQ, sync);
		expect(out).toEqual({ ok: true, value: { removed: true } });
		expect(h.calls).toContain("delete");
		expect(sync.removeTeamMember).toHaveBeenCalledWith("team-1", "user-2");
	});

	it("refuses an operator with the remove sentence, and deletes nothing", async () => {
		answer([{ role: "operator" }]);
		const sync = recordingSync();
		const out = await removeTeamMembership(REQ, sync);
		expect(out).toEqual({
			ok: false,
			refusal: { kind: "forbidden", message: "Only an organization owner or admin can remove people from a team." },
		});
		expect(h.calls).not.toContain("delete");
		expect(sync.removeTeamMember).not.toHaveBeenCalled();
	});

	it("answers a team of another org as not found", async () => {
		answer([{ role: "admin" }], []);
		const out = await removeTeamMembership(REQ, recordingSync());
		expect(!out.ok && out.refusal.kind).toBe("not-found");
		expect(h.calls).not.toContain("delete");
	});

	it("refuses a person who is not on the team, and mirrors nothing", async () => {
		answer([{ role: "admin" }], [{ id: "team-1" }], []);
		const sync = recordingSync();
		const out = await removeTeamMembership(REQ, sync);
		expect(out).toEqual({ ok: false, refusal: { kind: "invalid", message: "That person is not on this team." } });
		expect(sync.removeTeamMember).not.toHaveBeenCalled();
	});

	it("a failed tuple removal is logged, and the committed removal still succeeds", async () => {
		answer([{ role: "admin" }], [{ id: "team-1" }], [{ id: "tm-1" }], [{ n: 0 }], []);
		const sync = recordingSync();
		sync.removeTeamMember.mockRejectedValueOnce(new Error("fga down"));
		const out = await removeTeamMembership(REQ, sync);
		expect(out.ok).toBe(true);
		expect(log.error).toHaveBeenCalledWith("[authz] team member tuple removal failed", expect.anything());
	});

	it("removes through getTupleSync() when no writer is passed", async () => {
		answer([{ role: "admin" }], [{ id: "team-1" }], [{ id: "tm-1" }], [{ n: 0 }], []);
		await removeTeamMembership(REQ);
		expect(h.defaultSync.removeTeamMember).toHaveBeenCalledWith("team-1", "user-2");
	});
});

describe("listTeamMembership", () => {
	it("answers the roster for the org's team, and null for another org's", async () => {
		answer([{ id: "team-1" }], [ADA], []);
		expect(await listTeamMembership("org-1", "team-1")).toEqual([ADA]);
		expect(await listTeamMembership("org-1", "team-9")).toBeNull();
	});
});
