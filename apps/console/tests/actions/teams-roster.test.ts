// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8316 — the console's roster actions are the CLI routes' twins over one write path
// (`lib/authz/team-membership.ts`). What is held here is the action's half: the request's shape is
// checked first, the PDP's `member:manage_members` is asked before the write path is called, the write
// path gets the CALLER and the ACTIVE org (never an org from the request), and each refusal comes back
// as the action contract's error kind with the write path's sentence. The target rules for a team
// carrying deny grants (`teamRosterRefusal`) are asked about the same actor before the write path, and
// their refusal is the conflict the grant actions answer with.
//
// `deleteTeam` is the CLI delete route's twin over `lib/authz/team-delete.ts`: the PDP first, then the
// write path with the caller's ACTIVE-org actor, and each outcome as the action contract's answer.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/lib/authz/types";

const TEAM = "22222222-2222-4222-8222-222222222222";
const PERSON = "11111111-1111-4111-8111-111111111111";

const h = vi.hoisted(() => ({
	authorize: vi.fn(),
	add: vi.fn(),
	remove: vi.fn(),
	rosterRefusal: vi.fn(),
	deleteTeamAndGrants: vi.fn(),
}));

vi.mock("@/lib/authz/guard", () => ({ authorize: h.authorize, currentActor: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/authz/access-guards", async () => {
	const { ActionRefusal } = await import("@/lib/actions/result");
	return {
		teamRosterRefusal: h.rosterRefusal,
		accessGuardRefusal: (code: string) => new ActionRefusal("conflict", `refused: ${code}`, undefined, code),
	};
});
vi.mock("@/lib/authz/team-delete", () => ({ deleteTeamAndGrants: h.deleteTeamAndGrants }));
vi.mock("@/lib/authz/team-membership", () => ({
	addTeamMembership: h.add,
	removeTeamMembership: h.remove,
}));

import { addTeamMember, deleteTeam, removeTeamMember } from "@/app/server/actions/teams";

beforeEach(() => {
	vi.clearAllMocks();
	h.authorize.mockResolvedValue({ userId: "caller-1", orgId: "org-active" });
	h.rosterRefusal.mockResolvedValue(null);
});

describe("addTeamMember", () => {
	it("asks the PDP, then hands the caller and the ACTIVE org to the write path", async () => {
		h.add.mockResolvedValue({ ok: true, value: { member: {}, added: true } });
		const out = await addTeamMember({ teamId: TEAM, userId: PERSON });
		expect(out).toEqual({ ok: true, data: { added: true } });
		expect(h.authorize).toHaveBeenCalledWith("manage_members", { type: "member" });
		expect(h.add).toHaveBeenCalledWith({
			actorUserId: "caller-1",
			orgId: "org-active",
			teamId: TEAM,
			userId: PERSON,
		});
	});

	it("an owner-target refusal on a team carrying a deny is a conflict, and nothing is written", async () => {
		h.rosterRefusal.mockResolvedValue("owner_target");
		const out = await addTeamMember({ teamId: TEAM, userId: PERSON });
		expect(!out.ok && out.error).toMatchObject({ kind: "conflict", code: "owner_target" });
		expect(h.rosterRefusal).toHaveBeenCalledWith({ userId: "caller-1", orgId: "org-active" }, "add", TEAM, PERSON);
		expect(h.add).not.toHaveBeenCalled();
	});

	it("refuses a malformed request before the PDP is asked", async () => {
		const out = await addTeamMember({ teamId: "not-a-uuid", userId: PERSON });
		expect(out.ok).toBe(false);
		expect(!out.ok && out.error.kind).toBe("validation");
		expect(h.authorize).not.toHaveBeenCalled();
		expect(h.add).not.toHaveBeenCalled();
	});

	it("a PDP denial is forbidden and never reaches the write path", async () => {
		h.authorize.mockRejectedValue(new ForbiddenError("manage_members", { type: "member" }));
		const out = await addTeamMember({ teamId: TEAM, userId: PERSON });
		expect(!out.ok && out.error.kind).toBe("forbidden");
		expect(h.add).not.toHaveBeenCalled();
	});

	it.each([
		["forbidden", { kind: "forbidden" }],
		["not-found", { kind: "not-found", message: "Team not found." }],
		["invalid", { kind: "conflict", message: "Only an active member of the organization can be added to a team." }],
	] as const)("a %s refusal becomes the contract's error", async (kind, expected) => {
		const message =
			kind === "not-found" ? "Team not found." : "Only an active member of the organization can be added to a team.";
		h.add.mockResolvedValue({ ok: false, refusal: { kind, message } });
		const out = await addTeamMember({ teamId: TEAM, userId: PERSON });
		expect(out.ok).toBe(false);
		expect(!out.ok && out.error).toMatchObject(expected);
	});
});

describe("removeTeamMember", () => {
	it("asks the PDP, then removes through the write path", async () => {
		h.remove.mockResolvedValue({ ok: true, value: { removed: true } });
		const out = await removeTeamMember({ teamId: TEAM, userId: PERSON });
		expect(out).toEqual({ ok: true, data: { removed: true } });
		expect(h.authorize).toHaveBeenCalledWith("manage_members", { type: "member" });
		expect(h.remove).toHaveBeenCalledWith({
			actorUserId: "caller-1",
			orgId: "org-active",
			teamId: TEAM,
			userId: PERSON,
		});
	});

	it("a removal that would lift a team deny beyond the caller is refused, and nothing is written", async () => {
		h.rosterRefusal.mockResolvedValue("restore_exceeds_privilege");
		const out = await removeTeamMember({ teamId: TEAM, userId: PERSON });
		expect(!out.ok && out.error).toMatchObject({ kind: "conflict", code: "restore_exceeds_privilege" });
		expect(h.rosterRefusal).toHaveBeenCalledWith({ userId: "caller-1", orgId: "org-active" }, "remove", TEAM, PERSON);
		expect(h.remove).not.toHaveBeenCalled();
	});

	it("a person not on the team is a conflict with the sentence", async () => {
		h.remove.mockResolvedValue({
			ok: false,
			refusal: { kind: "invalid", message: "That person is not on this team." },
		});
		const out = await removeTeamMember({ teamId: TEAM, userId: PERSON });
		expect(!out.ok && out.error).toEqual({ kind: "conflict", message: "That person is not on this team." });
	});
});

describe("deleteTeam", () => {
	it("asks the PDP, then deletes through the write path with the caller's active-org actor", async () => {
		h.deleteTeamAndGrants.mockResolvedValue({ kind: "done", state: "propagating" });
		const out = await deleteTeam({ teamId: TEAM });
		expect(out).toEqual({ ok: true, data: { teamId: TEAM, state: "propagating" } });
		expect(h.authorize).toHaveBeenCalledWith("manage_members", { type: "member" });
		expect(h.deleteTeamAndGrants).toHaveBeenCalledWith({ userId: "caller-1", orgId: "org-active" }, TEAM);
	});

	it("a refusal of the grant rules is a conflict with its code", async () => {
		h.deleteTeamAndGrants.mockResolvedValue({ kind: "refused", code: "restore_exceeds_privilege" });
		const out = await deleteTeam({ teamId: TEAM });
		expect(!out.ok && out.error).toMatchObject({ kind: "conflict", code: "restore_exceeds_privilege" });
	});

	it("a role that may not delete teams is forbidden, and a team that is not the org's is not found", async () => {
		h.deleteTeamAndGrants.mockResolvedValueOnce({ kind: "forbidden" });
		const forbidden = await deleteTeam({ teamId: TEAM });
		expect(!forbidden.ok && forbidden.error.kind).toBe("forbidden");
		h.deleteTeamAndGrants.mockResolvedValueOnce({ kind: "not-found" });
		const missing = await deleteTeam({ teamId: TEAM });
		expect(!missing.ok && missing.error.kind).toBe("not-found");
	});

	it("a PDP denial never reaches the write path", async () => {
		h.authorize.mockRejectedValue(new ForbiddenError("manage_members", { type: "member" }));
		const out = await deleteTeam({ teamId: TEAM });
		expect(!out.ok && out.error.kind).toBe("forbidden");
		expect(h.deleteTeamAndGrants).not.toHaveBeenCalled();
	});
});
