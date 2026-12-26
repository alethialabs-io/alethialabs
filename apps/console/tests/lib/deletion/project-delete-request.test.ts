// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The project delete asked for outside the console (lib/deletion/project-delete-request.ts, #8877):
// the one path the CLI route and the MCP tool share. Founder ruling 2026-12-05, "same rules as
// release", asserted per session kind: a PERSON's own CLI login deletes directly through the console's
// delete; an agent (MCP OAuth, or a CLI request marked as made for one) and a service token get
// `approval_required`, a pending `delete_project` approval that names no environment and no job and is
// bound to the project's digest; once a person approved it the same call consumes it and deletes. A
// caller without `project:destroy` is refused, a project of another org is not found, and a blocked
// delete is refused with its list for every caller.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/approval-alerts", () => ({ raiseApprovalWaiting: vi.fn(), resolveApprovalWaiting: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/authz/activity", () => ({ recordAllowed: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn() }));
vi.mock("@/lib/approvals/enterprise-policy", () => ({ enterpriseAgentPolicy: vi.fn(async () => null) }));
vi.mock("@/lib/approvals/read", () => ({
	viewOf: vi.fn(async (_db: unknown, row: { id: string; status: string }) => ({ id: row.id, status: row.status })),
}));
vi.mock("@/lib/approvals/context", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/approvals/context")>();
	return { ...real, readProjectTarget: vi.fn() };
});
vi.mock("@/lib/deletion/list", () => ({ listDeleteBlockers: vi.fn() }));
vi.mock("@/lib/deletion/state-copies", () => ({ removeStateCopies: vi.fn(async () => undefined) }));
vi.mock("@/lib/deletion/project-delete", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/deletion/project-delete")>();
	return { ...real, readProjectDeleteSubject: vi.fn(), deleteProjectIn: vi.fn() };
});

import { readProjectTarget } from "@/lib/approvals/context";
import { getPdp } from "@/lib/authz";
import { recordAllowed } from "@/lib/authz/activity";
import type { Actor } from "@/lib/authz/types";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { applyApprovals, projects } from "@/lib/db/schema";
import type { DeleteBlocker } from "@/lib/deletion/blockers";
import { DeleteBlockedError } from "@/lib/deletion/blockers";
import { listDeleteBlockers } from "@/lib/deletion/list";
import {
	deleteProjectIn,
	type ProjectDeleteSubject,
	projectDeleteDigest,
	readProjectDeleteSubject,
} from "@/lib/deletion/project-delete";
import { requestProjectDelete } from "@/lib/deletion/project-delete-request";
import { removeStateCopies } from "@/lib/deletion/state-copies";
import { fakeExecutor, type FakeExecutor } from "../approvals/fake-executor";

const P = "11111111-1111-4111-8111-111111111111";
const APPROVAL = "44444444-4444-4444-8444-444444444444";
const SUBJECT: ProjectDeleteSubject = { projectId: P, orgId: "org-1", projectName: "shop", orgSlug: "acme" };
const DIGEST = projectDeleteDigest(SUBJECT, []);
const CALL = { projectId: P, confirmRef: "acme/shop", reason: "Moved to another org" };
const STATE_KEY = `projects/${P}/env-1/tofu.tfstate`;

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

const BLOCKER: DeleteBlocker = {
	kind: "environment",
	ref: "shop/prod",
	projectId: P,
	projectName: "shop",
	projectSlug: "shop",
	environmentId: "e-1",
	environmentName: "prod",
	status: "ACTIVE",
	resources: 47,
	cloudIdentityId: "ci-1",
	resolve: ["destroy", "release"],
};

let fake: FakeExecutor;
let allowed = true;
const pdpAsked: string[] = [];

/** The fake database for one call: the project is the org's, and `live` is the caller's own live request. */
function seed(over: { project?: unknown[]; live?: unknown[]; consumed?: unknown[] } = {}) {
	fake = fakeExecutor(
		new Map<unknown, unknown[][]>([
			[projects, [over.project ?? [{ id: P }]]],
			[applyApprovals, [over.live ?? []]],
		]),
		new Map<unknown, unknown[][]>([[applyApprovals, [over.consumed ?? [{ id: "new-approval", status: "pending" }]]]]),
	);
	vi.mocked(getServiceDb).mockReturnValue(
		Object.assign(fake.db, { transaction: (cb: (tx: unknown) => unknown) => cb(fake.db) }) as never,
	);
	vi.mocked(withActorScope).mockImplementation((async (_actor: Actor, cb: (tx: unknown) => unknown) => cb(fake.db)) as never);
}

