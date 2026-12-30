// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// `DELETE /api/cli/orgs/:id/teams/:teamId` is thin: the PDP check, the path-scoped actor, then the
// write path the console's Teams page uses too (`deleteTeamAndGrants`, lib/authz/team-delete.ts, whose
// role rule, grant rules and writes are exercised against real Postgres in
// tests/integration/member-team-deny-flows.test.ts). What is held here is the route's half:
//
//   · a PDP or org-access refusal returns before the write path is called;
//   · the write path receives the actor scoped to the PATH org, and the path's team;
//   · each outcome becomes its HTTP answer, and a delete answers `state` (`revoked` or `propagating`).

import { beforeEach, describe, expect, it, vi } from "vitest";

const TEAM = "22222222-2222-4222-8222-222222222222";

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	authorizeCliOrg: vi.fn(),
	deleteTeamAndGrants: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: h.authorizeCli,
	authorizeCliOrg: h.authorizeCliOrg,
}));
vi.mock("@/lib/authz/team-delete", () => ({ deleteTeamAndGrants: h.deleteTeamAndGrants }));
vi.mock("@/lib/authz/access-guards", () => ({
	accessGuardHttp: (code: string) => ({ status: 403, body: { error: `refused: ${code}`, reason: code } }),
}));

import { DELETE } from "@/app/api/cli/orgs/[id]/teams/[teamId]/route";

/** The path-scoped actor `authorizeCliOrg` answers. */
const SCOPED = { userId: "caller-1", orgId: "org-1", credential: "cli_session" };

/** Calls the delete route the way `alethia teams delete` does. */
function remove(): Promise<Response> {
	return DELETE(
		new Request(`https://console.local/api/cli/orgs/org-1/teams/${TEAM}`, { method: "DELETE" }),
		{ params: Promise.resolve({ id: "org-1", teamId: TEAM }) },
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	h.authorizeCli.mockResolvedValue({ actor: { userId: "caller-1", orgId: "personal" }, credential: "cli_session" });
	h.authorizeCliOrg.mockResolvedValue({ actor: SCOPED });
	h.deleteTeamAndGrants.mockResolvedValue({ kind: "done", state: "revoked" });
});

describe("DELETE /api/cli/orgs/:id/teams/:teamId", () => {
	it("hands the path-scoped actor and the path's team to the write path, and answers its state", async () => {
		const res = await remove();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, state: "revoked" });
		expect(h.authorizeCli.mock.calls[0]?.[1]).toBe("manage_members");
		expect(h.authorizeCliOrg.mock.calls[0]?.[2]).toBe("org-1");
		expect(h.deleteTeamAndGrants).toHaveBeenCalledWith(SCOPED, TEAM);
	});

	it("says when removing the revoked grants' access is still being retried", async () => {
		h.deleteTeamAndGrants.mockResolvedValue({ kind: "done", state: "propagating" });
		expect(await (await remove()).json()).toEqual({ ok: true, state: "propagating" });
	});

	it("a PDP or org-access refusal returns before the write path", async () => {
		h.authorizeCliOrg.mockResolvedValue({ error: new Response(null, { status: 403 }) });
		expect((await remove()).status).toBe(403);
		expect(h.deleteTeamAndGrants).not.toHaveBeenCalled();
	});

	it("a caller whose role may not delete teams gets 403 with the console's sentence", async () => {
		h.deleteTeamAndGrants.mockResolvedValue({ kind: "forbidden" });
		const res = await remove();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "Only an organization owner or admin can delete teams." });
	});

	it("a team that is not the org's is 404", async () => {
		h.deleteTeamAndGrants.mockResolvedValue({ kind: "not-found" });
		expect((await remove()).status).toBe(404);
	});

	it.each(["restore_exceeds_privilege", "owner_target"])("a %s refusal answers its status and reason", async (code) => {
		h.deleteTeamAndGrants.mockResolvedValue({ kind: "refused", code });
		const res = await remove();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ reason: code });
	});
});
