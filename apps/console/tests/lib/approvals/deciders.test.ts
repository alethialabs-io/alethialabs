// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Jobs S5: who can decide a waiting request — the members the PDP lets take the operation's verb on
// the project, with the requester struck out under the different-approver rule.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	members: [] as Array<{ user_id: string; name: string }>,
	owner: [] as Array<{ user_id: string; name: string }>,
	allowed: new Set<string>(),
	checks: [] as Array<{ userId: string; action: string; id: string }>,
	requesterBlock: null as null | { reason: string; message: string },
}));

vi.mock("server-only", () => ({}));

/** A select chain that answers `rows` whatever it is asked. */
function chain(rows: () => unknown[]) {
	const q = {
		from: () => q,
		innerJoin: () => q,
		where: () => q,
		orderBy: () => q,
		limit: () => Promise.resolve(rows()),
	};
	return q;
}

vi.mock("@/lib/db", () => {
	let calls = 0;
	return {
		getServiceDb: () => ({
			select: () => chain(() => (calls++ === 0 ? h.members : h.owner)),
		}),
		__reset: () => {
			calls = 0;
		},
	};
});
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({
		can: async (actor: { userId: string }, action: string, resource: { id: string }) => {
			h.checks.push({ userId: actor.userId, action, id: resource.id });
			return { allowed: h.allowed.has(actor.userId) };
		},
	}),
}));
vi.mock("@/lib/approvals/decidable", () => ({
	readApproveBlock: async () => h.requesterBlock,
}));

import * as db from "@/lib/db";
import { DECIDER_SCAN_MAX, readApprovalDeciders } from "@/lib/approvals/deciders";
import type { Actor } from "@/lib/authz/types";

const ACTOR: Actor = { userId: "maya", orgId: "org", credential: "session" };
const APPROVAL = {
	org_id: "org",
	project_id: "proj",
	environment_id: "env",
	plan_job_id: "plan",
	operation: "deploy" as const,
	requester_credential: "agent_oauth" as const,
	requester_credential_ref: "claude-code",
	requester_user_id: "jonas",
};
/** The scoped transaction; the mocked readApproveBlock never reads it. */
const TX = db.getServiceDb();

beforeEach(() => {
	h.members = [
		{ user_id: "jonas", name: "Jonas Weber" },
		{ user_id: "maya", name: "Maya Chen" },
		{ user_id: "leo", name: "Leo Brandt" },
	];
	h.owner = [];
	h.allowed = new Set(["jonas", "maya"]);
	h.checks = [];
	h.requesterBlock = null;
	if ("__reset" in db && typeof db.__reset === "function") db.__reset();
});

describe("readApprovalDeciders", () => {
	it("lists the members the PDP lets deploy to the project, marking the reader", async () => {
		const out = await readApprovalDeciders(TX, ACTOR, APPROVAL, null);
		expect(out.people.map((p) => [p.name, p.you, p.asked])).toEqual([
			["Jonas Weber", false, false],
			["Maya Chen", true, false],
		]);
		expect(h.checks.every((c) => c.action === "deploy" && c.id === "proj")).toBe(true);
		expect(out).toMatchObject({ cut: false, nobody: null });
	});

	it("strikes the requester when the organization requires a different approver, and lists them last", async () => {
		h.requesterBlock = { reason: "self_approval", message: "different approver" };
		const out = await readApprovalDeciders(TX, ACTOR, APPROVAL, null);
		expect(out.people.map((p) => [p.name, p.asked])).toEqual([
			["Maya Chen", false],
			["Jonas Weber", true],
		]);
	});

	it("names nobody, with the reason, when the policy refuses the request whoever decides", async () => {
		const out = await readApprovalDeciders(TX, ACTOR, APPROVAL, { reason: "client_not_allowed", message: "No agents in production." });
		expect(out).toEqual({ people: [], cut: false, nobody: "No agents in production." });
		expect(h.checks).toEqual([]);
	});

	it("a reader's own different-approver block still lists the others", async () => {
		const out = await readApprovalDeciders(TX, ACTOR, APPROVAL, { reason: "self_approval", message: "x" });
		expect(out.nobody).toBeNull();
		expect(out.people.length).toBe(2);
	});

	it("says when it stopped checking at the cap", async () => {
		h.members = Array.from({ length: DECIDER_SCAN_MAX + 1 }, (_, i) => ({ user_id: `u${i}`, name: `U ${i}` }));
		const out = await readApprovalDeciders(TX, ACTOR, APPROVAL, null);
		expect(out.cut).toBe(true);
		expect(h.checks.length).toBe(DECIDER_SCAN_MAX);
	});

	it("the personal scope's one person is its owner", async () => {
		h.members = [];
		h.owner = [{ user_id: "maya", name: "Maya Chen" }];
		h.allowed = new Set(["maya"]);
		const out = await readApprovalDeciders(TX, ACTOR, APPROVAL, null);
		expect(out.people).toEqual([{ user_id: "maya", name: "Maya Chen", you: true, asked: false }]);
	});
});
