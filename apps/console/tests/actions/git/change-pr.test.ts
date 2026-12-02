// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G9 (#6883): opening a change pull request is PDP-gated on `edit` BEFORE anything is read, and
// hands the authorized actor to startChangePullRequest; reading where it stands needs `view`. A
// refused PDP starts nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), getServiceDb: vi.fn(), withScope: vi.fn() }));
const authorize = vi.fn();
vi.mock("@/lib/authz/guard", () => ({
	authorize: (...a: unknown[]) => authorize(...a),
}));
const startChangePullRequest = vi.fn();
const readChangePullRequestState = vi.fn();
vi.mock("@/lib/git/change-pr/change-pr", () => ({
	startChangePullRequest: (...a: unknown[]) => startChangePullRequest(...a),
	readChangePullRequestState: (...a: unknown[]) => readChangePullRequestState(...a),
}));

import { getChangePullRequestState, openChangePullRequest } from "@/app/server/actions/git/change-pr";

const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d33";
const ACTOR = { userId: "u", orgId: "o", credential: "session" };

describe("openChangePullRequest", () => {
	it("authorizes edit on the project, then starts the change with that actor", async () => {
		authorize.mockResolvedValue(ACTOR);
		startChangePullRequest.mockResolvedValue({ ok: true, jobId: "j", branch: "b", created: true });
		expect(await openChangePullRequest(PROJECT)).toEqual({ ok: true, jobId: "j", branch: "b", created: true });
		expect(authorize).toHaveBeenCalledWith("edit", { type: "project", id: PROJECT });
		expect(startChangePullRequest).toHaveBeenCalledWith(ACTOR, PROJECT);
	});

	it("starts nothing when the PDP refuses, or the id is not a project id", async () => {
		authorize.mockRejectedValue(new Error("forbidden"));
		startChangePullRequest.mockClear();
		await expect(openChangePullRequest(PROJECT)).rejects.toThrow();
		await expect(openChangePullRequest("not-a-uuid")).rejects.toThrow();
		expect(startChangePullRequest).not.toHaveBeenCalled();
	});
});

describe("getChangePullRequestState", () => {
	it("authorizes view on the project, then reads the state as that actor", async () => {
		authorize.mockResolvedValue(ACTOR);
		readChangePullRequestState.mockResolvedValue({ phase: "none" });
		expect(await getChangePullRequestState(PROJECT)).toEqual({ phase: "none" });
		expect(authorize).toHaveBeenCalledWith("view", { type: "project", id: PROJECT });
		expect(readChangePullRequestState).toHaveBeenCalledWith(ACTOR, PROJECT);
	});
});
