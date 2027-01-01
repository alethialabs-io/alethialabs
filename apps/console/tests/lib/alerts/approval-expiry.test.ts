// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/approval-expiry.ts: a pending approval or access-change request past its expiry is
// recorded `expired`, and its "Waiting on a person" alert resolves with reason `expired`.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/alerts/approval-alerts", () => ({ resolveApprovalWaiting: vi.fn() }));

import { resolveApprovalWaiting } from "@/lib/alerts/approval-alerts";
import { sweepExpiredApprovals } from "@/lib/alerts/approval-expiry";
import { ApprovalOutbox } from "@/lib/approvals/events";

/** A db whose UPDATE … RETURNING answers `returns` in order, recording each `.set`. */
function fakeDb(returns: unknown[][]) {
	const sets: unknown[] = [];
	const chain = {
		select: () => chain,
		from: () => chain,
		where: () => chain,
		limit: () => chain,
		set: (v: unknown) => {
			sets.push(v);
			return chain;
		},
		returning: () => Promise.resolve(returns.shift() ?? []),
	};
	return { db: { select: () => chain, update: () => chain }, sets };
}

beforeEach(() => vi.clearAllMocks());

describe("sweepExpiredApprovals", () => {
	it("expires both kinds and resolves each alert as expired", async () => {
		const { db, sets } = fakeDb([
			[{ id: "ap-1", org_id: "o1" }],
			[
				{ id: "ac-1", org_id: "o2" },
				{ id: "ac-2", org_id: "o2" },
			],
		]);
		const out = await sweepExpiredApprovals(db as never);
		expect(out).toEqual({ approvals: 1, accessChanges: 2 });
		expect(sets).toEqual([
			expect.objectContaining({ status: "expired" }),
			expect.objectContaining({ status: "expired" }),
		]);
		expect(vi.mocked(resolveApprovalWaiting).mock.calls).toEqual([
			["o1", "apply", "ap-1", "expired"],
			["o2", "access_change", "ac-1", "expired"],
			["o2", "access_change", "ac-2", "expired"],
		]);
	});

	it("resolves nothing when nothing lapsed", async () => {
		const { db } = fakeDb([[], []]);
		expect(await sweepExpiredApprovals(db as never)).toEqual({ approvals: 0, accessChanges: 0 });
		expect(resolveApprovalWaiting).not.toHaveBeenCalled();
	});

	// #10688: an apply approval the sweep expired is an `approval.expired` Activity row, by Alethia,
	// flushed after the update (the writer itself is tests/lib/approvals/approval-outbox.test.ts).
	it("queues and flushes an approval.expired row, by Alethia, for each apply approval it expired", async () => {
		const add = vi.spyOn(ApprovalOutbox.prototype, "add");
		const flush = vi.spyOn(ApprovalOutbox.prototype, "flush").mockResolvedValue(1);
		const row = { id: "ap-1", org_id: "o1", project_id: "p1", environment_id: "e1", plan_job_id: "j1", plan_sha256: null, decision_reason: null };
		const { db } = fakeDb([[row], []]);
		await sweepExpiredApprovals(db as never);
		expect(add.mock.calls).toEqual([[{ event: "approval.expired", actor: expect.objectContaining({ kind: "system", via: "schedule" }), approval: row }]]);
		expect(flush).toHaveBeenCalledTimes(1);
		add.mockRestore();
		flush.mockRestore();
	});
});
