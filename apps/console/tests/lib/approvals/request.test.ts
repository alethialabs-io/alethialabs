// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Requesting an approval (lib/approvals/request.ts): only against this org's succeeded, current plan
// with a digest and no failed verification, by a caller holding the verb; a deploy names an apply plan
// and a destroy names a destroy-mode plan (#7455); the row is bound to the requesting credential.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/approval-alerts", () => ({ raiseApprovalWaiting: vi.fn(), resolveApprovalWaiting: vi.fn() }));

const can = vi.fn();
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can }) }));
const enterprise = vi.hoisted((): EnterpriseSlot => ({ current: null }));
vi.mock("@/lib/approvals/enterprise-policy", () => ({ enterpriseAgentPolicy: async () => enterprise.current }));

import { raiseApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { ApprovalError } from "@/lib/approvals/refusal";
import { requestApproval } from "@/lib/approvals/request";
import type { Actor } from "@/lib/authz/types";
import { applyApprovals, jobs, orgAgentPolicy, projectEnvironments } from "@/lib/db/schema";
import { type EnterpriseSlot, fakeEnterprisePolicy } from "./fake-enterprise-policy";
import { fakeExecutor } from "./fake-executor";
import { ApprovalOutbox } from "@/lib/approvals/events";

const ORG = "00000000-0000-4000-8000-0000000000aa";
const PLAN = "00000000-0000-4000-8000-000000000030";
const DIGEST = "ab".repeat(32);
const AT = new Date("2026-11-24T10:00:00Z");
const TOKEN_ACTOR: Actor = { userId: "u1", orgId: ORG, credential: "service_token", credentialRef: "tok-1" };

function planRow(overrides: Record<string, unknown> = {}) {
	return {
		id: PLAN,
		org_id: ORG,
		project_id: "project",
		environment_id: "env",
		status: "SUCCESS",
		configuration_hash: "cfg",
		plan_sha256: DIGEST,
		execution_metadata: null,
		destroy_plan: false,
		...overrides,
	};
}

/** A current plan as the binding reads it (plan, nothing since, no newer plan). */
const current = (destroyPlan = false): unknown[][] => [
	[{ status: "SUCCESS", created_at: AT, plan_sha256: DIGEST, execution_metadata: null, destroy_plan: destroyPlan }],
	[],
	[],
];

function setup(
	plan: unknown[],
	jobReads: unknown[][] = current(),
	live: unknown[] = [{ id: "approval-1" }],
	policy: unknown[] = [],
) {
	return fakeExecutor(
		new Map<unknown, unknown[][]>([
			[jobs, [plan, ...jobReads]],
			[projectEnvironments, [[{ stage: "staging", name: "staging" }]]],
			[orgAgentPolicy, [policy]],
			[applyApprovals, [live]],
		]),
	);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
	const err = await p.then(
		() => null,
		(e: unknown) => e,
	);
	if (!(err instanceof ApprovalError)) throw new Error(`expected an ApprovalError, got ${String(err)}`);
	return err.code;
}

beforeEach(() => {
	enterprise.current = null;
	can.mockReset();
	can.mockResolvedValue({ allowed: true });
});

describe("requestApproval", () => {
	it("records a pending approval bound to the plan digest and the requesting token", async () => {
		const f = setup([planRow()]);
		await expect(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy", reason: "  first  " }, new ApprovalOutbox())).resolves.toEqual({
			id: "approval-1",
		});
		const insert = f.writes.find((w) => w.kind === "insert");
		expect(insert?.values).toEqual(
			expect.objectContaining({
				org_id: ORG,
				plan_job_id: PLAN,
				plan_sha256: DIGEST,
				requester_credential: "service_token",
				requester_credential_ref: "tok-1",
				reason: "first",
			}),
		);
		expect(can).toHaveBeenCalledWith(TOKEN_ACTOR, "deploy", { type: "project", id: "project" });
	});

	it("raises \"Waiting on a person\" for the pending approval it returns", async () => {
		vi.mocked(raiseApprovalWaiting).mockClear();
		const f = setup([planRow()], current(), [{ id: "approval-1", status: "pending" }]);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy", reason: "ship it" }, new ApprovalOutbox());
		expect(raiseApprovalWaiting).toHaveBeenCalledWith(
			expect.objectContaining({
				orgId: ORG,
				kind: "apply",
				id: "approval-1",
				title: "Approval needed to deploy an environment",
				summary: "ship it",
			}),
		);
	});

	it("raises nothing when the live approval it returns is already approved", async () => {
		vi.mocked(raiseApprovalWaiting).mockClear();
		const f = setup([planRow()], current(), [{ id: "approval-1", status: "approved" }]);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox());
		expect(raiseApprovalWaiting).not.toHaveBeenCalled();
	});

	it("reads another org's plan as not found", async () => {
		const f = setup([planRow({ org_id: "00000000-0000-4000-8000-0000000000bb" })]);
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox()))).toBe("not_found");
		expect(f.writes).toEqual([]);
	});

	it("reads a plan the caller may not deploy as not found", async () => {
		can.mockResolvedValue({ allowed: false });
		const f = setup([planRow()]);
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox()))).toBe("not_found");
	});

	it.each([
		["a plan that has not succeeded", planRow({ status: "PROCESSING" })],
		["a plan with no digest", planRow({ plan_sha256: null })],
		[
			"a plan that failed verification",
			planRow({ execution_metadata: { verify_receipt: { receipt: { verdict: "fail", plan_sha256: DIGEST } } } }),
		],
	])("refuses %s", async (_name, plan) => {
		const f = setup([plan]);
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox()))).toBe(
			"plan_not_approvable",
		);
		expect(f.writes).toEqual([]);
	});

	it("refuses a plan that is no longer current", async () => {
		const f = setup([planRow()], [[{ status: "SUCCESS", created_at: AT, plan_sha256: DIGEST, execution_metadata: null, destroy_plan: false }], [{ id: "later" }]]);
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox()))).toBe(
			"plan_not_approvable",
		);
	});

	it("refuses a destroy against an apply plan, writing nothing", async () => {
		const f = setup([planRow()]);
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "destroy" }, new ApprovalOutbox()))).toBe(
			"plan_not_approvable",
		);
		expect(f.writes).toEqual([]);
	});

	it("refuses a deploy against a destroy plan, writing nothing", async () => {
		const f = setup([planRow({ destroy_plan: true })], current(true));
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox()))).toBe(
			"plan_not_approvable",
		);
		expect(f.writes).toEqual([]);
	});

	it("refuses a destroy plan with no digest", async () => {
		const f = setup([planRow({ destroy_plan: true, plan_sha256: null })], current(true));
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "destroy" }, new ApprovalOutbox()))).toBe(
			"plan_not_approvable",
		);
	});

	it("refuses a destroy plan once something ran on the environment after it", async () => {
		const f = setup(
			[planRow({ destroy_plan: true })],
			[[{ status: "SUCCESS", created_at: AT, plan_sha256: DIGEST, execution_metadata: null, destroy_plan: true }], [{ id: "later" }]],
		);
		expect(await codeOf(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "destroy" }, new ApprovalOutbox()))).toBe(
			"plan_not_approvable",
		);
	});

	it("accepts a destroy against a current destroy plan, bound to its digest", async () => {
		const f = setup([planRow({ destroy_plan: true })], current(true));
		await expect(requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "destroy" }, new ApprovalOutbox())).resolves.toEqual({ id: "approval-1" });
		expect(can).toHaveBeenCalledWith(TOKEN_ACTOR, "destroy", { type: "project", id: "project" });
		const insert = f.writes.find((w) => w.kind === "insert");
		expect(insert?.values).toEqual(expect.objectContaining({ operation: "destroy", plan_job_id: PLAN, plan_sha256: DIGEST }));
	});
});

