// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// EDN-S4 — the member lifecycle as the identity provider drives it (lib/authz/member-lifecycle.ts).
//
// Two claims per capability, both from the issue's done-when:
//   1. it KEEPS THE REFUSALS of the path it wraps (an owner is never suspended, removed or re-roled;
//      nobody is made an owner; a missing membership is not found; a person who is not an active
//      member is not put on a team), and a refusal writes nothing and mirrors nothing;
//   2. what it changes is MIRRORED THROUGH `TupleSync` — the grant writers (lib/authz/grants.ts) and
//      the team roster (lib/authz/team-membership.ts) run for real here, so the mirror asserted on is
//      the one they call, not a stand-in for them.
//
// The database is a thenable chain that answers each awaited query from a queue, in call order (the
// same harness as tests/authz/team-membership.test.ts). `execute` — the raw-SQL grant writes — does
// not consume the queue; it is recorded. The SQL itself runs against Postgres in the integration
// suites of the paths these wrap.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	/** What each awaited query resolves to, in the order the code awaits them. */
	const answers: unknown[][] = [];
	/** Each chain method the code called, in order. */
	const calls: string[] = [];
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
		"for",
	]) {
		chain[m] = (...args: unknown[]) => {
			calls.push(m);
			if (m === "set") calls.push(`set:${JSON.stringify(args[0])}`);
			return chain;
		};
	}
	chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
		const next = answers.shift();
		if (next === undefined) return Promise.reject(new Error("no answer queued")).then(resolve, reject);
		return Promise.resolve(next).then(resolve, reject);
	};
	chain.execute = async () => {
		calls.push("execute");
		return [];
	};
	chain.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(chain);
	const sync = {
		syncMemberGrant: vi.fn(async () => undefined),
		revokeMemberGrant: vi.fn(async () => undefined),
		syncTeamMember: vi.fn(async () => undefined),
		removeTeamMember: vi.fn(async () => undefined),
	};
	return { answers, calls, chain, sync };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => h.chain }));
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => h.sync }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/billing/seats", () => ({ syncOrgSeats: vi.fn(async () => undefined) }));

import { recordActivity } from "@/lib/authz/activity";
import {
	activeOwnerEmails,
	addTeamMember,
	memberLifecycle,
	NO_IDP_OWNER_MESSAGE,
	OWNER_IMMUNE_MESSAGE,
	provisionMember,
	removeMember,
	removeTeamMember,
	setMemberRole,
	setMemberSuspended,
} from "@/lib/authz/member-lifecycle";
import { syncOrgSeats } from "@/lib/billing/seats";

const ORG = "org-1";
const USER = "user-2";
const TEAM = "team-1";
const BASE = { orgId: ORG, userId: USER, reason: "SCIM: provisioned by the identity provider." };

/** Queues the answers for the next awaited queries, in order. */
function answer(...rows: unknown[][]): void {
	h.answers.push(...rows);
}

/** Whether any write (an insert, an update, a delete or a raw SQL write) was issued. */
function wroteAnything(): boolean {
	return h.calls.some((c) => c === "insert" || c === "update" || c === "delete" || c === "execute");
}

/** Whether any tuple was mirrored. */
function mirroredAnything(): boolean {
	return Object.values(h.sync).some((fn) => fn.mock.calls.length > 0);
}

beforeEach(() => {
	h.answers.length = 0;
	h.calls.length = 0;
	vi.clearAllMocks();
});

describe("the capability set", () => {
	it("is the six the spec names, each the exported function", () => {
		expect(Object.keys(memberLifecycle).sort()).toEqual([
			"addTeamMember",
			"provisionMember",
			"removeMember",
			"removeTeamMember",
			"setMemberRole",
			"setMemberSuspended",
		]);
		expect(memberLifecycle.provisionMember).toBe(provisionMember);
		expect(memberLifecycle.setMemberRole).toBe(setMemberRole);
	});
});

