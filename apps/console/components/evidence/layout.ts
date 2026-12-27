// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence workspace's frame, shared by the page and its route skeleton, so the skeleton is the
// page's shape by construction (RUBRIC S3).
//
// /evidence is a WORKSPACE, as /jobs and /approvals are: a list of environments beside the open
// environment's chain of custody. It renders full-bleed (FULL_BLEED_ORG_ROUTES in
// components/shell/content-frame.ts); centred inside the shell's 1200px frame it sat in a ~880px
// column with wide empty margins while the other two list-and-pane pages filled the screen.
//
// The widths are the inbox's, not new numbers: the list column is the same 22rem / 24rem / 440px as
// APPROVALS_SPLIT (a test holds the two templates equal), and the chain stops at the same reading
// measure as an open request (APPROVAL_PANE_MEASURE), because its sentences are read.

import { APPROVAL_PANE_MEASURE } from "@/components/approvals/layout";

/** The list at the workspace's fixed width, the open environment's chain beside it. */
export const EVIDENCE_SPLIT =
	"grid min-w-0 lg:grid-cols-[22rem_minmax(0,1fr)] xl:grid-cols-[24rem_minmax(0,1fr)] 2xl:grid-cols-[440px_minmax(0,1fr)]";

/** The open environment's chain: the reading measure an open request uses. */
export const EVIDENCE_PANE_MEASURE = APPROVAL_PANE_MEASURE;
