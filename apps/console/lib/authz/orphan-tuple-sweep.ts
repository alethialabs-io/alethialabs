// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The measured sweep of orphan tuples: grant tuples in the OpenFGA store that no grant row produces
// any more (a removal that failed before the repair queue existed, or a write from some other path).
// The repair queue (lib/authz/tuple-repair.ts) handles every change made since it exists; this is for
// what is already there, so it is switched on by an operator and measured before it deletes anything.
//
// ALETHIA_TUPLE_ORPHAN_SWEEP:
//   · unset or `off` — nothing runs (the default);
//   · `count` — each pass counts the orphans and logs the number, and deletes nothing;
//   · `delete` — each pass counts first, then deletes at most ALETHIA_TUPLE_ORPHAN_SWEEP_CAP of them
//     (default {@link DEFAULT_ORPHAN_SWEEP_CAP}). The writer re-reads the subject's grant rows
//     immediately before each delete, so a grant written since the count keeps its tuples, and a
//     pass that reaches the cap says so and leaves the rest to the next one.
// The tuple store is read whole, within the writer's read bound; past the bound the pass fails rather
// than sweep a partial read (ee/src/fga-tuple-sync.ts, `readAllTuples`).

import { getTupleSync } from "@/lib/authz/tuple-sync";
import { log } from "@/lib/observability/log";

/** How many orphan tuples one `delete` pass removes at most, unless configured. */
export const DEFAULT_ORPHAN_SWEEP_CAP = 200;

/** What the operator switched the sweep to. */
export type OrphanSweepMode = "off" | "count" | "delete";

/** The configured mode: `count` or `delete` when set to one of them, otherwise `off`. */
export function orphanSweepMode(): OrphanSweepMode {
	const v = process.env.ALETHIA_TUPLE_ORPHAN_SWEEP;
	return v === "count" || v === "delete" ? v : "off";
}

/** The configured per-pass cap: a positive integer, otherwise {@link DEFAULT_ORPHAN_SWEEP_CAP}. */
export function orphanSweepCap(): number {
	const n = Number(process.env.ALETHIA_TUPLE_ORPHAN_SWEEP_CAP);
	return Number.isInteger(n) && n > 0 ? n : DEFAULT_ORPHAN_SWEEP_CAP;
}

/**
 * One pass: counts the orphans, logs the count, and in `delete` mode removes up to the cap. Answers
 * the count, how many were deleted, and 1 in `capped` when the cap stopped the pass.
 */
export async function runOrphanTupleSweep(): Promise<{ candidates: number; deleted: number; capped: number }> {
	const mode = orphanSweepMode();
	if (mode === "off") return { candidates: 0, deleted: 0, capped: 0 };
	const counted = await getTupleSync().sweepOrphanTuples({ dryRun: true, cap: 0 });
	log.info("[authz] orphan tuples counted", { candidates: counted.candidates, mode });
	if (mode !== "delete" || counted.candidates === 0) {
		return { candidates: counted.candidates, deleted: 0, capped: 0 };
	}
	const cap = orphanSweepCap();
	const swept = await getTupleSync().sweepOrphanTuples({ dryRun: false, cap });
	if (swept.capped) {
		log.error("[authz] orphan tuple sweep reached its cap; the rest waits for the next pass", {
			cap,
			candidates: swept.candidates,
			deleted: swept.deleted,
		});
	}
	return { candidates: swept.candidates, deleted: swept.deleted, capped: swept.capped ? 1 : 0 };
}
