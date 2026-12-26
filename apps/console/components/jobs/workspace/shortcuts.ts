// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs workspace's keys (Jobs final design §5), as rows of the console's ONE shortcut registry
// (lib/shortcuts/registry.ts) in the `list` scope, so they live only while the workspace is mounted
// and follow its rules: ignored while typing in a field, and inside a dialog or a menu.
//
//   J / K   the next / previous entry of the list, in the order it is drawn
//   1 – 4   the pane's tabs, in their order
//   E       open the job as a page, or go back to the list
//   F       find in the job's log

import { registerShortcuts, type ShortcutBinding } from "@/lib/shortcuts/registry";

/** Select the next job in the list. */
export const SHORTCUT_JOBS_NEXT = "jobs.next";
/** Select the previous job in the list. */
export const SHORTCUT_JOBS_PREVIOUS = "jobs.previous";
/** Open the selected job as a page, or show the list again. */
export const SHORTCUT_JOBS_PAGE_VIEW = "jobs.pageView";
/** Find in the job's log. */
export const SHORTCUT_JOBS_FIND = "jobs.find";
/** The pane's first to fourth tab. */
export const SHORTCUT_JOBS_TAB_1 = "jobs.tab1";
export const SHORTCUT_JOBS_TAB_2 = "jobs.tab2";
export const SHORTCUT_JOBS_TAB_3 = "jobs.tab3";
export const SHORTCUT_JOBS_TAB_4 = "jobs.tab4";

registerShortcuts([
	{ id: SHORTCUT_JOBS_NEXT, chord: { key: "j" }, scope: "list", label: "Next job" },
	{ id: SHORTCUT_JOBS_PREVIOUS, chord: { key: "k" }, scope: "list", label: "Previous job" },
	{ id: SHORTCUT_JOBS_PAGE_VIEW, chord: { key: "e" }, scope: "list", label: "Open as a page, or show the list" },
	{ id: SHORTCUT_JOBS_FIND, chord: { key: "f" }, scope: "list", label: "Find in the log" },
	...[SHORTCUT_JOBS_TAB_1, SHORTCUT_JOBS_TAB_2, SHORTCUT_JOBS_TAB_3, SHORTCUT_JOBS_TAB_4].map(
		(id, i): ShortcutBinding => ({ id, chord: { key: String(i + 1) }, scope: "list", label: `Tab ${i + 1} of the job` }),
	),
]);

/** The attribute that marks the pane's body: J and K do not move the list while focus is inside it. */
export const READING_REGION_ATTR = "data-jobs-reading";

/** True when the key came from inside the pane's body or the log, where J/K must not move the list. */
export function inReadingRegion(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest(`[${READING_REGION_ATTR}],[role="log"]`) !== null;
}
