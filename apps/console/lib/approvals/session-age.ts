// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How old a console sign-in may be and still decide an approval. A leaf with no imports, so the
// decision (decide.ts, server) and the page that warns before the click (components/approvals/
// approval-reauth.tsx, client) read one number.

/**
 * How old a console sign-in may be and still decide: one day, Better Auth's own default for a "fresh"
 * session (the age its sensitive endpoints require).
 */
export const DECIDER_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
