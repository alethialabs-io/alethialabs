// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G6 (#6880): the approval a merge leads to goes through the approval engine.
//   - The loop REQUESTS it like any credential (`requestApproval`); only with a merger is it decided,
//     as that person, and only when the policy re-read a console decision makes would allow it.
//   - Without a merger, or when the policy refuses the merger, it stays PENDING: a console request.
//   - The sync check renders from its allow-list only.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/approval-alerts", () => ({ raiseApprovalWaiting: vi.fn(), resolveApprovalWaiting: vi.fn() }));

const state: { updated: Array<Record<string, unknown>>; returned: Array<{ id: string }> } = { updated: [], returned: [] };

/** The fake transaction: records the approval update. */
const tx = {
	update: () => ({
		set: (values: Record<string, unknown>) => ({
			where: () => ({
				returning: async () => {
					state.updated.push(values);
					return state.returned;
				},
			}),
		}),
	}),
};

vi.mock("@/lib/db", () => ({
	withActorScope: vi.fn(async (_actor: unknown, fn: (t: unknown) => Promise<unknown>) => fn(tx)),
	getServiceDb: vi.fn(),
	withScope: vi.fn(),
}));
vi.mock("@/lib/approvals/request", () => ({ requestApproval: vi.fn() }));
vi.mock("@/lib/approvals/decidable", () => ({ readApproveBlock: vi.fn() }));

import { readApproveBlock } from "@/lib/approvals/decidable";
import { requestApproval } from "@/lib/approvals/request";
import { ApprovalOutbox } from "@/lib/approvals/events";
import type { Actor } from "@/lib/authz/types";
import type { ApplyApproval } from "@/lib/db/schema/agent-surface";
import { requestMergeApproval } from "@/lib/git/sync/approval";
import { renderSyncCheck, type SyncCheckInput } from "@/lib/git/sync/summary";

const ACTOR: Actor = { userId: "installer", orgId: "org-a", credential: "cli_session" };

/** A requested approval row in `status`. */
function approval(status: ApplyApproval["status"]): ApplyApproval {
	const now = new Date();
	return {
		id: "appr-1",
		org_id: "org-a",
		project_id: "proj-1",
		project_name: null,
		environment_id: "env-1",
		operation: "deploy",
		plan_job_id: "plan-1",
		plan_sha256: "f".repeat(64),
		config_hash: null,
		requester_user_id: "installer",
		requester_credential: "cli_session",
		requester_credential_ref: null,
		reason: null,
		status,
		approver_user_id: null,
		approver_session_id: null,
		decided_at: null,
		decision_reason: null,
		expires_at: now,
		consumed_at: null,
		consumed_job_id: null,
		created_at: now,
		updated_at: now,
	};
}

beforeEach(() => {
	state.updated = [];
	state.returned = [{ id: "appr-1" }];
	vi.mocked(requestApproval).mockReset();
	vi.mocked(readApproveBlock).mockReset();
});

describe("the approval of a merge", () => {
	it("is requested by the loop and decided by the merger when the policy allows the merger", async () => {
		vi.mocked(requestApproval).mockResolvedValue(approval("pending"));
		vi.mocked(readApproveBlock).mockResolvedValue(null);
		expect(await requestMergeApproval(ACTOR, "plan-1", "alice-user", "Merged pull request #12")).toEqual({
			approvalId: "appr-1",
			approved: true,
		});
		expect(requestApproval).toHaveBeenCalledWith(
			tx,
			ACTOR,
			{ planJobId: "plan-1", operation: "deploy", reason: "Merged pull request #12" },
			expect.any(ApprovalOutbox),
		);
		expect(readApproveBlock).toHaveBeenCalledWith(tx, expect.objectContaining({ id: "appr-1" }), "alice-user");
		expect(state.updated).toEqual([expect.objectContaining({ status: "approved", approver_user_id: "alice-user" })]);
		// #10688: the merger's decision is an Activity row, by the merger as a person, through git.
		const outbox = vi.mocked(requestApproval).mock.calls[0]?.[3];
		if (!(outbox instanceof ApprovalOutbox)) throw new Error("no outbox handed to the engine");
		expect(outbox.pending).toEqual([
			expect.objectContaining({
				event: "approval.approved",
				actor: expect.objectContaining({ kind: "person", personId: "alice-user", via: "git" }),
				approval: expect.objectContaining({ id: "appr-1" }),
			}),
		]);
	});

	it("stays pending — a console request — when the policy would refuse the merger", async () => {
		vi.mocked(requestApproval).mockResolvedValue(approval("pending"));
		vi.mocked(readApproveBlock).mockResolvedValue({ reason: "self_approval", message: "x" });
		expect(await requestMergeApproval(ACTOR, "plan-1", "alice-user", "r")).toEqual({ approvalId: "appr-1", approved: false });
		expect(state.updated).toEqual([]);
	});

	it("stays pending without a merger: only a person in the console decides it", async () => {
		vi.mocked(requestApproval).mockResolvedValue(approval("pending"));
		expect(await requestMergeApproval(ACTOR, "plan-1", null, "r")).toEqual({ approvalId: "appr-1", approved: false });
		expect(readApproveBlock).not.toHaveBeenCalled();
		expect(state.updated).toEqual([]);
	});

	it("answers an approval the same request already holds as it is (a redelivery)", async () => {
		vi.mocked(requestApproval).mockResolvedValue(approval("approved"));
		expect(await requestMergeApproval(ACTOR, "plan-1", "alice-user", "r")).toEqual({ approvalId: "appr-1", approved: true });
		expect(state.updated).toEqual([]);
	});

	it("propagates the engine's refusal (a failed verification, a stale plan)", async () => {
		vi.mocked(requestApproval).mockRejectedValue(new Error("plan_not_approvable"));
		await expect(requestMergeApproval(ACTOR, "plan-1", "alice-user", "r")).rejects.toThrow("plan_not_approvable");
	});
});

describe("the sync check", () => {
	it("refuses a field outside its allow-list", () => {
		const smuggled = { outcome: "failed", reason: "write_refused", detail: "raw error" };
		// @ts-expect-error a key outside the allow-list
		expect(() => renderSyncCheck(smuggled)).toThrow();
	});

	it("renders names stripped of markup, and closed reasons only", () => {
		const input: SyncCheckInput = {
			outcome: "synced",
			environments: [{ name: "prod<script>`x`", route: "planning", blockers: ["branch_not_protected"] }],
		};
		const out = renderSyncCheck(input);
		expect(out.conclusion).toBe("neutral");
		expect(out.summary).not.toMatch(/[<>`]x/);
		expect(out.summary).toContain("the branch is not confirmed protected");
	});
});
