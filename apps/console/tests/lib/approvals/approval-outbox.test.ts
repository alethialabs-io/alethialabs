// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #10688 (GP-X-04, GP-X-11): the approval's Activity rows, written after its transaction commits.
//   · withApprovalRecord flushes only after the transaction resolved; a transaction that threw writes
//     nothing (there is nothing to record);
//   · each row carries the approval, plan job, environment, plan digest and cost change — references and
//     numbers, never plan output — and a denial carries the decider's reason;
//   · a lost write is counted on the after_commit path and never fails the caller;
//   · the read-side backfill finds the approvals whose rows are missing, org-scoped, from the approvals
//     table (the window a process death between commit and flush leaves).

import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	order: [] as string[],
	inserted: [] as Record<string, unknown>[],
	insertFails: false,
	reads: [] as unknown[][],
	wheres: [] as unknown[],
	lost: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/observability/metrics", () => ({ recordActivityWriteLost: h.lost }));
vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/db", () => {
	const chain = () => {
		const c = {
			from: () => c,
			where: (w: unknown) => {
				h.wheres.push(w);
				return Object.assign(Promise.resolve(h.reads.shift() ?? []), { limit: async () => h.reads.shift() ?? [] });
			},
		};
		return c;
	};
	return {
		withActorScope: async (_actor: unknown, fn: (tx: unknown) => Promise<unknown>) => {
			const result = await fn({});
			h.order.push("commit");
			return result;
		},
		getServiceDb: () => ({
			select: chain,
			insert: () => ({
				values: async (v: Record<string, unknown>) => {
					if (h.insertFails) throw new Error("db down");
					h.order.push(`insert:${String(v.event)}`);
					h.inserted.push(v);
				},
			}),
		}),
	};
});

import {
	ApprovalOutbox,
	approvalEventsOf,
	missingApprovalActivity,
	type ApprovalRecordRow,
	type PendingApprovalActivity,
	withApprovalRecord,
} from "@/lib/approvals/events";
import { systemActor } from "@/lib/events/actor";

const ORG = "00000000-0000-4000-8000-0000000000aa";
const DIGEST = "cd".repeat(32);
const dialect = new PgDialect();

const APPROVAL: PendingApprovalActivity["approval"] = {
	id: "appr-1",
	org_id: ORG,
	project_id: "proj-1",
	environment_id: "env-1",
	plan_job_id: "plan-1",
	plan_sha256: DIGEST,
	decision_reason: "not on a Friday",
};

const PERSON = { kind: "person", personId: "u-2", via: "console", client: null, credentialRef: null, requestId: null } as const;

beforeEach(() => {
	vi.clearAllMocks();
	h.order = [];
	h.inserted = [];
	h.insertFails = false;
	h.reads = [];
	h.wheres = [];
});

describe("withApprovalRecord", () => {
	it("writes the outbox after the transaction commits, never inside it", async () => {
		h.reads = [[{ execution_metadata: null }]];
		await withApprovalRecord({ userId: "u-2", orgId: ORG }, async (_tx, outbox) => {
			outbox.add({ event: "approval.approved", actor: PERSON, approval: APPROVAL });
			h.order.push("in-tx");
		});
		expect(h.order).toEqual(["in-tx", "commit", "insert:approval.approved"]);
	});

	it("a transaction that throws writes nothing", async () => {
		await expect(
			withApprovalRecord({ userId: "u-2", orgId: ORG }, async (_tx, outbox) => {
				outbox.add({ event: "approval.approved", actor: PERSON, approval: APPROVAL });
				throw new Error("rolled back");
			}),
		).rejects.toThrow("rolled back");
		expect(h.inserted).toEqual([]);
	});
});

