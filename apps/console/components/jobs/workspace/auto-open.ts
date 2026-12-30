"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DEFAULT VIEW OPENS THE TOP ATTENTION JOB (Jobs final design 2026-12-26: the mockup's default
// view has a job open, never the empty "Choose a job" pane, while something needs attention).
//
// THE SERVER CHOOSES IT, SO THE FIRST PAINT IS THE PAGE. The route reads the first page of the list
// for the link's filters anyway; it takes the top row of that page's "Needs attention" group and
// prefetches its pane through the same `prefetchJobPane` a `?job=` link uses
// (`components/jobs/jobs-prefetch.ts`), and hands the id to the workspace as `arrival`. The server
// render therefore already draws the job beside the list. A client that chose the job after its list
// read answered painted "Choose a job" first and then swapped, so with every read held the page
// showed less than it would (RUBRIC B1), and its skeleton could not know a pane was coming (B2).
//
// The rules, and why each one is there (lib/query/README.md, "View state in the URL"):
//
//   - A LINK WINS. A `?job=` in the address bar is the reader's choice; the default never replaces it.
//   - ONCE PER ARRIVAL. The arrival's job is fixed at mount; a later filter change does not move it.
//   - A DELIBERATE CLOSE STICKS. Closing the pane, choosing another job or queuing one dismisses the
//     default for this mount (`dismiss`), so nothing reopens it.
//   - REPLACE, NOT PUSH. Once the page is interactive the default is written to the address bar in
//     place (`history.replaceState`, which Next's router follows without a server round trip), so a
//     copied link names the job and Back leaves the page instead of bouncing into a state the page
//     chose.
//   - ONLY WHERE THE PANE SITS BESIDE THE LIST. Below `md` the pane replaces the list, so opening a
//     job would hide the list the reader came to see. The server cannot know the width, so its render
//     draws the default pane hidden below `md` by CSS (`implicit`), and the client, which can, drops
//     it there after hydration (`useWorkspaceSplit`).
//   - ONLY THE DRAWN ROW. The attention group is the server's pinned read, which honours the filters,
//     so the job opened is the first row on screen and never one the filters leave out.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

/** Where the pane sits beside the list (Tailwind's `md`, as `WORKSPACE_LIST_WIDTH` splits). */
export const WORKSPACE_SPLIT_QUERY = "(min-width: 48rem)";

/** What the workspace knows when it asks for its default job. */
export interface DefaultJobState {
	/** The job the server chose for this arrival (the top attention row), or null. */
	arrival: string | null;
	/** The job the address bar names, or null. */
	linked: string | null;
	/** True once the reader closed the pane, chose a job or queued one on this mount. */
	dismissed: boolean;
	/** Whether the pane sits beside the list. */
	split: boolean;
	/** True on the job's own page (`/~/jobs/<id>`), where the selection is the path. */
	focus: boolean;
}

/** The job the view opens by default, or null when the link, the reader or the layout rules it out. Pure. */
export function defaultJobOf(state: DefaultJobState): string | null {
	if (state.focus || state.linked !== null || state.dismissed || !state.split) return null;
	return state.arrival;
}

/** Subscribes to the split query; a no-op where there is no `matchMedia`. */
function subscribeSplit(onChange: () => void): () => void {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
	const query = window.matchMedia(WORKSPACE_SPLIT_QUERY);
	query.addEventListener("change", onChange);
	return () => query.removeEventListener("change", onChange);
}

/** Whether the pane sits beside the list right now; true where there is no `matchMedia`. */
function splitNow(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
	return window.matchMedia(WORKSPACE_SPLIT_QUERY).matches;
}

/** The server's answer: it draws the split form, and CSS hides the default pane below `md`. */
function splitOnServer(): boolean {
	return true;
}

/** Whether the pane sits beside the list, following the viewport; true in the server render. */
export function useWorkspaceSplit(): boolean {
	return useSyncExternalStore(subscribeSplit, splitNow, splitOnServer);
}

/** The default job, whether it is shown without being in the link, and the reader's way to dismiss it. */
export interface DefaultJob {
	/** The job the view opens by default, or null. */
	jobId: string | null;
	/** True while the default job is drawn but not yet in the address bar. */
	implicit: boolean;
	/** Dismisses the default for this mount: the reader closed the pane or chose another job. */
	dismiss: () => void;
}

/**
 * The arrival's default job (see the file header). `write` puts it in the address bar in place; it is
 * called once, after hydration, and only where the pane sits beside the list.
 */
export function useDefaultJob(
	state: { arrival: string | null; linked: string | null; focus: boolean },
	write: (jobId: string) => void,
): DefaultJob {
	const [arrival] = useState(state.arrival);
	const [dismissed, setDismissed] = useState(false);
	const split = useWorkspaceSplit();
	const jobId = defaultJobOf({ arrival, linked: state.linked, dismissed, split, focus: state.focus });
	const written = useRef(false);
	useEffect(() => {
		if (written.current || jobId === null) return;
		written.current = true;
		write(jobId);
	}, [jobId, write]);
	return { jobId, implicit: jobId !== null, dismiss: () => setDismissed(true) };
}
