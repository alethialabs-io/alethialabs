// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8316 — the console's roster actions are the CLI routes' twins over one write path
// (`lib/authz/team-membership.ts`). What is held here is the action's half: the request's shape is
// checked first, the PDP's `member:manage_members` is asked before the write path is called, the write
// path gets the CALLER and the ACTIVE org (never an org from the request), and each refusal comes back
// as the action contract's error kind with the write path's sentence.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/lib/authz/types";

const TEAM = "22222222-2222-4222-8222-222222222222";
const PERSON = "11111111-1111-4111-8111-111111111111";

const h = vi.hoisted(() => ({
	authorize: vi.fn(),
	add: vi.fn(),
	remove: vi.fn(),
}));

vi.mock("@/lib/authz/guard", () => ({ authorize: h.authorize, currentActor: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/authz/team-membership", () => ({
	addTeamMembership: h.add,
	removeTeamMembership: h.remove,
}));

import { addTeamMember, removeTeamMember } from "@/app/server/actions/teams";

beforeEach(() => {
	vi.clearAllMocks();
	h.authorize.mockResolvedValue({ userId: "caller-1", orgId: "org-active" });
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

	it("a person not on the team is a conflict with the sentence", async () => {
		h.remove.mockResolvedValue({
			ok: false,
			refusal: { kind: "invalid", message: "That person is not on this team." },
		});
		const out = await removeTeamMember({ teamId: TEAM, userId: PERSON });
		expect(!out.ok && out.error).toEqual({ kind: "conflict", message: "That person is not on this team." });
	});
});