describe("provisionMember", () => {
	it("writes the member row, grants the role through ensureMemberGrant and mirrors it", async () => {
		answer(
			[{ id: ORG }], // the organization exists
			[{ email: "ada@example.com" }], // the user exists
			[], // no membership yet
			[{ id: "member-9" }], // inserted
			[{ status: "active" }], // ensureMemberGrant's FOR UPDATE read
		);
		const out = await provisionMember({ ...BASE, role: "member" });
		expect(out).toEqual({ ok: true, value: { memberId: "member-9", created: true } });
		expect(h.sync.syncMemberGrant).toHaveBeenCalledWith(ORG, USER, "viewer");
		expect(syncOrgSeats).toHaveBeenCalledWith(ORG);
		expect(recordActivity).toHaveBeenCalledWith(
			{ userId: USER, orgId: ORG },
			"join",
			{ type: "member", id: USER },
			{ reason: BASE.reason },
		);
	});

	it("leaves an existing membership as it is", async () => {
		answer([{ id: ORG }], [{ email: "ada@example.com" }], [{ id: "member-1", role: "admin", status: "suspended" }]);
		const out = await provisionMember({ ...BASE, role: "member" });
		expect(out).toEqual({ ok: true, value: { memberId: "member-1", created: false } });
		expect(wroteAnything()).toBe(false);
		expect(mirroredAnything()).toBe(false);
	});

	it.each([
		["owner", "conflict", NO_IDP_OWNER_MESSAGE],
		["owner,admin", "conflict", NO_IDP_OWNER_MESSAGE],
		["superuser", "invalid", 'The role "superuser" is not an organization role.'],
	])("refuses the role %s before reading anything", async (role, kind, message) => {
		const out = await provisionMember({ ...BASE, role });
		expect(out).toEqual({ ok: false, refusal: { kind, message } });
		expect(h.calls).toEqual([]);
		expect(mirroredAnything()).toBe(false);
	});

	it("refuses an organization that does not exist (a personal scope has no row)", async () => {
		answer([]);
		const out = await provisionMember({ ...BASE, role: "member" });
		expect(out).toEqual({ ok: false, refusal: { kind: "not-found", message: "Organization not found." } });
		expect(wroteAnything()).toBe(false);
	});
});

describe("setMemberSuspended", () => {
	it("never suspends an owner", async () => {
		answer([{ id: "member-1", role: "owner,admin", status: "active" }]);
		const out = await setMemberSuspended({ ...BASE, suspended: true });
		expect(out).toEqual({ ok: false, refusal: { kind: "conflict", message: "The owner can't be suspended." } });
		expect(wroteAnything()).toBe(false);
		expect(mirroredAnything()).toBe(false);
	});

	it("answers not found for a person with no membership", async () => {
		answer([]);
		expect(await setMemberSuspended({ ...BASE, suspended: true })).toEqual({
			ok: false,
			refusal: { kind: "not-found", message: "Member not found." },
		});
	});

	it("suspends: the status, every allow grant revoked and mirrored, the pending invitations cancelled", async () => {
		answer(
			[{ id: "member-1", role: "member", status: "active" }],
			[], // status update
			[], // invitations cancelled
		);
		const out = await setMemberSuspended({ ...BASE, suspended: true });
		expect(out).toEqual({ ok: true, value: { changed: true } });
		expect(h.calls).toContain(`set:${JSON.stringify({ status: "suspended" })}`);
		expect(h.calls).toContain(`set:${JSON.stringify({ status: "canceled" })}`);
		expect(h.sync.revokeMemberGrant).toHaveBeenCalledWith(ORG, USER);
	});

	it("reactivates: the stored role is granted again and mirrored", async () => {
		answer(
			[{ id: "member-1", role: "admin", status: "suspended" }],
			[], // status update
			[{ status: "active" }], // ensureMemberGrant's FOR UPDATE read
		);
		const out = await setMemberSuspended({ ...BASE, suspended: false });
		expect(out).toEqual({ ok: true, value: { changed: true } });
		expect(h.sync.syncMemberGrant).toHaveBeenCalledWith(ORG, USER, "admin");
	});

	it("writes nothing when the membership is already in the asked-for state", async () => {
		answer([{ id: "member-1", role: "member", status: "suspended" }]);
		expect(await setMemberSuspended({ ...BASE, suspended: true })).toEqual({ ok: true, value: { changed: false } });
		expect(wroteAnything()).toBe(false);
	});
});

describe("removeMember", () => {
	it("never removes an owner", async () => {
		answer([{ id: "member-1", role: "owner", status: "active" }]);
		const out = await removeMember(BASE);
		expect(out).toEqual({ ok: false, refusal: { kind: "conflict", message: "The owner can't be removed." } });
		expect(wroteAnything()).toBe(false);
		expect(mirroredAnything()).toBe(false);
	});

	it("removes the membership, its team rows and invitations, then revokes and mirrors the grants", async () => {
		answer(
			[{ id: "member-1", role: "member", status: "active" }],
			[], // member row deleted
			[], // team rows deleted (none)
			[], // invitations cancelled
			[{ email: "ada@example.com" }], // the alert's label
		);
		const out = await removeMember(BASE);
		expect(out).toEqual({ ok: true, value: { removed: true } });
		expect(h.sync.revokeMemberGrant).toHaveBeenCalledWith(ORG, USER);
		expect(syncOrgSeats).toHaveBeenCalledWith(ORG);
	});
});

