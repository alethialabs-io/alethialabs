// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GET/POST /api/cli/projects/:id/release (CON-L14 PR 5, #6927): what `alethia project env release`
// calls. The guard, the resolvers and the release path are mocked at their boundary; these pin
//   - the session kind the route hands the shared release path: a device login is a `cli_session`
//     (a person, released directly), a service token stays a service token, and a request marked as
//     made for an agent carries `onBehalfOfAgent` — the two that get `approval_required`;
//   - that a caller without `project:release` (a non-owner) is refused 403 before anything runs;
//   - the wire shape of both outcomes, and how a refusal reads;
//   - that a release a running job holds answers `delete_blocked` with the one blocker list (#8834),
//     on the download and on the release, and every other refusal stays `conflict`.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/approval-alerts", () => ({ raiseApprovalWaiting: vi.fn(), resolveApprovalWaiting: vi.fn() }));

vi.mock("server-only", () => ({}));
const db = vi.hoisted(() => ({
	withActorScope: vi.fn(async (_actor: unknown, fn: (tx: unknown) => unknown) => fn({ tx: true })),
	listDeleteBlockers: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ withActorScope: db.withActorScope, getServiceDb: vi.fn() }));
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: db.listDeleteBlockers }));

const calls = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	cliMayActOnProject: vi.fn(),
	resolveCliProjectAuthorized: vi.fn(),
	resolveCliEnvironment: vi.fn(),
	requestRelease: vi.fn(),
	downloadHandoverFor: vi.fn(),
	approvePathForOrg: vi.fn(),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: calls.authorizeCli }));
vi.mock("@/lib/cli/project-access", () => ({
	cliMayActOnProject: calls.cliMayActOnProject,
	resolveCliProjectAuthorized: calls.resolveCliProjectAuthorized,
}));
vi.mock("@/lib/cli/resolve-project", () => ({ resolveCliEnvironment: calls.resolveCliEnvironment }));
vi.mock("@/lib/deletion/release-request", () => ({
	requestRelease: calls.requestRelease,
	downloadHandoverFor: calls.downloadHandoverFor,
}));
vi.mock("@/lib/approvals/http", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/approvals/http")>();
	return { ...actual, approvePathForOrg: calls.approvePathForOrg };
});
vi.mock("@/lib/deletion/release", () => ({
	releaseRef: (s: { projectName: string; environmentName: string }) => `${s.projectName}/${s.environmentName}`,
	ReleaseRefusedError: class ReleaseRefusedError extends Error {
		readonly code: string;
		constructor(code: string, message: string) {
			super(message);
			this.code = code;
		}
	},
}));

import { GET, POST } from "@/app/api/cli/projects/[id]/release/route";
import { ApprovalError } from "@/lib/approvals/refusal";
import { ReleaseRefusedError } from "@/lib/deletion/release";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ENV = "22222222-2222-4222-8222-222222222222";
const APPROVAL = "44444444-4444-4444-8444-444444444444";
const DIGEST = "a".repeat(64);
const ACTOR = { userId: "u-1", orgId: "org-a", credential: "session" };
const params = { params: Promise.resolve({ id: "shop" }) };
const BODY = { env: "prod", confirm: "shop/prod", reason: "Moving to our own pipeline", bundle_sha256: DIGEST };

