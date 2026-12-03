// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8485: GET/POST /api/cli/projects/:id/settings/management and POST /api/cli/projects/:id/sync/retry,
// what `alethia project update --manage-in|--cancel-switch` and `alethia project retry-sync` call. The
// guard, the project resolver and the work are mocked at their boundary, so these pin the verb each
// route asks for, that the project is the one resolved in the caller's org, and how a refusal reads.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), getServiceDb: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	getProjectAsFormData: vi.fn(),
	planProject: vi.fn(),
	provisionProject: vi.fn(),
}));

const calls = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	resolveCliProjectAuthorized: vi.fn(),
	readManagementState: vi.fn(),
	startSwitchToGit: vi.fn(),
	cancelSwitchToGit: vi.fn(),
	switchToUi: vi.fn(),
	resolveDesignRepository: vi.fn(),
	retrySync: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: calls.authorizeCli }));
vi.mock("@/lib/cli/project-access", () => ({ resolveCliProjectAuthorized: calls.resolveCliProjectAuthorized }));
vi.mock("@/lib/management-mode/switch", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/management-mode/switch")>();
	return {
		SWITCH_REFUSAL_CODES: actual.SWITCH_REFUSAL_CODES,
		readManagementState: calls.readManagementState,
		startSwitchToGit: calls.startSwitchToGit,
		cancelSwitchToGit: calls.cancelSwitchToGit,
		switchToUi: calls.switchToUi,
		resolveDesignRepository: calls.resolveDesignRepository,
	};
});
vi.mock("@/lib/git/sync/retry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/git/sync/retry")>();
	return { ...actual, retrySync: calls.retrySync };
});

import { GET, POST } from "@/app/api/cli/projects/[id]/settings/management/route";
import { POST as RETRY } from "@/app/api/cli/projects/[id]/sync/retry/route";
import { ActionRefusal } from "@/lib/actions/result";
import { ForbiddenError } from "@/lib/authz/types";

const ACTOR = { userId: "u-1", orgId: "org-a" };
const PROJECT = "44444444-4444-4444-8444-444444444444";
const REPO_ROW = "55555555-5555-4555-8555-555555555555";
const params = { params: Promise.resolve({ id: "boutique" }) };
const STATE = {
	project_id: PROJECT,
	mode: "ui",
	repository: "acme/shop",
	branch: "main",
	path: "alethia.yaml",
	last_synced_sha: null,
	switch: { status: "opening_pull_request", pull_request_number: null, reason: null },
	last_sync: null,
};

