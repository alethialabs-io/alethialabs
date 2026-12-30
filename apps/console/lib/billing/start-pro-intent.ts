// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A one-time note that someone chose Pro on an onboarding page served before the first-run redraw
// (2026-12-29), which asked for the plan itself. Onboarding no longer takes a plan, so that choice is
// carried here instead of being dropped: the request proxy (`proxy.ts`) turns the new organization's
// first page (`/{slug}/~/new`) into the "Start Pro" modal (`/{slug}?start=pro`) ONCE, and clears the
// note in the same response — whether or not the modal can then be drawn, so the page never bounces
// twice. It names the organization, nothing else; the destination is still membership-gated.

/** The cookie that carries the note: the organization's slug. */
export const START_PRO_INTENT_COOKIE = "alethia_start_pro";

/** How long the note lives: long enough to reach the first page, short enough not to linger. */
export const START_PRO_INTENT_MAX_AGE_SECONDS = 600;

/**
 * Where a request for `path` goes instead, given the note's value: `/{slug}?start=pro` when `path` is
 * exactly that organization's `/{slug}/~/new`, else null (the request goes on as asked).
 */
export function startProIntentTarget(path: string, noted: string | null | undefined): string | null {
	if (!noted || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(noted)) return null;
	return path === `/${noted}/~/new` ? `/${noted}?start=pro` : null;
}