// AGT-L14: the OAuth client allow-list, asked through the enterprise agent policy.
describe("requestApproval — the OAuth client allow-list", () => {
	const ALLOW_LIST = [
		{
			agent_access_enabled: true,
			agents_may_not_apply_to_production: false,
			require_different_approver: false,
			approval_ttl_minutes: 60,
			allowed_oauth_client_ids: ["claude-code"],
		},
	];
	const oauth = (clientId: string): Actor => ({ userId: "u1", orgId: ORG, credential: "agent_oauth", credentialRef: clientId });

	it("refuses a client outside the list before anything is written", async () => {
		const fake = fakeEnterprisePolicy(true);
		enterprise.current = fake.policy;
		const f = setup([planRow()], current(), [{ id: "approval-1" }], ALLOW_LIST);
		expect(await codeOf(requestApproval(f.db, oauth("cursor"), { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox()))).toBe("not_permitted");
		expect(fake.oauthClientRefusal).toHaveBeenCalledWith(ORG, expect.objectContaining({ allowedOauthClientIds: ["claude-code"] }), "cursor");
		expect(f.writes).toEqual([]);
	});

	it("records the request of a listed client", async () => {
		enterprise.current = fakeEnterprisePolicy(true).policy;
		const f = setup([planRow()], current(), [{ id: "approval-1" }], ALLOW_LIST);
		await expect(requestApproval(f.db, oauth("claude-code"), { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox())).resolves.toEqual({
			id: "approval-1",
		});
	});

	it("records the request of any client when the organization is not entitled (unlicensed = core)", async () => {
		enterprise.current = fakeEnterprisePolicy(false).policy;
		const f = setup([planRow()], current(), [{ id: "approval-1" }], ALLOW_LIST);
		await expect(requestApproval(f.db, oauth("cursor"), { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox())).resolves.toEqual({
			id: "approval-1",
		});
	});

	it("does not ask about a credential that is not an OAuth client", async () => {
		const fake = fakeEnterprisePolicy(true);
		enterprise.current = fake.policy;
		const f = setup([planRow()], current(), [{ id: "approval-1" }], ALLOW_LIST);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, new ApprovalOutbox());
		expect(fake.oauthClientRefusal).not.toHaveBeenCalled();
	});
});

// #10688 (GP-X-04): the Activity rows a request causes are queued on the caller's outbox, written after
// the commit. "Asked" is recorded by the call whose insert created the row only; a repeat that answers
// the same live approval records nothing again. A live row it found expired is recorded as expired, by
// Alethia.
describe("requestApproval — the Activity rows it queues", () => {
	const ROW = {
		id: "approval-1",
		org_id: ORG,
		project_id: "project",
		environment_id: "env",
		plan_job_id: PLAN,
		plan_sha256: DIGEST,
		decision_reason: null,
		requester_user_id: "u1",
		requester_credential: "service_token",
		requester_credential_ref: "tok-1",
		approver_user_id: null,
		status: "pending",
		created_at: AT,
		decided_at: null,
		expires_at: AT,
	};

	/** The executor with RETURNING answers for the expire update, the supersede update and the insert. */
	function withReturning(expired: unknown[], inserted: unknown[]) {
		return fakeExecutor(
			new Map<unknown, unknown[][]>([
				[jobs, [[planRow()], ...current()]],
				[projectEnvironments, [[{ stage: "staging", name: "staging" }]]],
				[orgAgentPolicy, [[]]],
				[applyApprovals, [[{ id: "approval-1", status: "pending" }]]],
			]),
			new Map<unknown, unknown[][]>([[applyApprovals, [expired, [], inserted]]]),
		);
	}

	it("queues approval.requested, by the requesting token, when its insert created the row", async () => {
		const outbox = new ApprovalOutbox();
		const f = withReturning([], [ROW]);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, outbox);
		expect(outbox.pending).toEqual([
			{
				event: "approval.requested",
				actor: expect.objectContaining({ kind: "token", personId: "u1", credentialRef: "tok-1" }),
				approval: expect.objectContaining({ id: "approval-1", plan_sha256: DIGEST, plan_job_id: PLAN }),
			},
		]);
	});

	it("queues nothing for a repeat that answered the existing live approval", async () => {
		const outbox = new ApprovalOutbox();
		const f = withReturning([], []);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, outbox);
		expect(outbox.pending).toEqual([]);
	});

	it("queues approval.expired, by Alethia, for a live row it found past its expiry", async () => {
		const outbox = new ApprovalOutbox();
		const f = withReturning([{ ...ROW, id: "approval-old", status: "expired" }], [ROW]);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, outbox);
		expect(outbox.pending.map((e) => [e.event, e.approval.id, e.actor.kind])).toEqual([
			["approval.expired", "approval-old", "system"],
			["approval.requested", "approval-1", "token"],
		]);
	});

	it("a refused request queues nothing", async () => {
		const outbox = new ApprovalOutbox();
		const f = setup([planRow({ org_id: "00000000-0000-4000-8000-0000000000bb" })]);
		await requestApproval(f.db, TOKEN_ACTOR, { planJobId: PLAN, operation: "deploy" }, outbox).catch(() => undefined);
		expect(outbox.pending).toEqual([]);
	});
});
