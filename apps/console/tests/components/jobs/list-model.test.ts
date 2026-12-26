// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs list's drawn model (components/jobs/workspace/list-model.ts): attention first and capped,
// a job drawn once, scheduled checks folded per day unless they carry news, and J/K walking the
// order on screen.

import { describe, expect, it } from "vitest";
import {
	buildListModel,
	drawnOrder,
	isQuietCheck,
	type ModelRow,
	stepSelection,
} from "@/components/jobs/workspace/list-model";

/** A row on `day` (`YYYY-MM-DD`), a successful user plan unless overridden. */
function row(id: string, day: string, over: Partial<ModelRow> = {}): ModelRow {
	return {
		id,
		status: "SUCCESS",
		job_type: "PLAN",
		initiated_by: "user",
		created_at: `${day}T12:00:00.000Z`,
		execution_metadata: null,
		...over,
	};
}
const dayKey = (at: string | Date) => String(at).slice(0, 10);
const probe = (id: string, day: string, over: Partial<ModelRow> = {}) =>
	row(id, day, { job_type: "PROBE_CLUSTER", initiated_by: "system", ...over });

describe("isQuietCheck", () => {
	it("folds a passed scheduled probe or drift check, and nothing that carries news", () => {
		expect(isQuietCheck(probe("p", "2026-12-26"))).toBe(true);
		expect(isQuietCheck(probe("p", "2026-12-26", { execution_metadata: { probe_result: { reachable: false } } }))).toBe(false);
		expect(isQuietCheck(probe("p", "2026-12-26", { status: "FAILED" }))).toBe(false);
		expect(
			isQuietCheck(
				row("d", "2026-12-26", {
					job_type: "DETECT_DRIFT",
					initiated_by: "system",
					execution_metadata: { drift_posture: { in_sync: false, drifted: 2, unmanaged: 0, unmanaged_known: true } },
				}),
			),
		).toBe(false);
		// A probe a PERSON started is drawn as a row: it was asked for.
		expect(isQuietCheck(probe("p", "2026-12-26", { initiated_by: "user" }))).toBe(false);
	});
});

describe("buildListModel", () => {
	const rows = [
		row("live", "2026-12-26", { status: "PROCESSING" }),
		row("a1", "2026-12-26"),
		probe("c1", "2026-12-26"),
		row("att", "2026-12-26", { status: "FAILED" }),
		probe("c2", "2026-12-26"),
		row("y1", "2026-12-25"),
	];
	const attention = ["att", "x2", "x3", "x4", "x5"].map((id, i) => ({
		row: row(id, "2026-12-20", { status: "FAILED" }),
		attention: { kind: "failed" as const, rank: 1 + i * 0 },
	}));
	const pinned = { attention, running: [row("live", "2026-12-26", { status: "PROCESSING" })] };

	it("caps attention at four with a remainder, and draws each job once", () => {
		const model = buildListModel({ rows, pinned, dayKey, showAllAttention: false });
		expect(model.attention.map((a) => a.row.id)).toEqual(["att", "x2", "x3", "x4"]);
		expect(model.attentionMore).toBe(1);
		expect(model.running.map((r) => r.id)).toEqual(["live"]);
		expect(model.days.map((d) => [d.key, d.rows.map((r) => r.id), d.checks.map((r) => r.id)])).toEqual([
			["2026-12-26", ["a1"], ["c1", "c2"]],
			["2026-12-25", ["y1"], []],
		]);
	});

	it("shows every attention row once asked, and J/K walk the drawn order", () => {
		const model = buildListModel({ rows, pinned, dayKey, showAllAttention: true });
		expect(model.attentionMore).toBe(0);
		expect(drawnOrder(model, false)).toEqual(["att", "x2", "x3", "x4", "x5", "live", "a1", "y1"]);
		expect(drawnOrder(model, true)).toEqual(["att", "x2", "x3", "x4", "x5", "live", "a1", "c1", "c2", "y1"]);
	});

	it("draws without pinned groups before the first page lands", () => {
		const model = buildListModel({ rows, pinned: null, dayKey, showAllAttention: false });
		expect(model.attention).toEqual([]);
		expect(drawnOrder(model, false)).toEqual(["live", "a1", "att", "y1"]);
	});
});

describe("stepSelection", () => {
	it("starts at the first row, steps, and clamps at both ends", () => {
		const order = ["a", "b", "c"];
		expect(stepSelection(order, null, 1)).toBe("a");
		expect(stepSelection(order, "a", 1)).toBe("b");
		expect(stepSelection(order, "a", -1)).toBe("a");
		expect(stepSelection(order, "c", 1)).toBe("c");
		expect(stepSelection([], "a", 1)).toBeNull();
	});
});
