"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DEFAULT VIEW OPENS THE TOP ATTENTION JOB (Jobs final design 2026-12-26: the mockup's default
// view has a job open, never the empty "Choose a job" pane, while something needs attention).
//
// The rules, and why each one is there (lib/query/README.md, "View state in the URL"):
//
//   - ONCE PER ARRIVAL. The decision is made the first time the list can answer it and never again
//     on this mount, so closing the pane (a deliberate `job=` removal) sticks: nothing reopens it.
//   - A LINK WINS. A `?job=` in the address bar is the reader's choice; it is never replaced, and
//     arriving with one counts as the arrival's decision, so closing that job does not open another.
//   - REPLACE, NOT PUSH. Opening a job here is not a step the reader took, so it does not add a
//     history entry: Back leaves the page instead of bouncing into a state the page chose.
//   - ONLY WHERE THE PANE SITS BESIDE THE LIST. Below `md` the pane replaces the list, so opening a
//     job would hide the list the reader came to see; the mockup draws no auto-open there.
//   - ONLY THE DRAWN ROW. The attention group is the server's pinned read, which honours the
//     filters, so the job opened is the first row on screen and never one the filters leave out.

import { useEffect, useRef } from "react";

/** Where the pane sits beside the list (Tailwind's `md`, as `WORKSPACE_LIST_WIDTH` splits). */
export const WORKSPACE_SPLIT_QUERY = "(min-width: 48rem)";

/** What the workspace knows when it asks. */
export interface AutoOpenState {
	/** The job the address bar names, or null. */
	selected: string | null;
	/** True once the link is in the store and the first page has landed (not a placeholder). */
	ready: boolean;
	/** The first job drawn in "Needs attention", or null when the group is empty. */
	firstAttention: string | null;
	/** Whether the pane sits beside the list. */
	split: boolean;
	/** True on the job's own page (`/~/jobs/<id>`), where the selection is the path. */
	focus: boolean;
}

/** The decision: wait for the list, decide nothing more this arrival, or open this job. */
export type AutoOpenDecision = { kind: "wait" } | { kind: "done" } | { kind: "open"; jobId: string };

/** Decides the arrival's default selection from `state`. Pure; exported for tests. */
export function autoOpenDecision(state: AutoOpenState): AutoOpenDecision {
	if (state.focus || state.selected !== null) return { kind: "done" };
	if (!state.ready) return { kind: "wait" };
	if (!state.split || state.firstAttention === null) return { kind: "done" };
	return { kind: "open", jobId: state.firstAttention };
}

/** Whether the pane sits beside the list right now; true where there is no `matchMedia`. */
function splitNow(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
	return window.matchMedia(WORKSPACE_SPLIT_QUERY).matches;
}

/**
 * Opens the top attention job once per arrival (see the file header) by calling `open` with it,
 * which the workspace writes as a REPLACE. The layout is read when the decision is made, not from a
 * render-time snapshot, so a phone's first (server-shaped) render cannot open a job.
 */
export function useAutoOpenAttention(state: Omit<AutoOpenState, "split">, open: (jobId: string) => void): void {
	const decided = useRef(false);
	const { selected, ready, firstAttention, focus } = state;
	useEffect(() => {
		if (decided.current) return;
		const decision = autoOpenDecision({ selected, ready, firstAttention, focus, split: splitNow() });
		if (decision.kind === "wait") return;
		decided.current = true;
		if (decision.kind === "open") open(decision.jobId);
	}, [selected, ready, firstAttention, focus, open]);
}