/** A POST carrying `body`. */
function post(body: unknown): Request {
	return new Request("http://x/api/cli/projects/boutique/settings/management", {
		method: "POST",
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

beforeEach(() => {
	for (const fn of Object.values(calls)) fn.mockReset();
	calls.authorizeCli.mockResolvedValue({ actor: ACTOR });
	calls.resolveCliProjectAuthorized.mockResolvedValue({ id: PROJECT, project_name: "boutique" });
	calls.readManagementState.mockResolvedValue(STATE);
	calls.startSwitchToGit.mockResolvedValue(STATE);
	calls.switchToUi.mockResolvedValue({ ...STATE, switch: null, repository: null, branch: null, path: null });
	calls.cancelSwitchToGit.mockResolvedValue({ state: { ...STATE, switch: null }, pull_request: "closed", pull_request_number: 3 });
	calls.resolveDesignRepository.mockResolvedValue(REPO_ROW);
});

describe("GET /api/cli/projects/:id/settings/management", () => {
	it("answers the state of the project resolved in the caller's org, behind project view", async () => {
		const res = await GET(new Request("http://x"), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(STATE);
		expect(calls.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "project" });
		expect(calls.resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "boutique", "view");
		expect(calls.readManagementState).toHaveBeenCalledWith(ACTOR, PROJECT);
	});

	it("is 404 for a project the caller cannot see", async () => {
		calls.resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await GET(new Request("http://x"), params)).status).toBe(404);
	});
});

describe("POST /api/cli/projects/:id/settings/management", () => {
	it("starts a switch to git with the repository resolved in the caller's org, behind project edit", async () => {
		const res = await POST(post({ action: "switch_to_git", repository: "acme/shop", branch: "main", path: "alethia.yaml" }), params);
		expect(res.status).toBe(200);
		expect(calls.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "edit", { type: "project" });
		expect(calls.resolveDesignRepository).toHaveBeenCalledWith("org-a", "acme/shop");
		expect(calls.startSwitchToGit).toHaveBeenCalledWith(ACTOR, PROJECT, { repoRowId: REPO_ROW, branch: "main", path: "alethia.yaml" });
	});

	it("is 409 for a repository no active installation of the org holds, and starts nothing", async () => {
		calls.resolveDesignRepository.mockResolvedValue(null);
		const res = await POST(post({ action: "switch_to_git", repository: "other/repo", branch: "main", path: "alethia.yaml" }), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual(expect.objectContaining({ code: "repository_not_available" }));
		expect(calls.startSwitchToGit).not.toHaveBeenCalled();
	});

	it("cancels, answering what became of the pull request", async () => {
		const res = await POST(post({ action: "cancel_switch" }), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(expect.objectContaining({ cancelled_pull_request: { outcome: "closed", number: 3 } }));
	});

	it("switches back to the console with the confirmation as sent", async () => {
		expect((await POST(post({ action: "switch_to_ui", confirm: true }), params)).status).toBe(200);
		expect(calls.switchToUi).toHaveBeenCalledWith(ACTOR, PROJECT, true);
	});

	it("is 400 for a body of no known shape, a bad path or an extra key", async () => {
		for (const body of [
			"not json",
			{ action: "delete" },
			{ action: "switch_to_git", repository: "acme/shop", branch: "main", path: "../x.yaml" },
			{ action: "switch_to_git", repository: "acme", branch: "main", path: "a.yaml" },
			{ action: "cancel_switch", extra: 1 },
		]) {
			expect((await POST(post(body), params)).status).toBe(400);
		}
		expect(calls.resolveCliProjectAuthorized).not.toHaveBeenCalled();
	});

	it("answers a refusal by kind and code, and a PDP denial as 403", async () => {
		calls.switchToUi.mockRejectedValueOnce(new ActionRefusal("conflict", "Confirm it.", undefined, "confirmation_required"));
		const conflict = await POST(post({ action: "switch_to_ui", confirm: false }), params);
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({ error: "Confirm it.", code: "confirmation_required" });

		calls.switchToUi.mockRejectedValueOnce(new ForbiddenError("leave_git_mode", { type: "project", id: "p-1" }, "needs leave_git_mode"));
		expect((await POST(post({ action: "switch_to_ui", confirm: true }), params)).status).toBe(403);

		calls.readManagementState.mockRejectedValueOnce(new ActionRefusal("not-found", "Project not found."));
		expect((await GET(new Request("http://x"), params)).status).toBe(404);

		calls.cancelSwitchToGit.mockRejectedValueOnce(new Error("boom"));
		expect((await POST(post({ action: "cancel_switch" }), params)).status).toBe(500);
	});

	it("is 404 for a project the caller cannot edit", async () => {
		calls.resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await POST(post({ action: "cancel_switch" }), params)).status).toBe(404);
	});
});

describe("POST /api/cli/projects/:id/sync/retry", () => {
	const retry = () => RETRY(new Request("http://x", { method: "POST" }), params);

	it("retries the project resolved in the caller's org, behind project edit", async () => {
		calls.retrySync.mockResolvedValue({ ok: true, jobId: "j-1", created: true, mergeSha: "c".repeat(40), pullRequestNumber: 3, attempt: 1 });
		const res = await retry();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ job_id: "j-1", created: true, merge_sha: "c".repeat(40), pull_request_number: 3, attempt: 1 });
		expect(calls.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "edit", { type: "project" });
		expect(calls.retrySync).toHaveBeenCalledWith("org-a", PROJECT);
	});

	it("is 409 with the reason as its code when nothing failed, 404 for a missing project", async () => {
		calls.retrySync.mockResolvedValue({ ok: false, reason: "nothing_failed" });
		const res = await retry();
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual(expect.objectContaining({ code: "nothing_failed" }));
		calls.retrySync.mockResolvedValue({ ok: false, reason: "not_found" });
		expect((await retry()).status).toBe(404);
		calls.resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await retry()).status).toBe(404);
	});

	it("is 500 when the retry itself fails", async () => {
		calls.retrySync.mockRejectedValue(new Error("boom"));
		expect((await retry()).status).toBe(500);
	});
});
