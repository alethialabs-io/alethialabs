// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET/POST /api/cli/projects/:id/delete (#8877): what `alethia project delete` calls. The guard, the
// resolvers and the delete path are mocked at their boundary; these pin
//   - the session kind the route hands the shared delete path: a device login is a `cli_session` (a
//     person, deleted directly), a service token stays a service token, and a request marked as made
//     for an agent carries `onBehalfOfAgent` — the two that get `approval_required`;
//   - that a caller without `project:destroy` (a non-owner) is refused 403 before anything runs, and a
//     project of another org is 404;
//   - that a blocked delete answers `delete_blocked` with the list (the CLI exits 7), on the preview
//     and on the delete;
//   - the wire shape of both outcomes.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/approval-alerts", () => ({ raiseApprovalWaiting: vi.fn(), resolveApprovalWaiting: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn(), getServiceDb: vi.fn() }));

const calls = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	cliMayActOnProject: vi.fn(),
	resolveCliProjectAuthorized: vi.fn(),
	requestProjectDelete: vi.fn(),
	previewProjectDelete: vi.fn(),
	approvePathForOrg: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: calls.authorizeCli }));
vi.mock("@/lib/cli/project-access", () => ({
	cliMayActOnProject: calls.cliMayActOnProject,
	resolveCliProjectAuthorized: calls.resolveCliProjectAuthorized,
}));
vi.mock("@/lib/deletion/project-delete-request", () => ({
	requestProjectDelete: calls.requestProjectDelete,
	previewProjectDelete: calls.previewProjectDelete,
}));
vi.mock("@/lib/approvals/http", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/approvals/http")>();
	return { ...actual, approvePathForOrg: calls.approvePathForOrg };
});

import { GET, POST } from "@/app/api/cli/projects/[id]/delete/route";
import { ApprovalError } from "@/lib/approvals/refusal";
import { ForbiddenError } from "@/lib/authz/types";
import { type DeleteBlocker, DeleteBlockedError } from "@/lib/deletion/blockers";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const APPROVAL = "44444444-4444-4444-8444-444444444444";
const ACTOR = { userId: "u-1", orgId: "org-a", credential: "session" };
const params = { params: Promise.resolve({ id: "shop" }) };
const BODY = { confirm: "acme/shop", reason: "Moved to another org" };

/** A POST carrying `body`, with extra request headers. */
function post(body: unknown, headers: Record<string, string> = {}): Request {
	return new Request("http://x/api/cli/projects/shop/delete", { method: "POST", headers, body: JSON.stringify(body) });
}

/** The GET the CLI sends before it confirms. */
function get(): Request {
	return new Request("http://x/api/cli/projects/shop/delete");
}

/** The actor the route handed the delete path. */
function deletedAs(): Record<string, unknown> {
	return calls.requestProjectDelete.mock.calls[0]?.[0];
}

/** An environment that still runs: it blocks the delete. */
const RUNNING: DeleteBlocker = {
	kind: "environment",
	ref: "shop/prod",
	projectId: PROJECT,
	projectName: "shop",
	projectSlug: "shop",
	environmentId: "22222222-2222-4222-8222-222222222222",
	environmentName: "prod",
	status: "ACTIVE",
	resources: 47,
	cloudIdentityId: null,
	resolve: ["destroy", "release"],
};

beforeEach(() => {
	for (const fn of Object.values(calls)) fn.mockReset();
	calls.authorizeCli.mockResolvedValue({ actor: ACTOR, credential: "session", orgScope: ["org-a"] });
	calls.resolveCliProjectAuthorized.mockResolvedValue({ id: PROJECT });
	calls.cliMayActOnProject.mockResolvedValue(true);
	calls.approvePathForOrg.mockImplementation(async (_org: string, id: string) => `/acme/~/approvals?selected=${id}`);
	calls.previewProjectDelete.mockResolvedValue({
		subject: { projectId: PROJECT, orgId: "org-a", projectName: "shop", orgSlug: "acme" },
		ref: "acme/shop",
		blockers: [],
	});
	calls.requestProjectDelete.mockResolvedValue({ status: "deleted", projectName: "shop", approvalId: null, digestPrefix: "bbbbbbbb" });
});

