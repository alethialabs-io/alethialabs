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
// It is built from the ONE workspace construction in components/approvals/layout.ts (WORKSPACE_ROW, a
// flex row from md up, not a grid): the list column is the inbox's 300px / 22rem / 24rem / 440px, and
// the chain stops at the same reading measure as an open request, because its sentences are read. The
// difference is only the dress: here the two columns share one bordered card with a rule between them.
// tests/components/shell/content-frame.test.ts holds the two pages to the same construction.

import { READING_MEASURE, WORKSPACE_LIST, WORKSPACE_PANE, WORKSPACE_ROW } from "@/components/approvals/layout";

/** The list beside the open environment's chain, inside one card. */
export const EVIDENCE_SPLIT = WORKSPACE_ROW;

/** The environments column: the workspace list width, ruled off from the chain (below it on a phone). */
export const EVIDENCE_LIST = `${WORKSPACE_LIST} border-b border-border md:border-r md:border-b-0`;

/** The open environment's column: the rest of the row. */
export const EVIDENCE_PANE = `${WORKSPACE_PANE} px-6 py-6 lg:px-8`;

/** The open environment's chain: the reading measure an open request uses. */
export const EVIDENCE_PANE_MEASURE = READING_MEASURE;
