// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// What an approvals row carries beyond the request (approvals final design 2026-12-26 §9 items 1 and 6):
// the plan job's counts and verdict as Postgres projected them, and the used job's outcome. The SQL
// itself runs against Postgres in tests/integration/approvals-inbox.test.ts; this holds the mapping —
// counts that arrive as strings, a verdict the runner did not write, an outcome only once used.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/approvals/read", () => ({
	viewOf: async (_db: unknown, a: { status: string; plan_sha256: string; expires_at: Date; decided_at: Date | null }) => ({
		status: a.status,
		digest_prefix: a.plan_sha256.slice(0, 8),
		expires_at: a.expires_at.toISOString(),
		decided_at: a.decided_at?.toISOString() ?? null,
	}),
}));
vi.mock("@/lib/db", async (importOriginal) => {
	/** A service-role read that answers no rows: the names are not under test here. */
	const none: unknown = new Proxy(Object.create(null), {
		get: (_t, prop) => (prop === "then" ? (resolve: (rows: unknown[]) => void) => resolve([]) : () => none),
	});
	return { ...(await importOriginal<typeof import("@/lib/db")>()), getServiceDb: () => none };
});

import type { Tx } from "@/lib/db";
import { selectApprovalItems } from "@/lib/queries/approvals";

/** A transaction whose one SELECT answers `rows`. */
function answering(rows: unknown[]): Tx {
	const chain = (): Tx => tx;
	const tx: Tx = new Proxy<Tx>(Object.create(null), {
		get: (_t, prop) => (prop === "limit" ? () => Promise.resolve(rows) : chain),
	});
	return tx;
}

const NOW = new Date("2026-12-26T14:00:00.000Z");

/** One joined row as the SELECT returns it; `over` replaces the joined columns. */
function joined(over: Record<string, unknown> = {}, approval: Record<string, unknown> = {}) {
	return {
		approval: {
			id: "a1",
			status: "consumed",
			operation: "deploy",
			project_id: "p1",
			environment_id: "e1",
			plan_job_id: "j1",
			plan_sha256: "91fe3a07".padEnd(64, "0"),
			requester_user_id: "u1",
			requester_credential: "cli_session",
			requester_credential_ref: null,
			approver_user_id: "u2",
			created_at: new Date("2026-12-26T13:00:00.000Z"),
			expires_at: new Date("2026-12-26T14:00:00.000Z"),
			decided_at: new Date("2026-12-26T13:05:00.000Z"),
			consumed_job_id: "run1",
			...approval,
		},
		project_name: "checkout-api",
		environment_name: "staging",
		environment_stage: "staging",
		plan_counts: { create: "3", update: 2, replace: 0, delete: 1 },
		verify_verdict: "pass",
		verify_warnings: "0",
		run_status: "SUCCESS",
		run_started_at: new Date("2026-12-26T13:06:00.000Z"),
		run_completed_at: new Date("2026-12-26T13:10:12.000Z"),
		run_error: null,
		run_receipt: true,
		...over,
	};
}

describe("selectApprovalItems", () => {
	it("maps the plan facts and the outcome of a used approval", async () => {
		const [item] = await selectApprovalItems(answering([joined()]), "org", undefined, [], 10, NOW);
		expect(item?.plan_counts).toEqual({ create: 3, update: 2, replace: 0, delete: 1 });
		expect(item?.verify_verdict).toBe("pass");
		expect(item?.verify_warnings).toBe(0);
		expect(item?.outcome).toEqual({
			job_id: "run1",
			job_status: "SUCCESS",
			job_started_at: "2026-12-26T13:06:00.000Z",
			job_completed_at: "2026-12-26T13:10:12.000Z",
			job_error: null,
			has_receipt: true,
		});
		expect(item?.digest_prefix).toBe("91fe3a07");
	});

	it("reads an unknown verdict, missing counts and an unused approval as nothing", async () => {
		const [item] = await selectApprovalItems(
			answering([
				joined(
					{ plan_counts: null, verify_verdict: "sparkly", verify_warnings: null, run_status: null },
					{ status: "approved", consumed_job_id: null },
				),
			]),
			"org",
			undefined,
			[],
			10,
			NOW,
		);
		expect(item?.plan_counts).toBeNull();
		expect(item?.verify_verdict).toBeNull();
		expect(item?.verify_warnings).toBe(0);
		expect(item?.outcome).toBeNull();
	});

	it("keeps a failed run's first error line and treats junk counts as zero", async () => {
		const [item] = await selectApprovalItems(
			answering([joined({ run_status: "FAILED", run_error: "tofu apply failed", run_receipt: false, plan_counts: { create: "x" } })]),
			"org",
			undefined,
			[],
			10,
			NOW,
		);
		expect(item?.outcome).toMatchObject({ job_status: "FAILED", job_error: "tofu apply failed", has_receipt: false });
		expect(item?.plan_counts).toEqual({ create: 0, update: 0, replace: 0, delete: 0 });
	});

	it("skips a row whose project is gone", async () => {
		expect(await selectApprovalItems(answering([joined({}, { project_id: null })]), "org", undefined, [], 10, NOW)).toEqual([]);
	});
});
