// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The iac_engine.warning audit row (IAC-P2f, docs/design/iac-engine-selection.md §4.2): one row per
// job that ran on an out-of-support, flagged or untested engine; none for a notice alone; never two
// for the same job; and never a design-write action, which would move the project's design revision.

import { describe, expect, it, vi } from "vitest";
import { auditEngineWarnings, engineWarningAuditChanges, type TerminalJob } from "@/lib/iac-engine/audit";
import { hasEngineToRecord, recordTerminalJobEngine } from "@/lib/iac-engine/terminal";
import type { ExecutionMetadata } from "@/types/jsonb.types";

const EOL = {
	code: "engine_eol",
	level: "warning" as const,
	message:
		"OpenTofu 1.9.0 is past upstream support: the 1.9 line ended on 2026-01-01. It runs, but it no longer gets fixes. Alethia's default is 1.13.11.",
};
const UNLISTED = {
	code: "engine_unlisted",
	level: "warning" as const,
	message: "Alethia has not tested OpenTofu 1.9.0. It runs, and its release signature was verified.",
};
const RAISED = {
	code: "engine_raised",
	level: "notice" as const,
	message:
		"Asked for OpenTofu 1.9.0; running 1.13.11, the engine that last applied this environment. Alethia never applies an environment with an older engine.",
};

/** A job's metadata with the given findings, on a pinned 1.9.0. */
function metadata(warnings: { code: string; level: "warning" | "notice"; message: string }[]): ExecutionMetadata {
	return {
		iac_engine: {
			requested: "1.9.0",
			resolved: "1.9.0",
			ran: "1.9.0",
			source: "download",
			step: "pin",
			reason: "pinned on this environment",
			warnings,
		},
	};
}

/** A terminal job in project p-1, environment env-1. */
function job(over: Partial<TerminalJob> = {}): TerminalJob {
	return {
		id: "job-1",
		project_id: "p-1",
		environment_id: "env-1",
		user_id: "user-1",
		execution_metadata: metadata([EOL]),
		...over,
	};
}

/** A transaction double: whether the job already has its row, and what was inserted. */
function fakeTx(existing: boolean) {
	const inserted: Record<string, unknown>[] = [];
	const tx = {
		select: vi.fn(() => ({
			from: () => ({ where: () => ({ limit: async () => (existing ? [{ id: 7 }] : []) }) }),
		})),
		insert: vi.fn(() => ({
			values: async (v: Record<string, unknown>) => {
				inserted.push(v);
			},
		})),
	};
	return { tx, inserted };
}

describe("engineWarningAuditChanges", () => {
	it("names the job, the environment, what was asked for and run, the step, and the codes", () => {
		expect(engineWarningAuditChanges(job({ execution_metadata: metadata([EOL, UNLISTED, RAISED]) }))).toEqual({
			event: "iac_engine.warning",
			job_id: "job-1",
			environment_id: "env-1",
			requested: "1.9.0",
			resolved: "1.9.0",
			step: "pin",
			codes: ["engine_eol", "engine_unlisted"],
		});
	});

	it("is null for a notice alone, no findings, or no engine", () => {
		expect(engineWarningAuditChanges(job({ execution_metadata: metadata([RAISED]) }))).toBeNull();
		expect(engineWarningAuditChanges(job({ execution_metadata: metadata([]) }))).toBeNull();
		expect(engineWarningAuditChanges(job({ execution_metadata: null }))).toBeNull();
	});
});

describe("auditEngineWarnings", () => {
	it("writes one STATUS_CHANGED row on the job, as its requesting user", async () => {
		const { tx, inserted } = fakeTx(false);
		await auditEngineWarnings(tx as never, job());
		expect(inserted).toEqual([
			{
				project_id: "p-1",
				user_id: "user-1",
				action: "STATUS_CHANGED",
				component_type: "job",
				component_id: "job-1",
				changes: {
					event: "iac_engine.warning",
					job_id: "job-1",
					environment_id: "env-1",
					requested: "1.9.0",
					resolved: "1.9.0",
					step: "pin",
					codes: ["engine_eol"],
				},
			},
		]);
	});

	it("never uses a design-write action (CREATED, UPDATED): those move the design revision", async () => {
		const { tx, inserted } = fakeTx(false);
		await auditEngineWarnings(tx as never, job());
		expect(inserted.map((r) => r.action)).not.toContain("UPDATED");
		expect(inserted.map((r) => r.action)).not.toContain("CREATED");
	});

	it("writes nothing when the job already has its row (a same-status re-post)", async () => {
		const { tx, inserted } = fakeTx(true);
		await auditEngineWarnings(tx as never, job());
		expect(inserted).toEqual([]);
	});

	it("writes nothing without a warning, or without a project", async () => {
		for (const j of [job({ execution_metadata: metadata([RAISED]) }), job({ project_id: null })]) {
			const { tx, inserted } = fakeTx(false);
			await auditEngineWarnings(tx as never, j);
			expect(tx.select).not.toHaveBeenCalled();
			expect(inserted).toEqual([]);
		}
	});
});

describe("recordTerminalJobEngine", () => {
	const log = () => ({ info: vi.fn(), error: vi.fn() });

	it("opens no transaction for a job with nothing to record", async () => {
		const db = { transaction: vi.fn() };
		const plain = { ...job({ execution_metadata: {} }), job_type: "DEPLOY" as const };
		expect(hasEngineToRecord(plain)).toBe(false);
		await recordTerminalJobEngine(db as never, plain, log());
		expect(db.transaction).not.toHaveBeenCalled();
	});

	it("audits a warned PLAN (which does not move the ratchet) inside one transaction", async () => {
		const { tx, inserted } = fakeTx(false);
		const db = { transaction: vi.fn(async (fn: (t: typeof tx) => Promise<void>) => fn(tx)) };
		const plan = { ...job(), job_type: "PLAN" as const };
		expect(hasEngineToRecord(plan)).toBe(true);
		await recordTerminalJobEngine(db as never, plan, log());
		expect(db.transaction).toHaveBeenCalledTimes(1);
		expect(inserted).toHaveLength(1);
	});

	it("logs and swallows a failure: a status report never fails on it", async () => {
		const db = { transaction: vi.fn(async () => Promise.reject(new Error("db down"))) };
		const l = log();
		await expect(
			recordTerminalJobEngine(db as never, { ...job(), job_type: "DEPLOY" as const }, l),
		).resolves.toBeUndefined();
		expect(l.error).toHaveBeenCalledWith("failed to record the job's OpenTofu engine", expect.anything());
	});
});
