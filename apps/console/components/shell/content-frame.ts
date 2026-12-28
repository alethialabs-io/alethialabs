// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The console's ONE content width, written once and read by the shells.
 *
 * RUBRIC.md S2 is "exactly one max-width governs the content, and it comes from the shell". Before
 * this constant existed neither `AppShell` nor `ProjectShell` declared a width at all, so ten pages
 * ran edge-to-edge on a wide monitor and five others each hand-rolled a number of their own
 * (`max-w-[1360px]`, `max-w-[1200px]`, `max-w-4xl`, `max-w-5xl`, `max-w-[920px]`). Those numbers are
 * deleted; this is what replaces them.
 *
 * **1200px is not a new number.** `SettingsShell` and `SupportShell` already centre their column at
 * exactly this width, and both live outside this unit's scope, so adopting their value is what makes
 * the four shells agree rather than adding a fifth opinion. A page that re-declares it is an S4
 * failure precisely because the shell above it already owns it.
 *
 * `min-w-0` is load-bearing next to `w-full`: without it a flex/grid child holding a wide table sets
 * its own min-content width and the frame stops constraining anything.
 */
export const CONTENT_FRAME = "mx-auto w-full min-w-0 max-w-[1200px]";

/**
 * The org routes that are a WORKSPACE, not a document: a list beside the open item, each pane filling
 * its share of the screen. Centring one inside CONTENT_FRAME left about 220px empty on each side of a
 * 1568px screen while the list's rows wrapped their type names and truncated their targets (Jobs final
 * design 2026-12-26 §1: the list is a fixed readable width and the pane takes the rest). These render
 * full-bleed, as the project workspace does; every other org route keeps the one frame.
 *
 * /approvals is the same shape (an inbox beside the open request) and had the same defect; its frame is
 * components/approvals/layout.ts. /evidence (the environments beside the open one's chain of custody) is
 * the third; its frame is components/evidence/layout.ts.
 *
 * Matched on the segment after `~` (`/{org}/~/jobs`, `/{org}/~/jobs/{id}`, `/{org}/~/approvals/…`).
 */
export const FULL_BLEED_ORG_ROUTES: readonly string[] = ["jobs", "approvals", "evidence"];

/** Whether the path's segments name a full-bleed org workspace (see {@link FULL_BLEED_ORG_ROUTES}). */
export function isFullBleedOrgRoute(segments: readonly string[]): boolean {
	return segments[1] === "~" && segments[2] !== undefined && FULL_BLEED_ORG_ROUTES.includes(segments[2]);
}
