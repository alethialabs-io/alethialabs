// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The engine ratchet's write half (IAC-P2f, docs/design/iac-engine-selection.md §3.2): which engine a
// terminal state-writing job proves wrote state, how two versions compare, and that the environment's
// engine_last_applied only ever rises — under a row lock, for DEPLOY, DESTROY and STATE_SURGERY only.

import { describe, expect, it, vi } from "vitest";
import {
	compareEngineVersions,
	engineThatWroteState,
	recordEngineApplied,
} from "@/lib/iac-engine/ratchet";
import type { ExecutionMetadata } from "@/types/jsonb.types";

describe("compareEngineVersions", () => {
	it("orders by major, minor and patch numerically, not as text", () => {
		expect(compareEngineVersions("1.13.11", "1.13.9")).toBeGreaterThan(0);
		expect(compareEngineVersions("1.9.0", "1.13.0")).toBeLessThan(0);
		expect(compareEngineVersions("2.0.0", "1.99.99")).toBeGreaterThan(0);
		expect(compareEngineVersions("1.13.11", "v1.13.11")).toBe(0);
	});

	it("ranks a release above its prereleases, and prereleases by semver's rules", () => {
		expect(compareEngineVersions("1.13.0", "1.13.0-rc1")).toBeGreaterThan(0);
		expect(compareEngineVersions("1.13.0-alpha.2", "1.13.0-alpha.10")).toBeLessThan(0);
		expect(compareEngineVersions("1.13.0-alpha", "1.13.0-beta")).toBeLessThan(0);
		expect(compareEngineVersions("1.13.0-alpha.1", "1.13.0-alpha")).toBeGreaterThan(0);
		expect(compareEngineVersions("1.13.0-1", "1.13.0-alpha")).toBeLessThan(0);
	});

	it("throws on anything that is not an exact version", () => {
		expect(() => compareEngineVersions("1.13", "1.13.0")).toThrow(/not an exact OpenTofu version/);
		expect(() => compareEngineVersions("1.13.0", "~> 1.13")).toThrow(/not an exact OpenTofu version/);
	});
});

describe("engineThatWroteState", () => {
	const receipt = (tofu_version: string | undefined) => ({
		verify_receipt: {
			algorithm: "ed25519",
			receipt: { version: "1", plan_sha256: "a".repeat(64), catalog_version: "c", provider: "aws", verdict: "pass", report: {}, tofu_version },
		},
	});

	it("prefers the signed receipt's tofu_version over the unsigned ran", () => {
		const metadata = { ...receipt("1.13.11"), iac_engine: { requested: "1.13.11", ran: "1.9.0", source: "path" } };
		expect(engineThatWroteState(metadata as unknown as ExecutionMetadata)).toBe("1.13.11");
	});

	it("falls back to iac_engine.ran, and is null when neither is recorded", () => {
		expect(engineThatWroteState({ iac_engine: { requested: "1.13.11", ran: "v1.13.11", source: "baked" } })).toBe("1.13.11");
		expect(engineThatWroteState({ iac_engine: { requested: "1.13.11", source: "baked" } })).toBeNull();
		expect(engineThatWroteState({})).toBeNull();
		expect(engineThatWroteState(null)).toBeNull();
	});

	it("never returns a value the column's CHECK would refuse", () => {
		expect(engineThatWroteState({ iac_engine: { requested: "1.13.11", ran: "1.13", source: "path" } })).toBeNull();
		expect(engineThatWroteState(receipt("garbage") as unknown as ExecutionMetadata)).toBeNull();
	});
});

/** A transaction double: the environment row the locked select returns, and what was written. */
function fakeTx(current: string | null | undefined) {
	const writes: Record<string, unknown>[] = [];
	const locks: string[] = [];
	const tx = {
		select: vi.fn(() => ({
			from: () => ({
				where: () => ({
					for: async (mode: string) => {
						locks.push(mode);
						return current === undefined ? [] : [{ engine_last_applied: current }];
					},
				}),
			}),
		})),
		update: vi.fn(() => ({
			set: (values: Record<string, unknown>) => ({
				where: async () => {
					writes.push(values);
				},
			}),
		})),
	};
	return { tx, writes, locks };
}

const ran = (v: string): ExecutionMetadata => ({ iac_engine: { requested: v, resolved: v, ran: v, source: "baked" } });

describe("recordEngineApplied", () => {
	it("records a first apply's engine and the job that wrote it, under a row lock", async () => {
		const { tx, writes, locks } = fakeTx(null);
		const out = await recordEngineApplied(tx as never, {
			id: "job-1",
			job_type: "DEPLOY",
			environment_id: "env-1",
			execution_metadata: ran("1.13.11"),
		});
		expect(out).toEqual({ raised: true, from: null, to: "1.13.11" });
		expect(locks).toEqual(["update"]);
		expect(writes).toEqual([{ engine_last_applied: "1.13.11", engine_last_applied_job_id: "job-1" }]);
	});

	it("raises an older engine to a newer one", async () => {
		const { tx, writes } = fakeTx("1.9.0");
		const out = await recordEngineApplied(tx as never, {
			id: "job-2",
			job_type: "DESTROY",
			environment_id: "env-1",
			execution_metadata: ran("1.13.11"),
		});
		expect(out).toEqual({ raised: true, from: "1.9.0", to: "1.13.11" });
		expect(writes).toHaveLength(1);
	});

	it("never lowers it, and leaves an equal one alone", async () => {
		for (const recorded of ["1.12.13", "1.13.11"]) {
			const { tx, writes } = fakeTx("1.13.11");
			const out = await recordEngineApplied(tx as never, {
				id: "job-3",
				job_type: "STATE_SURGERY",
				environment_id: "env-1",
				execution_metadata: ran(recorded),
			});
			expect(out).toEqual({ raised: false, from: "1.13.11", to: "1.13.11" });
			expect(writes).toEqual([]);
		}
	});

	it("is a no-op for a job that does not write state, has no environment, or recorded no engine", async () => {
		const cases = [
			{ job_type: "PLAN", environment_id: "env-1", execution_metadata: ran("1.13.11") },
			{ job_type: "DETECT_DRIFT", environment_id: "env-1", execution_metadata: ran("1.13.11") },
			{ job_type: "DEPLOY", environment_id: null, execution_metadata: ran("1.13.11") },
			{ job_type: "DEPLOY", environment_id: "env-1", execution_metadata: null },
		] as const;
		for (const c of cases) {
			const { tx, writes } = fakeTx(null);
			const out = await recordEngineApplied(tx as never, { id: "job-4", ...c });
			expect(out.raised).toBe(false);
			expect(tx.select).not.toHaveBeenCalled();
			expect(writes).toEqual([]);
		}
	});

	it("writes nothing when the environment is gone", async () => {
		const { tx, writes } = fakeTx(undefined);
		const out = await recordEngineApplied(tx as never, {
			id: "job-5",
			job_type: "DEPLOY",
			environment_id: "env-gone",
			execution_metadata: ran("1.13.11"),
		});
		expect(out.raised).toBe(false);
		expect(writes).toEqual([]);
	});
});
