// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The release asked for outside the console (lib/deletion/release-request.ts, CON-L14 PR 5, #6927):
// the one path the CLI route and the MCP tool share. Founder ruling 2026-12-04, asserted per session
// kind: a PERSON's own CLI login releases directly; an agent (MCP OAuth, or a CLI request marked as
// made for one) and a service token get `approval_required`, a pending `release` approval bound to
// the environment's last state-writing job and the bundle digest; once a person approved it the
// same call consumes it and releases with the APPROVER as `released_by`. A caller without
// `project:release` is refused before anything is read about the environment.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/approval-alerts", () => ({ raiseApprovalWaiting: vi.fn(), resolveApprovalWaiting: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/approvals/enterprise-policy", () => ({ enterpriseAgentPolicy: vi.fn(async () => null) }));
vi.mock("@/lib/approvals/read", () => ({
	viewOf: vi.fn(async (_db: unknown, row: { id: string; status: string }) => ({ id: row.id, status: row.status })),
}));
vi.mock("@/lib/deletion/release", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/deletion/release")>();
	return { ...real, readReleaseSubject: vi.fn(), buildHandover: vi.fn(), releaseEnvironment: vi.fn() };
});

import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { applyApprovals, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import { buildHandover, readReleaseSubject, type ReleaseSubject, releaseEnvironment } from "@/lib/deletion/release";
import { requestRelease } from "@/lib/deletion/release-request";
import { fakeExecutor, type FakeExecutor } from "../approvals/fake-executor";

const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";
const APPROVAL = "44444444-4444-4444-8444-444444444444";
const DIGEST = "a".repeat(64);
const SUBJECT: ReleaseSubject = {
	projectId: P,
	projectName: "shop",
	environmentId: E,
	environmentName: "prod",
	status: "ACTIVE",
	placementMode: "dedicated",
	iacVersion: "1.4.0",
	cloudIdentityId: "ci-1",
	provider: "aws",
	accountName: "123456789012",
};
const CALL = { projectId: P, environmentId: E, confirmRef: "shop/prod", reason: "Moving to our own pipeline", bundleSha256: DIGEST };

const PERSON_CLI: Actor = { userId: "user-1", orgId: "org-1", credential: "cli_session" };
const AGENT_VIA_CLI: Actor = { ...PERSON_CLI, onBehalfOfAgent: true };
const SERVICE_TOKEN: Actor = { userId: "user-1", orgId: "org-1", credential: "service_token", credentialRef: "tok-1" };
const MCP_AGENT: Actor = {
	userId: "user-1",
	orgId: "org-1",
	credential: "agent_oauth",
	credentialRef: "client-1",
	ceiling: { scopes: ["read", "destroy"], projectIds: null },
};

let fake: FakeExecutor;
let allowed = true;
let pdpAsked = 0;

/** The fake database for one call: the project is the org's, the env is staging, one deploy ran. */
function seed(over: { project?: unknown[]; job?: unknown[]; live?: unknown[]; consumed?: unknown[] } = {}) {
	fake = fakeExecutor(
		new Map<unknown, unknown[][]>([
			[projects, [over.project ?? [{ id: P }]]],
			[projectEnvironments, [[{ stage: "staging", name: "prod" }]]],
			[jobs, [over.job ?? [{ id: JOB }]]],
			[applyApprovals, [over.live ?? []]],
		]),
		new Map<unknown, unknown[][]>([
			[applyApprovals, [over.consumed ?? [{ id: "new-approval", status: "pending" }]]],
		]),
	);
	vi.mocked(getServiceDb).mockReturnValue(
		Object.assign(fake.db, { transaction: (cb: (tx: unknown) => unknown) => cb(fake.db) }) as never,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	allowed = true;
	pdpAsked = 0;
	vi.mocked(getPdp).mockReturnValue({
		can: vi.fn(async () => {
			pdpAsked += 1;
			return { allowed };
		}),
	} as never);
	vi.mocked(readReleaseSubject).mockResolvedValue(SUBJECT);
	vi.mocked(buildHandover).mockResolvedValue({
		bundle: { bytes: new Uint8Array([1]), sha256: DIGEST },
		resources: 47,
		fileName: "shop-prod-handover.tar.gz",
	});
	vi.mocked(releaseEnvironment).mockResolvedValue({ resources: 47 });
	seed();
});

/** The INSERTs into apply_approvals this call made. */
function approvalInserts() {
	return fake.writes.filter((w) => w.kind === "insert" && w.table === applyApprovals);
}

describe("a person's own CLI login releases directly", () => {
	it("releases with no approval, the person as releaser, and records nothing to approve", async () => {
		expect(await requestRelease(PERSON_CLI, CALL)).toEqual({
			status: "released",
			resources: 47,
			bundleSha256: DIGEST,
			approvalId: null,
		});
		expect(releaseEnvironment).toHaveBeenCalledWith(
			fake.db,
			PERSON_CLI,
			SUBJECT,
			{ reason: "Moving to our own pipeline", bundleSha256: DIGEST, approvalId: null },
			"user-1",
		);
		expect(approvalInserts()).toEqual([]);
	});
});

describe("an agent or a service token waits for a person", () => {
	it.each([
		["a CLI request marked as made for an agent", AGENT_VIA_CLI],
		["a service token", SERVICE_TOKEN],
		["an MCP agent", MCP_AGENT],
	])("%s gets approval_required with a release approval bound to the last state-writing job and the digest", async (_label, actor) => {
		const outcome = await requestRelease(actor, actor === MCP_AGENT ? { ...CALL, bundleSha256: null } : CALL);
		expect(outcome).toEqual({
			status: "approval_required",
			approval: { id: "new-approval", status: "pending" },
			bundleSha256: DIGEST,
		});
		expect(releaseEnvironment).not.toHaveBeenCalled();
		expect(approvalInserts()).toHaveLength(1);
		expect(approvalInserts()[0]?.values).toMatchObject({
			org_id: "org-1",
			project_id: P,
			environment_id: E,
			operation: "release",
			plan_job_id: JOB,
			plan_sha256: DIGEST,
			requester_user_id: "user-1",
			requester_credential: actor.credential,
			requester_credential_ref: actor.credentialRef ?? null,
			reason: "Moving to our own pipeline",
		});
	});

	it("returns the live pending request instead of a second one", async () => {
		seed({ live: [{ id: APPROVAL, status: "pending", plan_sha256: DIGEST }] });
		expect(await requestRelease(SERVICE_TOKEN, CALL)).toMatchObject({
			status: "approval_required",
			approval: { id: APPROVAL, status: "pending" },
		});
		expect(approvalInserts()).toEqual([]);
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});

	it("once a person approved it, consumes it and releases with the APPROVER as releaser", async () => {
		seed({
			live: [
				{
					id: APPROVAL,
					status: "approved",
					plan_sha256: DIGEST,
					approver_user_id: "owner-9",
					requester_user_id: "user-1",
					reason: "the approved reason",
				},
			],
			consumed: [{ id: APPROVAL }],
		});
		expect(await requestRelease(MCP_AGENT, { ...CALL, bundleSha256: null, reason: "a later call's reason" })).toEqual({
			status: "released",
			resources: 47,
			bundleSha256: DIGEST,
			approvalId: APPROVAL,
		});
		const consumed = fake.writes.some(
			(w) =>
				w.kind === "update" &&
				w.table === applyApprovals &&
				typeof w.values === "object" &&
				w.values !== null &&
				"status" in w.values &&
				w.values.status === "consumed",
		);
		expect(consumed).toBe(true);
		expect(releaseEnvironment).toHaveBeenCalledWith(
			fake.db,
			MCP_AGENT,
			SUBJECT,
			{ reason: "the approved reason", bundleSha256: DIGEST, approvalId: APPROVAL },
			"owner-9",
		);
	});

	it("an approval that expired or was used between the read and the consume releases nothing", async () => {
		seed({
			live: [{ id: APPROVAL, status: "approved", plan_sha256: DIGEST, approver_user_id: "owner-9", requester_user_id: "user-1" }],
			consumed: [],
		});
		await expect(requestRelease(SERVICE_TOKEN, CALL)).rejects.toMatchObject({ code: "not_pending" });
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});

	it("refuses an agent's release of an environment that never ran a deploy or a destroy", async () => {
		seed({ job: [] });
		await expect(requestRelease(MCP_AGENT, { ...CALL, bundleSha256: null })).rejects.toMatchObject({ code: "plan_not_approvable" });
		expect(approvalInserts()).toEqual([]);
	});
});

describe("refusals before anything is released or requested", () => {
	it("a caller without project:release (a non-owner) is refused", async () => {
		allowed = false;
		await expect(requestRelease(PERSON_CLI, CALL)).rejects.toBeInstanceOf(ForbiddenError);
		expect(readReleaseSubject).not.toHaveBeenCalled();
		expect(releaseEnvironment).not.toHaveBeenCalled();
		expect(approvalInserts()).toEqual([]);
	});

	it("a project of another org is not found, and the PDP is never asked about it", async () => {
		seed({ project: [] });
		await expect(requestRelease(PERSON_CLI, CALL)).rejects.toMatchObject({ code: "not_found" });
		expect(pdpAsked).toBe(0);
	});

	it("a typed reference that is not project/environment is refused", async () => {
		await expect(requestRelease(PERSON_CLI, { ...CALL, confirmRef: "prod" })).rejects.toMatchObject({
			code: "confirmation_mismatch",
		});
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});

	it("a bundle that no longer matches the state is stale", async () => {
		await expect(requestRelease(PERSON_CLI, { ...CALL, bundleSha256: "b".repeat(64) })).rejects.toMatchObject({
			code: "stale_bundle",
		});
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});

	it("an environment a job holds is refused for every caller", async () => {
		vi.mocked(readReleaseSubject).mockResolvedValue({ ...SUBJECT, status: "PROVISIONING" });
		for (const actor of [PERSON_CLI, SERVICE_TOKEN]) {
			seed();
			await expect(requestRelease(actor, CALL)).rejects.toMatchObject({ code: "conflict" });
			expect(approvalInserts()).toEqual([]);
		}
		expect(releaseEnvironment).not.toHaveBeenCalled();
	});
});