/** A POST carrying `body`, with extra request headers. */
function post(body: unknown, headers: Record<string, string> = {}): Request {
	return new Request("http://x/api/cli/projects/shop/release", {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

/** The actor the route handed the release path. */
function releasedAs(): Record<string, unknown> {
	return calls.requestRelease.mock.calls[0]?.[0];
}

/** A blocker the one list answers for an environment a job holds. */
const WAITING = {
	kind: "environment",
	ref: "shop/prod",
	projectId: PROJECT,
	projectName: "shop",
	projectSlug: "shop",
	environmentId: ENV,
	environmentName: "prod",
	status: "PROVISIONING",
	resources: null,
	cloudIdentityId: null,
	resolve: ["wait"],
};

beforeEach(() => {
	for (const fn of Object.values(calls)) fn.mockReset();
	db.listDeleteBlockers.mockReset();
	db.listDeleteBlockers.mockResolvedValue([]);
	calls.authorizeCli.mockResolvedValue({ actor: ACTOR, credential: "session", orgScope: ["org-a"] });
	calls.resolveCliProjectAuthorized.mockResolvedValue({ id: PROJECT });
	calls.cliMayActOnProject.mockResolvedValue(true);
	calls.resolveCliEnvironment.mockResolvedValue({ id: ENV, name: "prod", stage: "production" });
	calls.approvePathForOrg.mockImplementation(async (_org: string, id: string) => `/acme/~/approvals?selected=${id}`);
	calls.requestRelease.mockResolvedValue({ status: "released", resources: 47, bundleSha256: DIGEST, approvalId: null });
});

describe("POST — the session kind decides who waits", () => {
	it("a person's device login is a cli_session and is released directly", async () => {
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "released", resources: 47, bundle_sha256: DIGEST, approval_id: null });
		expect(releasedAs()).toMatchObject({ credential: "cli_session", userId: "u-1", orgId: "org-a" });
		expect(releasedAs()).not.toHaveProperty("onBehalfOfAgent");
		expect(calls.requestRelease.mock.calls[0]?.[1]).toEqual({
			projectId: PROJECT,
			environmentId: ENV,
			confirmRef: "shop/prod",
			reason: "Moving to our own pipeline",
			bundleSha256: DIGEST,
		});
	});

	it("a service token stays a service token and gets approval_required with the page to approve at", async () => {
		calls.authorizeCli.mockResolvedValue({ actor: ACTOR, credential: "service_token", serviceTokenId: "tok-1", orgScope: ["org-a"] });
		calls.requestRelease.mockResolvedValue({
			status: "approval_required",
			bundleSha256: DIGEST,
			approval: {
				id: APPROVAL,
				status: "pending",
				operation: "release",
				project_id: PROJECT,
				environment_id: ENV,
				plan_job_id: "33333333-3333-4333-8333-333333333333",
				digest_prefix: "aaaaaaaa",
				expires_at: "2026-12-04T12:00:00.000Z",
				decided_at: null,
				decision_reason: null,
				consumed_job_id: null,
			},
		});
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			status: "approval_required",
			bundle_sha256: DIGEST,
			approve_path: `/acme/~/approvals?selected=${APPROVAL}`,
			approval: { id: APPROVAL, status: "pending", operation: "release", digest_prefix: "aaaaaaaa" },
		});
		// The wire carries only what the CLI's Approval struct decodes.
		expect(body.approval).not.toHaveProperty("decision_reason");
		expect(releasedAs()).toMatchObject({ credential: "service_token", credentialRef: "tok-1" });
	});

	it("a request `alethia mcp` made for an agent is marked, so the release path holds it for approval", async () => {
		await POST(post(BODY, { "X-Alethia-Agent": "claude-code", "X-Alethia-Agent-Tool": "project_env_release" }), params);
		expect(releasedAs()).toMatchObject({ credential: "cli_session", onBehalfOfAgent: true });
	});
});

describe("POST — refusals", () => {
	it("a non-owner without project:release is refused 403 and nothing is asked of the release path", async () => {
		calls.cliMayActOnProject.mockResolvedValue(false);
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "forbidden" });
		expect(calls.cliMayActOnProject).toHaveBeenCalledWith(expect.objectContaining({ userId: "u-1" }), PROJECT, "release");
		expect(calls.requestRelease).not.toHaveBeenCalled();
	});

	it("a project this caller cannot see, or an environment it does not have, is 404", async () => {
		calls.resolveCliProjectAuthorized.mockResolvedValue(null);
		expect((await POST(post(BODY), params)).status).toBe(404);
		calls.resolveCliProjectAuthorized.mockResolvedValue({ id: PROJECT });
		calls.resolveCliEnvironment.mockResolvedValue(null);
		expect((await POST(post(BODY), params)).status).toBe(404);
		expect(calls.requestRelease).not.toHaveBeenCalled();
	});

	it("a body without a reason, an environment or a bundle digest is 400", async () => {
		for (const bad of [{ ...BODY, reason: " " }, { ...BODY, env: "" }, { ...BODY, bundle_sha256: "abc" }]) {
			expect((await POST(post(bad), params)).status).toBe(400);
		}
		expect(calls.requestRelease).not.toHaveBeenCalled();
	});

	it("answers the release path's refusals with their codes", async () => {
		calls.requestRelease.mockRejectedValueOnce(new ReleaseRefusedError("stale_bundle", "Download it again."));
		let res = await POST(post(BODY), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "Download it again.", code: "stale_bundle" });

		calls.requestRelease.mockRejectedValueOnce(new ApprovalError("confirmation_mismatch", "Type shop/prod to release it."));
		res = await POST(post(BODY), params);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "confirmation_mismatch" });
	});
});

