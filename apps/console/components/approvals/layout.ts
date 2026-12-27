// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals workspace's frame, shared by the inbox, the full review and their route skeletons, so
// a skeleton is the page's shape by construction (RUBRIC S3).
//
// /approvals is a WORKSPACE, as /jobs is: it renders full-bleed (FULL_BLEED_ORG_ROUTES in
// components/shell/content-frame.ts). Inside the shell's 1200px frame the inbox sat in a ~880px column
// on a 1568px screen with wide empty margins on both sides. Now the list is a fixed, readable width and
// the open request takes the rest, the way Jobs does (the same 440px at 2xl).
//
// Full-bleed is not unbounded. A request's prose (the agent's note, a reason, the rule sentences) is
// read, and a line that runs 1800px on a wide monitor cannot be. So the pane and the full review stop at
// a reading measure, starting at the list's edge, with the space to the right left empty only on a very
// wide screen.

/**
 * THE list-and-pane construction, shared by every workspace that puts a list beside an open item
 * (/approvals here, /evidence in components/evidence/layout.ts, the same shape /jobs builds in
 * app/(private)/[org]/~/jobs/jobs-client.tsx): a FLEX ROW from `md` up, a stack below it. Not a grid.
 * The grid version (#10269) stacked on the founder's screen while /jobs, beside it in the same window,
 * stayed side by side. Two frames built two ways is how one of them breaks unseen, so there is one.
 */
export const WORKSPACE_ROW = "flex min-w-0 flex-col md:flex-row";

/** The list's column in a workspace row: the whole width on a phone, then the Jobs list's widths, never shrinking. */
export const WORKSPACE_LIST = "w-full min-w-0 md:w-[300px] md:shrink-0 lg:w-[22rem] xl:w-[24rem] 2xl:w-[440px]";

/** The open item's column in a workspace row: the rest of the row. */
export const WORKSPACE_PANE = "min-w-0 flex-1";

/** How wide read prose may run: an open request's notes, an environment's chain of custody. */
export const READING_MEASURE = "max-w-[72rem]";

/**
 * The inbox: a row from `md` up, the list at a fixed width and the open request beside it; a stack below
 * `md`, where only one of the two is shown (`APPROVALS_WIDE_QUERY`).
 *
 * The workspace row (WORKSPACE_ROW) with a gap between two separate boxes.
 * tests/components/approvals/approvals-frame.test.tsx pins it.
 */
export const APPROVALS_SPLIT = `${WORKSPACE_ROW} gap-4 md:items-start`;

/** The list's column: the whole width on a phone, then the Jobs list's widths. */
export const APPROVALS_LIST = WORKSPACE_LIST;

/** The open request in the inbox: the rest of the row, narrow enough to read. */
export const APPROVAL_PANE_MEASURE = `${WORKSPACE_PANE} ${READING_MEASURE}`;

/** The media query at which the list and the request sit side by side: Tailwind's `md`. */
export const APPROVALS_WIDE_QUERY = "(min-width: 48rem)";

/** The full review (/approvals/{id}, /approvals/changes/{id}): the tabs, plus the 20rem side column. */
export const APPROVAL_REVIEW_MEASURE = "w-full min-w-0 max-w-[92rem]";
