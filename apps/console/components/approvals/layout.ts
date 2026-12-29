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

/**
 * The approvals rail: the approved mockup's 338px from `lg` up (270px below it), not the Jobs widths.
 * A request row carries three lines of prose, not a type and a target, and at 1280 the Jobs widths
 * left the open request too narrow for its "What will change" column and its digest beside each other
 * (fidelity audit APR-2). Every other workspace keeps WORKSPACE_LIST.
 */
export const APPROVALS_LIST = "w-full min-w-0 md:w-[270px] md:shrink-0 lg:w-[338px]";

/**
 * The mockup's 12px label over a block of the open request ("What will change", `.sub-h`): a label, not
 * a section heading, so it stops competing with the request's own title (fidelity audit APR-3). The
 * pane's section carries the same words as its accessible name.
 */
export const SUB_LABEL = "text-ui-sm font-medium text-text-secondary";

/** The open request's title: the mockup's 18px/600 `.tt`, on the nearest rung (17px). */
export const PANE_TITLE = "[&_[data-slot=section-heading-title]]:text-ui-xl [&_[data-slot=section-heading-title]]:font-semibold";

/** The open request's header: the mockup's `.d-head`, 20/24/16 inset. */
export const PANE_HEAD = "flex items-center gap-3 border-b px-6 pt-5 pb-4";
/** The open request's body: the mockup's `.d-body`, 20/24 inset. */
export const PANE_BODY = "px-6 py-5";
/** The open request's decision footer: the mockup's `.d-foot`, on the surface tone under a background pane. */
export const PANE_FOOT = "border-t bg-surface px-6 pt-3.5 pb-4";

/**
 * The approved mockup's `.dec-grid`: what will change, and a 220px column beside it for the digest
 * and the note, from 1400px up. Below that the column drops under the changes, as the mockup's 1024
 * frame does: at 1280, beside the 338px rail, the changes were left ~320px, and the count chips, the
 * addresses and the cost sentence broke a word a line (fidelity re-audit, 2026-12-29).
 */
export const DECISION_GRID = "min-[1400px]:grid-cols-[minmax(0,1fr)_220px] min-[1400px]:gap-5";

/** The full review's tabs over its story, and the side column beside them (approvals mockup `.rv-grid`). */
export const REVIEW_GRID = "lg:grid-cols-[minmax(0,1fr)_17rem] lg:gap-5 xl:grid-cols-[minmax(0,1fr)_20rem] xl:gap-8";

/** The digest as a row of the full review's readiness box, not a box inside it (mockup `.dgrow`). */
export const DIGEST_IN_BOX = "rounded-none border-0 border-t bg-transparent px-4 py-3";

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
export const APPROVALS_SPLIT = `${WORKSPACE_ROW} gap-4 md:items-start lg:gap-5`;

/** The open request in the inbox: the rest of the row, narrow enough to read. */
export const APPROVAL_PANE_MEASURE = `${WORKSPACE_PANE} ${READING_MEASURE}`;

/** The media query at which the list and the request sit side by side: Tailwind's `md`. */
export const APPROVALS_WIDE_QUERY = "(min-width: 48rem)";

/** The full review (/approvals/{id}, /approvals/changes/{id}): the tabs, plus the 20rem side column. */
export const APPROVAL_REVIEW_MEASURE = "w-full min-w-0 max-w-[92rem]";
