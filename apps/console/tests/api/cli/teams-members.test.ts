// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8316 — the CLI's team-roster routes are thin: the PDP check, the body, then the shared write path
// (`lib/authz/team-membership.ts`, whose checks and writes are exercised against real Postgres in
// tests/integration/team-membership.test.ts). What is held here is the route's half:
//
//   · each route asks the PDP for the right action (`view` to list, `manage_members` to change) and
//     a PDP or org-access refusal returns before the write path is called;
//   · the write path receives the CALLER's user id, the org from the PATH, and the person from the
//     body (add) or the path (remove) — never one in place of another;
//   · each refusal kind becomes its HTTP status with the write path's sentence, and an add answers
//     201 when it added and 200 when the person was already on the team;
//   · the target rules for a team carrying deny grants (`teamRosterRefusal`, exercised against real
//     Postgres in tests/integration/member-team-deny-flows.test.ts) are asked about the actor scoped to
//     the PATH org, and a refusal returns its status and reason before the write path is called.

import { beforeEach, describe, expect, it, vi } from "vitest";

const TEAM = "22222222-2222-4222-8222-222222222222";
const PERSON = "11111111-1111-4111-8111-111111111111";

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	ensureCliOrgAccess: vi.fn(),
	authorizeCliOrg: vi.fn(),
	rosterRefusal: vi.fn(),
	list: vi.fn(),
	add: vi.fn(),
	remove: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: h.authorizeCli,
	ensureCliOrgAccess: h.ensureCliOrgAccess,
	authorizeCliOrg: h.authorizeCliOrg,
}));
vi.mock("@/lib/authz/access-guards", () => ({
	teamRosterRefusal: h.rosterRefusal,
	accessGuardHttp: (code: string) => ({ status: code === "manager_lockout" ? 409 : 403, body: { error: `refused: ${code}`, reason: code } }),
}));
vi.mock("@/lib/authz/team-membership", () => ({
	listTeamMembership: h.list,
	addTeamMembership: h.add,
	removeTeamMembership: h.remove,
	activeMembershipRole: vi.fn(),
}));

import { DELETE } from "@/app/api/cli/orgs/[id]/teams/[teamId]/members/[userId]/route";
import { GET, POST } from "@/app/api/cli/orgs/[id]/teams/[teamId]/members/route";

/** The roster entry every success answers with. */
const ADA = { userId: PERSON, email: "ada@example.com", name: "Ada" };

/** The route context for org `org-1` and the test team. */
function teamParams() {
	return { params: Promise.resolve({ id: "org-1", teamId: TEAM }) };
}

/** Calls the list route the way `alethia teams members list` does. */
function list(): Promise<Response> {
	return GET(new Request(`https://console.local/api/cli/orgs/org-1/teams/${TEAM}/members`), teamParams());
}

/** Calls the add route the way `alethia teams members add` does, with `body`. */
function add(body: unknown = { user_id: PERSON }): Promise<Response> {
	return POST(
		new Request(`https://console.local/api/cli/orgs/org-1/teams/${TEAM}/members`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		teamParams(),
	);
}

/** Calls the remove route the way `alethia teams members remove` does. */
function remove(): Promise<Response> {
	return DELETE(
		new Request(`https://console.local/api/cli/orgs/org-1/teams/${TEAM}/members/${PERSON}`, {
			method: "DELETE",
		}),
		{ params: Promise.resolve({ id: "org-1", teamId: TEAM, userId: PERSON }) },
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	h.authorizeCli.mockResolvedValue({
		actor: { userId: "caller-1", orgId: "org-1" },
		credential: "session",
	});
	h.ensureCliOrgAccess.mockResolvedValue(null);
	h.authorizeCliOrg.mockResolvedValue({ actor: { userId: "caller-1", orgId: "org-1", credential: "cli_session" } });
	h.rosterRefusal.mockResolvedValue(null);
});

describe("GET …/teams/:teamId/members", () => {
	it("asks the PDP for member:view and answers the roster in the wire shape", async () => {
		h.list.mockResolvedValue([ADA]);
		const res = await list();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			members: [{ user_id: PERSON, email: "ada@example.com", name: "Ada" }],
		});
		expect(h.authorizeCli.mock.calls[0]?.[1]).toBe("view");
		expect(h.list).toHaveBeenCalledWith("org-1", TEAM);
	});

	it("answers 404 for a team that is not the org's", async () => {
		h.list.mockResolvedValue(null);
		expect((await list()).status).toBe(404);
	});
});

