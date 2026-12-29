// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A one-time note that someone chose Pro on an onboarding page served before the first-run redraw
// (2026-12-29), which asked for the plan itself. Onboarding no longer takes a plan, so that choice is
// carried here instead of being dropped: the new organization's first page sends them to the
// "Start Pro" modal once, and the modal clears the note. It names the organization, nothing else.

/** The cookie that carries the note: the organization's slug. */
export const START_PRO_INTENT_COOKIE = "alethia_start_pro";

/** How long the note lives: long enough to reach the first page, short enough not to linger. */
export const START_PRO_INTENT_MAX_AGE_SECONDS = 600;