beforeEach(() => {
	vi.clearAllMocks();
	allowed = true;
	pdpAsked.length = 0;
	vi.mocked(getPdp).mockReturnValue({
		can: vi.fn(async (_actor: Actor, action: string) => {
			pdpAsked.push(action);
			return { allowed };
		}),
	} as never);
	vi.mocked(readProjectDeleteSubject).mockResolvedValue(SUBJECT);
	vi.mocked(readProjectTarget).mockResolvedValue({ stage: "staging", name: "shop" });
	vi.mocked(listDeleteBlockers).mockResolvedValue([]);
	vi.mocked(deleteProjectIn).mockResolvedValue({ ok: true, name: "shop", stateKeys: [STATE_KEY] });
	seed();
});

/** The INSERTs into apply_approvals this call made. */
function approvalInserts() {
	return fake.writes.filter((w) => w.kind === "insert" && w.table === applyApprovals);
}

describe("a person's own CLI login deletes directly", () => {
	it("deletes through the console's delete, records it, and records nothing to approve", async () => {
		expect(await requestProjectDelete(PERSON_CLI, CALL)).toEqual({
			status: "deleted",
			projectName: "shop",
			approvalId: null,
			digestPrefix: DIGEST.slice(0, 8),
		});
		expect(deleteProjectIn).toHaveBeenCalledWith(fake.db, P);
		expect(withActorScope).toHaveBeenCalledWith(PERSON_CLI, expect.any(Function));
		expect(recordAllowed).toHaveBeenCalledWith(PERSON_CLI, "destroy", { type: "project", id: P }, { resourceName: "shop" });
		expect(approvalInserts()).toEqual([]);
		// The project's state objects go once the delete committed (#6927).
		expect(removeStateCopies).toHaveBeenCalledWith([STATE_KEY]);
		// The console's project-delete permission is the one asked.
		expect(pdpAsked).toEqual(["destroy"]);
	});
});

