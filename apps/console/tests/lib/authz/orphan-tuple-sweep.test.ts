// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The orphan sweep's switch: off by default, a count only in `count` mode, and in `delete` mode a
// count first, then a delete capped at the configured number. The sweep itself (which tuples are
// orphans, the re-read before each delete, the order) is ee/src/fga-tuple-sync-writer.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sweepOrphanTuples = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz/tuple-sync", () => ({ getTupleSync: () => ({ sweepOrphanTuples }) }));
const logError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/log", () => ({ log: { info: vi.fn(), error: logError } }));

import {
	DEFAULT_ORPHAN_SWEEP_CAP,
	orphanSweepCap,
	orphanSweepMode,
	runOrphanTupleSweep,
} from "@/lib/authz/orphan-tuple-sweep";

beforeEach(() => {
	vi.clearAllMocks();
	sweepOrphanTuples.mockResolvedValue({ candidates: 3, deleted: 0, capped: false });
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("orphanSweepMode and orphanSweepCap", () => {
	it("is off unless set to count or delete", () => {
		expect(orphanSweepMode()).toBe("off");
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP", "yes");
		expect(orphanSweepMode()).toBe("off");
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP", "count");
		expect(orphanSweepMode()).toBe("count");
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP", "delete");
		expect(orphanSweepMode()).toBe("delete");
	});

	it("caps at a positive integer, otherwise the default", () => {
		expect(orphanSweepCap()).toBe(DEFAULT_ORPHAN_SWEEP_CAP);
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP_CAP", "0");
		expect(orphanSweepCap()).toBe(DEFAULT_ORPHAN_SWEEP_CAP);
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP_CAP", "2.5");
		expect(orphanSweepCap()).toBe(DEFAULT_ORPHAN_SWEEP_CAP);
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP_CAP", "50");
		expect(orphanSweepCap()).toBe(50);
	});
});

describe("runOrphanTupleSweep", () => {
	it("does nothing when off", async () => {
		expect(await runOrphanTupleSweep()).toEqual({ candidates: 0, deleted: 0, capped: 0 });
		expect(sweepOrphanTuples).not.toHaveBeenCalled();
	});

	it("only counts in count mode", async () => {
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP", "count");
		expect(await runOrphanTupleSweep()).toEqual({ candidates: 3, deleted: 0, capped: 0 });
		expect(sweepOrphanTuples).toHaveBeenCalledTimes(1);
		expect(sweepOrphanTuples).toHaveBeenCalledWith({ dryRun: true, cap: 0 });
	});

	it("counts first, then deletes up to the cap, and reports a pass the cap stopped", async () => {
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP", "delete");
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP_CAP", "2");
		sweepOrphanTuples
			.mockResolvedValueOnce({ candidates: 3, deleted: 0, capped: false })
			.mockResolvedValueOnce({ candidates: 3, deleted: 2, capped: true });
		expect(await runOrphanTupleSweep()).toEqual({ candidates: 3, deleted: 2, capped: 1 });
		expect(sweepOrphanTuples.mock.calls).toEqual([[{ dryRun: true, cap: 0 }], [{ dryRun: false, cap: 2 }]]);
		expect(logError).toHaveBeenCalledTimes(1);
	});

	it("deletes nothing when the count finds nothing", async () => {
		vi.stubEnv("ALETHIA_TUPLE_ORPHAN_SWEEP", "delete");
		sweepOrphanTuples.mockResolvedValue({ candidates: 0, deleted: 0, capped: false });
		expect(await runOrphanTupleSweep()).toEqual({ candidates: 0, deleted: 0, capped: 0 });
		expect(sweepOrphanTuples).toHaveBeenCalledTimes(1);
	});
});
