// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs list's DRAWN model (Jobs final design §0): which group each job is drawn in, in what
// order, and which quiet rows fold. Pure — the component renders it and the keyboard walks it, so
// J/K move through exactly the order on screen.
//
//   1. Needs attention — the server's ranked group (`JobsPinned.attention`), at most
//      `ATTENTION_SHOWN` rows until "N more need attention" is pressed.
//   2. Running now — the jobs in flight that are not already in (1).
//   3. One group per day of the loaded keyset rows, minus every job in (1) or (2). A day's settled
//      scheduled checks fold into one row, "6 scheduled checks, all passed", until `checks=1`. A
//      failed check, a check that found drift and a probe the cluster did not answer never fold.

import { ATTENTION_SHOWN, type Attention, driftedCount } from "@/lib/jobs/attention";
import type { ExecutionMetadata } from "@/types/jsonb.types";

/** What the model reads of a row. */
export interface ModelRow {
	id: string;
	status: string;
	job_type: string;
	initiated_by: string;
	created_at: string | Date;
	execution_metadata: ExecutionMetadata | null;
}

/** One day of the list. `key` is the reader's local calendar day, `YYYY-MM-DD`. */
export interface DayGroup<R> {
	key: string;
	/** The jobs drawn as rows. */
	rows: R[];
	/** The day's settled scheduled checks, folded behind one row unless the checks are unfolded. */
	checks: R[];
}

/** The list as drawn. */
export interface ListModel<R> {
	attention: Array<{ row: R; attention: Attention }>;
	/** How many attention rows are hidden behind "N more need attention". */
	attentionMore: number;
	running: R[];
	days: DayGroup<R>[];
}

/** The kinds of job a schedule runs and that fold when they pass. */
const CHECK_TYPES: ReadonlySet<string> = new Set(["PROBE_CLUSTER", "DETECT_DRIFT"]);

/** Who started a job, as the list, the pane header and the Details tab all say it. */
export type StartedBy = { kind: "person"; userId: string } | { kind: "check" } | { kind: "alethia" };

/**
 * Who started `job`, in one place so three surfaces cannot disagree, in this order:
 *
 * 1. A probe or drift check with `initiated_by = 'system'` is a SCHEDULED CHECK, whoever it names. The
 *    schedulers (lib/probes/dispatch.ts, lib/drift/dispatch.ts) copy `user_id` from the environment's
 *    last deploy, so the row carries a person who clicked nothing. A check a person runs by hand is
 *    `initiated_by = 'user'` (app/server/actions/projects.ts) and falls through to rule 2.
 * 2. Any other job that carries a person is theirs, whatever its `initiated_by` says. The column
 *    DEFAULTS to "system", so a plan an agent asked for on someone's behalf can read "system" while
 *    naming the person.
 * 3. Otherwise Alethia started it itself (an auto-heal re-apply, the build chain's deploy). It is never
 *    called a "scheduled check" just because no person is on it: a Deploy labelled that way read as if
 *    a schedule had deployed production.
 */
export function startedBy(job: { initiated_by: string; user_id: string | null; job_type: string }): StartedBy {
	if (job.initiated_by === "system" && CHECK_TYPES.has(job.job_type)) return { kind: "check" };
	if (job.user_id) return { kind: "person", userId: job.user_id };
	return { kind: "alethia" };
}

/**
 * True for a scheduled check that passed and found nothing: started by the system, a probe or a
 * drift check, succeeded, no drift, and — for a probe — the cluster answered. Anything else is news
 * and is drawn as its own row.
 */
export function isQuietCheck(row: ModelRow): boolean {
	if (row.initiated_by !== "system" || row.status !== "SUCCESS" || !CHECK_TYPES.has(row.job_type)) return false;
	if (driftedCount(row.execution_metadata) > 0) return false;
	if (row.job_type === "PROBE_CLUSTER" && row.execution_metadata?.probe_result?.reachable === false) return false;
	return true;
}

/** A local calendar day as `YYYY-MM-DD`, in the runtime's zone (call it only after hydration). */
export function localDayKey(at: string | Date): string {
	const d = at instanceof Date ? at : new Date(at);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Builds the drawn model. `dayKey` names a row's day — {@link localDayKey} in the browser; before
 * hydration the caller passes a constant so every row lands in one unlabelled group and the server
 * render matches the first client render.
 */
export function buildListModel<R extends ModelRow>(input: {
	rows: readonly R[];
	pinned: { attention: Array<{ row: R; attention: Attention }>; running: R[] } | null;
	dayKey: (at: string | Date) => string;
	showAllAttention: boolean;
}): ListModel<R> {
	const { rows, pinned, dayKey, showAllAttention } = input;
	const allAttention = pinned?.attention ?? [];
	const attention = showAllAttention ? allAttention : allAttention.slice(0, ATTENTION_SHOWN);
	const taken = new Set<string>(allAttention.map((a) => a.row.id));
	const running = (pinned?.running ?? []).filter((r) => !taken.has(r.id));
	for (const r of running) taken.add(r.id);

	const days: DayGroup<R>[] = [];
	for (const row of rows) {
		if (taken.has(row.id)) continue;
		taken.add(row.id);
		const key = dayKey(row.created_at);
		let day = days.at(-1);
		if (!day || day.key !== key) {
			day = { key, rows: [], checks: [] };
			days.push(day);
		}
		if (isQuietCheck(row)) day.checks.push(row);
		else day.rows.push(row);
	}
	return { attention, attentionMore: allAttention.length - attention.length, running, days };
}

/** The ids in the order they are drawn — what J/K and the arrow keys walk. */
export function drawnOrder<R extends { id: string }>(model: ListModel<R>, checksOpen: boolean): string[] {
	const ids = [...model.attention.map((a) => a.row.id), ...model.running.map((r) => r.id)];
	for (const day of model.days) {
		for (const r of day.rows) ids.push(r.id);
		if (checksOpen) for (const r of day.checks) ids.push(r.id);
	}
	return ids;
}

/**
 * The next id for a J/K (or arrow) press from `current`: the first row when nothing is selected,
 * clamped at both ends.
 */
export function stepSelection(order: readonly string[], current: string | null, delta: 1 | -1): string | null {
	if (order.length === 0) return null;
	const at = current === null ? -1 : order.indexOf(current);
	if (at < 0) return order[0] ?? null;
	return order[Math.max(0, Math.min(order.length - 1, at + delta))] ?? null;
}