describe("an agent or a service token waits for a person", () => {
	it.each([
		["a CLI request marked as made for an agent", AGENT_VIA_CLI],
		["a service token", SERVICE_TOKEN],
		["an MCP agent", MCP_AGENT],
	])("%s gets approval_required with a delete_project approval that names no environment and no job", async (_label, actor) => {
		expect(await requestProjectDelete(actor, CALL)).toEqual({
			status: "approval_required",
			approval: { id: "new-approval", status: "pending" },
		});
		expect(deleteProjectIn).not.toHaveBeenCalled();
		expect(approvalInserts()).toHaveLength(1);
		expect(approvalInserts()[0]?.values).toMatchObject({
			org_id: "org-1",
			project_id: P,
			project_name: "shop",
			environment_id: null,
			plan_job_id: null,
			operation: "delete_project",
			plan_sha256: DIGEST,
			requester_user_id: "user-1",
			requester_credential: actor.credential,
			requester_credential_ref: actor.credentialRef ?? null,
			reason: "Moved to another org",
		});
	});

	it("returns the live pending request instead of a second one", async () => {
		seed({ live: [{ id: APPROVAL, status: "pending", plan_sha256: DIGEST }] });
		expect(await requestProjectDelete(SERVICE_TOKEN, CALL)).toEqual({
			status: "approval_required",
			approval: { id: APPROVAL, status: "pending" },
		});
		expect(approvalInserts()).toEqual([]);
		expect(deleteProjectIn).not.toHaveBeenCalled();
	});

	it("once a person approved it, consumes it and deletes, in the same transaction", async () => {
		seed({
			live: [{ id: APPROVAL, status: "approved", plan_sha256: DIGEST, approver_user_id: "owner-9", requester_user_id: "user-1" }],
			consumed: [{ id: APPROVAL }],
		});
		expect(await requestProjectDelete(MCP_AGENT, CALL)).toEqual({
			status: "deleted",
			projectName: "shop",
			approvalId: APPROVAL,
			digestPrefix: DIGEST.slice(0, 8),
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
		expect(deleteProjectIn).toHaveBeenCalledWith(fake.db, P);
		expect(withActorScope).not.toHaveBeenCalled();
		// Removed after the approval transaction returned, not inside it.
		expect(removeStateCopies).toHaveBeenCalledWith([STATE_KEY]);
	});

	it("an approval that expired or was used between the read and the consume deletes nothing", async () => {
		seed({
			live: [{ id: APPROVAL, status: "approved", plan_sha256: DIGEST, approver_user_id: "owner-9", requester_user_id: "user-1" }],
			consumed: [],
		});
		await expect(requestProjectDelete(SERVICE_TOKEN, CALL)).rejects.toMatchObject({ code: "not_pending" });
		expect(deleteProjectIn).not.toHaveBeenCalled();
	});

	it("a blocker that appeared after the approval refuses the delete and rolls the consume back with it", async () => {
		seed({
			live: [{ id: APPROVAL, status: "approved", plan_sha256: DIGEST, approver_user_id: "owner-9", requester_user_id: "user-1" }],
			consumed: [{ id: APPROVAL }],
		});
		vi.mocked(deleteProjectIn).mockResolvedValue({ ok: false, blockers: [BLOCKER] });
		await expect(requestProjectDelete(SERVICE_TOKEN, CALL)).rejects.toBeInstanceOf(DeleteBlockedError);
		expect(recordAllowed).not.toHaveBeenCalled();
		expect(removeStateCopies).not.toHaveBeenCalled();
	});

	it("an agent is refused outright on a production project while the org keeps agents off production", async () => {
		vi.mocked(readProjectTarget).mockResolvedValue({ stage: "production", name: "shop" });
		// The org's policy row: agents kept off production.
		const policyRow = {
			agent_access_enabled: true,
			agents_may_not_apply_to_production: true,
			require_different_approver: false,
			approval_ttl_minutes: 60,
			allowed_oauth_client_ids: null,
		};
		const { orgAgentPolicy } = await import("@/lib/db/schema");
		fake = fakeExecutor(new Map<unknown, unknown[][]>([[projects, [[{ id: P }]]], [orgAgentPolicy, [[policyRow]]]]));
		vi.mocked(getServiceDb).mockReturnValue(
			Object.assign(fake.db, { transaction: (cb: (tx: unknown) => unknown) => cb(fake.db) }) as never,
		);
		await expect(requestProjectDelete(MCP_AGENT, CALL)).rejects.toMatchObject({ code: "not_permitted" });
		expect(approvalInserts()).toEqual([]);
		expect(deleteProjectIn).not.toHaveBeenCalled();
	});
});

describe("refusals before anything is deleted or requested", () => {
	it("a caller without project:destroy (a non-owner) is refused", async () => {
		allowed = false;
		await expect(requestProjectDelete(PERSON_CLI, CALL)).rejects.toBeInstanceOf(ForbiddenError);
		expect(readProjectDeleteSubject).not.toHaveBeenCalled();
		expect(deleteProjectIn).not.toHaveBeenCalled();
		expect(approvalInserts()).toEqual([]);
	});

	it("a project of another org is not found, and the PDP is never asked about it", async () => {
		seed({ project: [] });
		await expect(requestProjectDelete(PERSON_CLI, CALL)).rejects.toMatchObject({ code: "not_found" });
		expect(pdpAsked).toEqual([]);
		expect(deleteProjectIn).not.toHaveBeenCalled();
	});

	it("a typed reference that is not org/project is refused", async () => {
		await expect(requestProjectDelete(PERSON_CLI, { ...CALL, confirmRef: "shop" })).rejects.toMatchObject({
			code: "confirmation_mismatch",
		});
		expect(deleteProjectIn).not.toHaveBeenCalled();
	});

	it("a blocked delete is refused with its list for every caller, and never becomes an approval", async () => {
		vi.mocked(listDeleteBlockers).mockResolvedValue([BLOCKER]);
		for (const actor of [PERSON_CLI, SERVICE_TOKEN, MCP_AGENT]) {
			seed();
			const err = await requestProjectDelete(actor, CALL).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(DeleteBlockedError);
			expect(err).toMatchObject({ code: "delete_blocked", blockers: [BLOCKER] });
			expect(approvalInserts()).toEqual([]);
			expect(deleteProjectIn).not.toHaveBeenCalled();
		}
	});
});