describe("GET — what the CLI confirms against", () => {
	it("answers the project and the org/project to type while nothing blocks it", async () => {
		const res = await GET(get(), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ project_id: PROJECT, project_name: "shop", ref: "acme/shop" });
		expect(calls.cliMayActOnProject).toHaveBeenCalledWith(ACTOR, PROJECT, "destroy");
	});

	it("answers delete_blocked with the list while anything blocks it (the CLI exits 7)", async () => {
		calls.previewProjectDelete.mockResolvedValue({
			subject: { projectId: PROJECT, orgId: "org-a", projectName: "shop", orgSlug: "acme" },
			ref: "acme/shop",
			blockers: [RUNNING],
		});
		const res = await GET(get(), params);
		expect(res.status).toBe(409);
		const body = await res.json();
		expect(body).toMatchObject({ code: "delete_blocked", blockers: [{ kind: "environment", ref: "shop/prod", status: "ACTIVE" }] });
		expect(body.blockers).toHaveLength(1);
	});

	it("refuses a non-owner 403 and a project of another org 404", async () => {
		calls.cliMayActOnProject.mockResolvedValue(false);
		expect((await GET(get(), params)).status).toBe(403);
		calls.cliMayActOnProject.mockResolvedValue(true);
		calls.resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await GET(get(), params)).status).toBe(404);
		expect(calls.previewProjectDelete).not.toHaveBeenCalled();
	});
});

describe("POST — the session kind decides who waits", () => {
	it("a person's device login is a cli_session and is deleted directly", async () => {
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "deleted", project_id: PROJECT, project_name: "shop", approval_id: null });
		expect(deletedAs()).toMatchObject({ credential: "cli_session", userId: "u-1", orgId: "org-a" });
		expect(deletedAs()).not.toHaveProperty("onBehalfOfAgent");
		expect(calls.requestProjectDelete.mock.calls[0]?.[1]).toEqual({
			projectId: PROJECT,
			confirmRef: "acme/shop",
			reason: "Moved to another org",
		});
	});

	it("a service token stays a service token and gets approval_required with the page to approve at", async () => {
		calls.authorizeCli.mockResolvedValue({ actor: ACTOR, credential: "service_token", serviceTokenId: "tok-1", orgScope: ["org-a"] });
		calls.requestProjectDelete.mockResolvedValue({
			status: "approval_required",
			approval: {
				id: APPROVAL,
				status: "pending",
				operation: "delete_project",
				project_id: PROJECT,
				environment_id: null,
				plan_job_id: null,
				digest_prefix: "bbbbbbbb",
				expires_at: "2026-12-05T12:00:00.000Z",
				decided_at: null,
				decision_reason: null,
				consumed_job_id: null,
			},
		});
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({
			status: "approval_required",
			approve_path: `/acme/~/approvals?selected=${APPROVAL}`,
			approval: {
				id: APPROVAL,
				status: "pending",
				operation: "delete_project",
				project_id: PROJECT,
				environment_id: null,
				plan_job_id: null,
				digest_prefix: "bbbbbbbb",
				expires_at: "2026-12-05T12:00:00.000Z",
				decided_at: null,
				consumed_job_id: null,
			},
		});
		expect(deletedAs()).toMatchObject({ credential: "service_token", credentialRef: "tok-1" });
	});

	it("a request `alethia mcp` made for an agent is marked, so the delete path holds it for approval", async () => {
		await POST(post(BODY, { "X-Alethia-Agent": "claude-code", "X-Alethia-Agent-Tool": "project_delete" }), params);
		expect(deletedAs()).toMatchObject({ credential: "cli_session", onBehalfOfAgent: true });
	});
});

describe("POST — refusals", () => {
	it("a non-owner without project:destroy is refused 403 and nothing is asked of the delete path", async () => {
		calls.cliMayActOnProject.mockResolvedValue(false);
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "forbidden" });
		expect(calls.requestProjectDelete).not.toHaveBeenCalled();
	});

	it("a project of another org (one this caller cannot see) is 404", async () => {
		calls.resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await POST(post(BODY), params)).status).toBe(404);
		expect(calls.requestProjectDelete).not.toHaveBeenCalled();
	});

	it("a body without a confirmation is 400", async () => {
		for (const bad of [{}, { confirm: " " }, { confirm: "acme/shop", reason: "x".repeat(501) }]) {
			expect((await POST(post(bad), params)).status).toBe(400);
		}
		expect(calls.requestProjectDelete).not.toHaveBeenCalled();
	});

	it("answers the delete path's refusals with their codes", async () => {
		calls.requestProjectDelete.mockRejectedValueOnce(new DeleteBlockedError("project", [RUNNING]));
		let res = await POST(post(BODY), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: "delete_blocked", blockers: [{ ref: "shop/prod" }] });

		calls.requestProjectDelete.mockRejectedValueOnce(new ApprovalError("confirmation_mismatch", "Type acme/shop to delete it."));
		res = await POST(post(BODY), params);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "Type acme/shop to delete it.", code: "confirmation_mismatch" });

		calls.requestProjectDelete.mockRejectedValueOnce(new ForbiddenError("destroy", { type: "project", id: PROJECT }, "project:destroy"));
		res = await POST(post(BODY), params);
		expect(res.status).toBe(403);
	});
});
