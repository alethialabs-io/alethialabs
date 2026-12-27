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

/** The inbox: the list at a fixed width, the open request beside it. */
export const APPROVALS_SPLIT = "grid items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)] xl:grid-cols-[24rem_minmax(0,1fr)] 2xl:grid-cols-[440px_minmax(0,1fr)]";

/** The open request in the inbox: wide enough for its two columns, narrow enough to read. */
export const APPROVAL_PANE_MEASURE = "w-full min-w-0 max-w-[72rem]";

/** The full review (/approvals/{id}, /approvals/changes/{id}): the tabs, plus the 20rem side column. */
export const APPROVAL_REVIEW_MEASURE = "w-full min-w-0 max-w-[92rem]";
