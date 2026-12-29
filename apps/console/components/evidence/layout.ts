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
// flex row from md up, not a grid), and the chain stops at the same reading measure as an open
// request, because its sentences are read. Two things differ. The dress: here the two columns share
// one bordered card with a rule between them. And the list's width: the approved mockup
// (evidence-final-2026-12-26) draws it at 330px from lg up. A row is a mark, `project / env` and one
// short sentence, and at the inbox's 24rem–440px the chain lost ~110px, so its truth sentence wrapped
// at 1440 (fidelity audit 2026-12-29, EVI-8).
// tests/components/shell/content-frame.test.ts holds the two pages to the same construction.

import { READING_MEASURE, WORKSPACE_PANE, WORKSPACE_ROW } from "@/components/approvals/layout";

/** The list beside the open environment's chain, inside one card. */
export const EVIDENCE_SPLIT = WORKSPACE_ROW;

/** The environments column: the mockup's 330px, never shrinking, ruled off from the chain (below it on a phone). */
export const EVIDENCE_LIST = "w-full min-w-0 md:w-[300px] md:shrink-0 lg:w-[330px] border-b border-border md:border-r md:border-b-0";

/** The open environment's column: the rest of the row. */
export const EVIDENCE_PANE = `${WORKSPACE_PANE} px-5 py-5 lg:px-8 lg:pt-6`;

/** The open environment's chain: the reading measure an open request uses. */
export const EVIDENCE_PANE_MEASURE = READING_MEASURE;
