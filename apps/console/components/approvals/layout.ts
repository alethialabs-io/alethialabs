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
 * The inbox: a row from `md` up, the list at a fixed width and the open request beside it; a stack below
 * `md`, where only one of the two is shown (`APPROVALS_WIDE_QUERY`).
 *
 * A FLEX ROW, the same construction as /jobs (app/(private)/[org]/~/jobs/jobs-client.tsx), not a grid.
 * The grid version of this frame (#10269) put the list across the top and the request under it on the
 * founder's screen, while the same window showed /jobs side by side. Two frames built two ways is how one
 * of them breaks unseen. tests/components/approvals/approvals-frame.test.tsx pins the row.
 */
export const APPROVALS_SPLIT = "flex flex-col gap-4 md:flex-row md:items-start";

/** The list's column: the whole width on a phone, then the Jobs list's widths. */
export const APPROVALS_LIST = "w-full min-w-0 md:w-[300px] md:shrink-0 lg:w-[22rem] xl:w-[24rem] 2xl:w-[440px]";

/** The open request in the inbox: the rest of the row, narrow enough to read. */
export const APPROVAL_PANE_MEASURE = "min-w-0 flex-1 max-w-[72rem]";

/** The media query at which the list and the request sit side by side: Tailwind's `md`. */
export const APPROVALS_WIDE_QUERY = "(min-width: 48rem)";

/** The full review (/approvals/{id}, /approvals/changes/{id}): the tabs, plus the 20rem side column. */
export const APPROVAL_REVIEW_MEASURE = "w-full min-w-0 max-w-[92rem]";