describe("POST …/teams/:teamId/members", () => {
	it("hands the caller, the path's org and team, and the body's person to the shared write path", async () => {
		h.add.mockResolvedValue({ ok: true, value: { member: ADA, added: true } });
		const res = await add();
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({
			member: { user_id: PERSON, email: "ada@example.com", name: "Ada" },
			added: true,
		});
		expect(h.authorizeCli.mock.calls[0]?.[1]).toBe("manage_members");
		expect(h.add).toHaveBeenCalledWith({
			actorUserId: "caller-1",
			orgId: "org-1",
			teamId: TEAM,
			userId: PERSON,
		});
	});

	it("answers 200 with added: false when the person was already on the team", async () => {
		h.add.mockResolvedValue({ ok: true, value: { member: ADA, added: false } });
		const res = await add();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ added: false });
	});

	it("refuses a body without a user id before the write path is reached", async () => {
		const res = await add({ email: "ada@example.com" });
		expect(res.status).toBe(400);
		expect(h.add).not.toHaveBeenCalled();
	});

	it("returns the org-access refusal and never writes", async () => {
		h.authorizeCliOrg.mockResolvedValue({ error: new Response(null, { status: 403 }) });
		expect((await add()).status).toBe(403);
		expect(h.add).not.toHaveBeenCalled();
		expect(h.rosterRefusal).not.toHaveBeenCalled();
	});

	it.each([
		["owner_target", 403],
		["manager_lockout", 409],
	] as const)("a team deny's %s refusal is a %i with its reason, before the write path", async (code, status) => {
		h.rosterRefusal.mockResolvedValue(code);
		const res = await add();
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ error: `refused: ${code}`, reason: code });
		expect(h.rosterRefusal).toHaveBeenCalledWith(
			{ userId: "caller-1", orgId: "org-1", credential: "cli_session" },
			"add",
			TEAM,
			PERSON,
		);
		expect(h.add).not.toHaveBeenCalled();
	});

	it.each([
		["forbidden", 403],
		["not-found", 404],
		["invalid", 400],
	] as const)("a %s refusal is a %i with the write path's sentence", async (kind, status) => {
		h.add.mockResolvedValue({ ok: false, refusal: { kind, message: `refused: ${kind}` } });
		const res = await add();
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ error: `refused: ${kind}` });
	});
});

describe("DELETE …/teams/:teamId/members/:userId", () => {
	it("asks the PDP for member:manage_members and takes the person from the path", async () => {
		h.remove.mockResolvedValue({ ok: true, value: { removed: true } });
		const res = await remove();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(h.authorizeCli.mock.calls[0]?.[1]).toBe("manage_members");
		expect(h.remove).toHaveBeenCalledWith({
			actorUserId: "caller-1",
			orgId: "org-1",
			teamId: TEAM,
			userId: PERSON,
		});
	});

	it("a person not on the team is a 400 with the sentence", async () => {
		h.remove.mockResolvedValue({
			ok: false,
			refusal: { kind: "invalid", message: "That person is not on this team." },
		});
		const res = await remove();
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "That person is not on this team." });
	});

	it("a PDP refusal returns before the write path", async () => {
		h.authorizeCli.mockResolvedValue({ error: new Response(null, { status: 403 }) });
		expect((await remove()).status).toBe(403);
		expect(h.remove).not.toHaveBeenCalled();
	});

	it("a removal that would lift a team deny beyond the caller is a 403 with its reason, before the write path", async () => {
		h.rosterRefusal.mockResolvedValue("restore_exceeds_privilege");
		const res = await remove();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "refused: restore_exceeds_privilege", reason: "restore_exceeds_privilege" });
		expect(h.rosterRefusal).toHaveBeenCalledWith(
			{ userId: "caller-1", orgId: "org-1", credential: "cli_session" },
			"remove",
			TEAM,
			PERSON,
		);
		expect(h.remove).not.toHaveBeenCalled();
	});
});
