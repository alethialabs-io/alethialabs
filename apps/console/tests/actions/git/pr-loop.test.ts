// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): the proposal action is PDP-gated on `edit` BEFORE it reads its target, refuses a
// target outside the allowed shape without starting anything, and hands a valid one to startProposal
// with the authorized actor.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), getServiceDb: vi.fn() }));
const authorize = vi.fn();
vi.mock("@/lib/authz/guard", () => ({
	authorize: (...a: unknown[]) => authorize(...a),
}));
const startProposal = vi.fn();
vi.mock("@/lib/git/pr-loop/proposal", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/git/pr-loop/proposal")>();
	return { ...actual, startProposal: (...a: unknown[]) => startProposal(...a) };
});

import { openProposalPullRequest } from "@/app/server/actions/git/pr-loop";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const REPO = "6e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d44";
const ACTOR = { userId: "u", orgId: "o", credential: "session" };

describe("openProposalPullRequest", () => {
	it("authorizes edit on the project, then starts the proposal with that actor", async () => {
		authorize.mockResolvedValue(ACTOR);
		startProposal.mockResolvedValue({ ok: true, jobId: "j" });
		const target = { repoRowId: REPO, branch: "main", path: "alethia.yaml" };
		expect(await openProposalPullRequest(PROJECT, target)).toEqual({ ok: true, jobId: "j" });
		expect(authorize).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(startProposal).toHaveBeenCalledWith(ACTOR, PROJECT, target);
	});

	it("refuses a target outside the allowed shape without starting anything", async () => {
		authorize.mockResolvedValue(ACTOR);
		startProposal.mockClear();
		expect(await openProposalPullRequest(PROJECT, { repoRowId: REPO, branch: "main", path: "../x.yaml" })).toEqual({
			ok: false,
			reason: "invalid_target",
		});
		expect(startProposal).not.toHaveBeenCalled();
	});

	it("starts nothing when the PDP refuses", async () => {
		authorize.mockRejectedValue(new Error("forbidden"));
		startProposal.mockClear();
		await expect(openProposalPullRequest(PROJECT, { repoRowId: REPO, branch: "main", path: "a.yaml" })).rejects.toThrow();
		expect(startProposal).not.toHaveBeenCalled();
	});
});