describe("GET — the handover bundle", () => {
	it("answers the bytes with the digest and resource count in headers", async () => {
		calls.downloadHandoverFor.mockResolvedValue({
			subject: { projectName: "shop", environmentName: "prod" },
			handover: { bundle: { bytes: new Uint8Array([1, 2, 3]), sha256: DIGEST }, resources: 47, fileName: "shop-prod-handover.tar.gz" },
		});
		const res = await GET(new Request("http://x/api/cli/projects/shop/release?env=prod"), params);
		expect(res.status).toBe(200);
		expect(res.headers.get("X-Alethia-Bundle-Sha256")).toBe(DIGEST);
		expect(res.headers.get("X-Alethia-Bundle-Resources")).toBe("47");
		expect(res.headers.get("Content-Type")).toBe("application/gzip");
		expect(res.headers.get("X-Alethia-Release-Ref")).toBe("shop/prod");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
		expect(calls.downloadHandoverFor).toHaveBeenCalledWith(ACTOR, PROJECT, ENV);
	});

	it("needs ?env= and project:release", async () => {
		expect((await GET(new Request("http://x/api/cli/projects/shop/release"), params)).status).toBe(400);
		calls.cliMayActOnProject.mockResolvedValue(false);
		expect((await GET(new Request("http://x/api/cli/projects/shop/release?env=prod"), params)).status).toBe(403);
		expect(calls.downloadHandoverFor).not.toHaveBeenCalled();
	});
});

describe("a release a running job holds is delete_blocked (#8834)", () => {
	const JOB_RUNNING = "A job is running on this environment. Wait for it to finish, or cancel it, before releasing.";

	/** The `delete_blocked` body for {@link WAITING}, in the dialog's words. */
	const blockedBody = {
		error: JOB_RUNNING,
		code: "delete_blocked",
		blockers: [
			{
				kind: "environment",
				ref: "shop/prod",
				project_id: PROJECT,
				project_name: "shop",
				environment_id: ENV,
				environment_name: "prod",
				runner_id: null,
				status: "PROVISIONING",
				resources: null,
				resolve: ["wait"],
				facts: "A job is running on it",
				reason: "It cannot be released or destroyed until the job finishes. Wait for it, or cancel it from the job.",
			},
		],
	};

	it("the download answers 409 delete_blocked with the environment's blocker list", async () => {
		calls.downloadHandoverFor.mockRejectedValueOnce(new ReleaseRefusedError("conflict", JOB_RUNNING));
		db.listDeleteBlockers.mockResolvedValueOnce([WAITING]);
		const res = await GET(new Request("http://x/api/cli/projects/shop/release?env=prod"), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual(blockedBody);
		// The list is the one list, asked for exactly this environment, never re-derived.
		expect(db.listDeleteBlockers).toHaveBeenCalledWith({ tx: true }, { kind: "environment", projectId: PROJECT, environmentId: ENV });
	});

	it("the release answers the same", async () => {
		calls.requestRelease.mockRejectedValueOnce(new ReleaseRefusedError("conflict", JOB_RUNNING));
		db.listDeleteBlockers.mockResolvedValueOnce([WAITING]);
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual(blockedBody);
	});

	it("a conflict no running job explains stays conflict, with no list", async () => {
		calls.requestRelease.mockRejectedValueOnce(new ReleaseRefusedError("conflict", "This environment is destroyed."));
		const res = await POST(post(BODY), params);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "This environment is destroyed.", code: "conflict" });
	});

	it("a stale bundle never reads the list", async () => {
		calls.requestRelease.mockRejectedValueOnce(new ReleaseRefusedError("stale_bundle", "Download it again."));
		await POST(post(BODY), params);
		expect(db.listDeleteBlockers).not.toHaveBeenCalled();
	});
});
