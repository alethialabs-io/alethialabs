// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bounds of triage (acknowledge, snooze, resolve), shared by the server actions and the page
// that offers them. Pure constants, so a client component can import them.

/** The most alerts one triage call acts on: a page of the Open now list. */
export const ALERT_TRIAGE_MAX = 100;

/** The longest snooze: a week. A longer quiet is a rule change, not a snooze. */
export const ALERT_SNOOZE_MAX_MS = 7 * 24 * 60 * 60 * 1000;
