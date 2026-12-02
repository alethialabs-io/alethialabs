// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// POST /api/cli/projects/:id/changes/pull-request (#8481) — what `alethia changes open-pr` calls. The
// guard, the project resolver and the change-PR request are mocked at their boundary, so these pin
// what the route asks of them (the verb, the resolved project, the CLI marker) and how it answers.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangePullRequestRequest } from "@/lib/git/change-pr/request";

const authorizeCli = vi.fn();
vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: (req: Request, action: string, resource: unknown) => authorizeCli(req, action, resource),
}));
const resolveCliProjectAuthorized = vi.fn();
vi.mock("@/lib/cli/project-access", () => ({
	resolveCliProjectAuthorized: (actor: unknown, id: string, action: string) => resolveCliProjectAuthorized(actor, id, action),
}));
const requestChangePullRequest = vi.fn<(actor: unknown, projectId: string, origin: unknown) => Promise<ChangePullRequestRequest>>();
vi.mock("@/lib/git/change-pr/request", () => ({
	requestChangePullRequest: (actor: unknown, projectId: string, origin: unknown) => requestChangePullRequest(actor, projectId, origin),
}));

import { POST } from "@/app/api/cli/projects/[id]/changes/pull-request/route";

const ACTOR = { userId: "u-1", orgId: "org-a" };
const PROJECT = "44444444-4444-4444-8444-444444444444";
const params = { params: Promise.resolve({ id: "boutique" }) };

/** The POST the CLI sends. */
function post(): Request {
	return new Request("http://x/api/cli/projects/boutique/changes/pull-request", { method: "POST" });
}

beforeEach(() => {
	authorizeCli.mockReset().mockResolvedValue({ actor: ACTOR });
	resolveCliProjectAuthorized.mockReset().mockResolvedValue({ id: PROJECT, project_name: "boutique" });
	requestChangePullRequest.mockReset();
});

describe("POST /api/cli/projects/:id/changes/pull-request", () => {
	it("asks project edit, resolves the project, and marks the request as the CLI's", async () => {
		requestChangePullRequest.mockResolvedValue({
			ok: true, jobId: "job-1", branch: "alethia/change-p-abc", created: true, state: "rendering", pullRequest: null,
		});
		const res = await POST(post(), params);
		expect(authorizeCli).toHaveBeenCalledWith(expect.any(Request), "edit", { type: "project" });
		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(ACTOR, "boutique", "edit");
		expect(requestChangePullRequest).toHaveBeenCalledWith(ACTOR, PROJECT, { openedVia: "cli" });
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({
			project_id: PROJECT,
			job_id: "job-1",
			branch: "alethia/change-p-abc",
			created: true,
			state: "rendering",
			pull_request: null,
		});
	});

	it("answers 200 with the pull request when the same staged state already opened it", async () => {
		requestChangePullRequest.mockResolvedValue({
			ok: true, jobId: "job-1", branch: "b", created: false, state: "opened",
			pullRequest: { number: 7, url: "https://github.com/o/r/pull/7", conflict: "none" },
		});
		const res = await POST(post(), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			created: false, state: "opened", pull_request: { number: 7, url: "https://github.com/o/r/pull/7", conflict: "none" },
		});
	});

	it("refuses a project state with 409, its code, sentence, hint and kinds", async () => {
		requestChangePullRequest.mockResolvedValue({
			ok: false, reason: "component_conflict", kinds: ["prod/database"], message: "Both change it (prod/database)", hint: "Re-stage",
		});
		const res = await POST(post(), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: "Both change it (prod/database)", code: "component_conflict", hint: "Re-stage", kinds: ["prod/database"],
		});
	});

	it("answers a project the writer cannot see with 404", async () => {
		requestChangePullRequest.mockResolvedValue({ ok: false, reason: "not_found", kinds: [], message: "Project not found.", hint: null });
		const res = await POST(post(), params);
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ code: "not_found" });
	});

	it("answers 404 without starting anything when the project does not resolve", async () => {
		resolveCliProjectAuthorized.mockResolvedValue(null);
		const res = await POST(post(), params);
		expect(res.status).toBe(404);
		expect(requestChangePullRequest).not.toHaveBeenCalled();
	});

	it("returns the guard's answer when the caller may not edit", async () => {
		authorizeCli.mockResolvedValue({ error: new Response(null, { status: 403 }) });
		const res = await POST(post(), params);
		expect(res.status).toBe(403);
		expect(requestChangePullRequest).not.toHaveBeenCalled();
	});
});