describe("addTeamMember", () => {
	it("refuses a person who is not an active member, before any write or mirror", async () => {
		answer([]); // no active membership
		const out = await addTeamMember({ ...BASE, teamId: TEAM });
		expect(out).toEqual({
			ok: false,
			refusal: { kind: "invalid", message: "Only an active member of the organization can be added to a team." },
		});
		expect(wroteAnything()).toBe(false);
		expect(mirroredAnything()).toBe(false);
	});

	it("refuses a team that is not the organization's", async () => {
		answer([{ role: "viewer" }], []);
		expect(await addTeamMember({ ...BASE, teamId: TEAM })).toEqual({
			ok: false,
			refusal: { kind: "not-found", message: "Team not found." },
		});
	});

	it("puts the person on the team and mirrors team:T#member@user:U through TupleSync", async () => {
		answer(
			[{ role: "viewer" }], // active member
			[{ id: TEAM }], // the org's team
			[], // not already on it
			[{ id: "tm-1" }], // inserted
			[{ n: 1 }], // re-count
			[], // member_count update
		);
		const out = await addTeamMember({ ...BASE, teamId: TEAM });
		expect(out).toEqual({ ok: true, value: { added: true } });
		expect(h.sync.syncTeamMember).toHaveBeenCalledWith(TEAM, USER);
	});
});

describe("removeTeamMember", () => {
	it("answers removed: false for a person who is not on the team, and mirrors nothing", async () => {
		answer([{ id: TEAM }], []);
		expect(await removeTeamMember({ ...BASE, teamId: TEAM })).toEqual({ ok: true, value: { removed: false } });
		expect(mirroredAnything()).toBe(false);
	});

	it("takes the person off and removes the tuple through TupleSync", async () => {
		answer([{ id: TEAM }], [{ id: "tm-1" }], [{ n: 0 }], []);
		expect(await removeTeamMember({ ...BASE, teamId: TEAM })).toEqual({ ok: true, value: { removed: true } });
		expect(h.sync.removeTeamMember).toHaveBeenCalledWith(TEAM, USER);
	});

	it("keeps the roster's not-found refusal for a team of another organization", async () => {
		answer([]);
		expect(await removeTeamMember({ ...BASE, teamId: TEAM })).toEqual({
			ok: false,
			refusal: { kind: "not-found", message: "Team not found." },
		});
	});
});

describe("setMemberRole", () => {
	it("never changes an owner's role", async () => {
		answer([{ id: "member-1", role: "owner", status: "active" }]);
		expect(await setMemberRole({ ...BASE, role: "admin" })).toEqual({
			ok: false,
			refusal: { kind: "conflict", message: OWNER_IMMUNE_MESSAGE },
		});
		expect(wroteAnything()).toBe(false);
		expect(mirroredAnything()).toBe(false);
	});

	it("never makes anyone an owner", async () => {
		expect(await setMemberRole({ ...BASE, role: "owner" })).toEqual({
			ok: false,
			refusal: { kind: "conflict", message: NO_IDP_OWNER_MESSAGE },
		});
		expect(h.calls).toEqual([]);
	});

	it("writes the role, grants it through ensureMemberGrant and mirrors it", async () => {
		answer(
			[{ id: "member-1", role: "member", status: "active" }], // the membership
			[
				{ id: "member-1", role: "member", status: "active" },
				{ id: "member-0", role: "owner", status: "active" },
			], // roleChangeOwnerRefusal's read of the org's members
			[], // role update
			[{ status: "active" }], // ensureMemberGrant's FOR UPDATE read
		);
		const out = await setMemberRole({ ...BASE, role: "admin" });
		expect(out).toEqual({ ok: true, value: { previousRole: "member", changed: true } });
		expect(h.calls).toContain(`set:${JSON.stringify({ role: "admin" })}`);
		expect(h.sync.syncMemberGrant).toHaveBeenCalledWith(ORG, USER, "admin");
	});

	it("writes nothing for the role the member already has", async () => {
		answer([{ id: "member-1", role: "admin", status: "active" }]);
		expect(await setMemberRole({ ...BASE, role: "admin" })).toEqual({
			ok: true,
			value: { previousRole: "admin", changed: false },
		});
		expect(wroteAnything()).toBe(false);
	});
});

describe("activeOwnerEmails", () => {
	it("names the active owners only, reading roles as the PDP does", async () => {
		answer([
			{ role: "owner", email: "o1@example.com" },
			{ role: "owner,admin", email: "o2@example.com" },
			{ role: "admin", email: "a@example.com" },
		]);
		expect(await activeOwnerEmails(ORG)).toEqual(["o1@example.com", "o2@example.com"]);
	});
});