describe("ApprovalOutbox.flush — the row", () => {
	it("carries the approval, plan job, environment, digest and cost change, under the literal event name", async () => {
		h.reads = [[{ execution_metadata: null }]];
		const outbox = new ApprovalOutbox();
		outbox.add({ event: "approval.requested", actor: PERSON, approval: APPROVAL });
		await expect(outbox.flush()).resolves.toBe(1);
		expect(h.inserted[0]).toMatchObject({
			org_id: ORG,
			action: "approval.requested",
			event: "approval.requested",
			resource_type: "project",
			resource_id: "proj-1",
			project_id: "proj-1",
			environment_id: "env-1",
			job_id: "plan-1",
			approval_id: "appr-1",
			details: { kind: "plan", plan_sha256: DIGEST, cost_delta_monthly: null },
		});
		// Never the decider's reason outside a denial.
		expect(h.inserted[0]?.reason).toBeNull();
	});

	it("reads the plan's cost in the approval's org only", async () => {
		h.reads = [[]];
		const outbox = new ApprovalOutbox();
		outbox.add({ event: "approval.approved", actor: PERSON, approval: APPROVAL });
		await outbox.flush();
		const where = h.wheres[0];
		if (!(where instanceof SQL)) throw new Error("no cost read");
		expect(dialect.sqlToQuery(where).params).toEqual(expect.arrayContaining(["plan-1", ORG]));
	});

	it("a denial carries the decider's reason", async () => {
		const outbox = new ApprovalOutbox();
		outbox.add({ event: "approval.denied", actor: PERSON, approval: APPROVAL });
		await outbox.flush();
		expect(h.inserted[0]).toMatchObject({ event: "approval.denied", reason: "not on a Friday" });
	});

	it("a lost write is counted on the after_commit path and answered, never thrown", async () => {
		h.insertFails = true;
		const outbox = new ApprovalOutbox();
		outbox.add({ event: "approval.expired", actor: systemActor("schedule"), approval: APPROVAL });
		await expect(outbox.flush()).resolves.toBe(0);
		expect(h.lost).toHaveBeenCalledWith("after_commit");
	});

	it("flushes once, and refuses an add after its flush", async () => {
		const outbox = new ApprovalOutbox();
		outbox.add({ event: "approval.expired", actor: systemActor("schedule"), approval: APPROVAL });
		await outbox.flush();
		await expect(outbox.flush()).resolves.toBe(0);
		expect(h.inserted).toHaveLength(1);
		expect(() => outbox.add({ event: "approval.expired", actor: systemActor("schedule"), approval: APPROVAL })).toThrow(/after its flush/);
	});
});

describe("approvalEventsOf — what a committed approval row implies", () => {
	const row = (status: ApprovalRecordRow["status"], approver: string | null = "u-2"): ApprovalRecordRow => ({
		...APPROVAL,
		status,
		requester_user_id: "u-1",
		requester_credential: "agent_oauth",
		requester_credential_ref: "client-1",
		approver_user_id: approver,
	});

	it.each([
		["pending", ["approval.requested"]],
		["approved", ["approval.requested", "approval.approved"]],
		["consumed", ["approval.requested", "approval.approved"]],
		["rejected", ["approval.requested", "approval.denied"]],
		["expired", ["approval.requested", "approval.expired"]],
		["superseded", ["approval.requested"]],
	] as const)("a %s approval implies %j", (status, events) => {
		expect(approvalEventsOf(row(status)).map((e) => e.event)).toEqual(events);
	});

	it("the request is the requester's (an agent), the decision the approver's (a person), the expiry Alethia's", () => {
		const [asked, approved] = approvalEventsOf(row("approved"));
		expect(asked?.actor).toMatchObject({ kind: "agent", personId: "u-1" });
		expect(approved?.actor).toMatchObject({ kind: "person", personId: "u-2" });
		expect(approvalEventsOf(row("expired"))[1]?.actor.kind).toBe("system");
	});
});

describe("missingApprovalActivity — the read-side backfill", () => {
	it("answers the events no approval.* row records, reading both tables in the org only", async () => {
		const approved: ApprovalRecordRow = {
			...APPROVAL,
			status: "approved",
			requester_user_id: "u-1",
			requester_credential: "session",
			requester_credential_ref: null,
			approver_user_id: "u-2",
		};
		h.reads = [[approved], [{ approvalId: "appr-1", event: "approval.requested" }]];
		const since = new Date("2027-01-01T00:00:00Z");
		const missing = await missingApprovalActivity(ORG, since);
		expect(missing.map((e) => [e.approval.id, e.event])).toEqual([["appr-1", "approval.approved"]]);
		for (const where of h.wheres) {
			if (!(where instanceof SQL)) throw new Error("an unscoped read");
			expect(dialect.sqlToQuery(where).params).toContain(ORG);
		}
	});

	it("reads the log not at all when the org has no approvals in the window", async () => {
		h.reads = [[]];
		await expect(missingApprovalActivity(ORG, new Date())).resolves.toEqual([]);
		expect(h.wheres).toHaveLength(1);
	});
});
