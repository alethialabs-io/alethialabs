// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bounds of triage (acknowledge, snooze, resolve), shared by the server actions and the page
// that offers them. Pure constants, so a client component can import them.

/** The most alerts one triage call acts on: a page of the Open now list. */
export const ALERT_TRIAGE_MAX = 100;

/** The longest snooze: a week. A longer quiet is a rule change, not a snooze. */
export const ALERT_SNOOZE_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** The snooze choices, as a function of now. Times are local to the clock `now` is read from: tomorrow and Monday are at 09:00 there. */
export function snoozeChoices(now: Date): { id: "1h" | "4h" | "morning" | "monday"; until: Date }[] {
	const hour = (h: number) => new Date(now.getTime() + h * 60 * 60 * 1000);
	const morning = new Date(now);
	morning.setDate(now.getDate() + 1);
	morning.setHours(9, 0, 0, 0);
	const monday = new Date(now);
	monday.setDate(now.getDate() + (((8 - now.getDay()) % 7) || 7));
	monday.setHours(9, 0, 0, 0);
	return [
		{ id: "1h", until: hour(1) },
		{ id: "4h", until: hour(4) },
		{ id: "morning", until: morning },
		{ id: "monday", until: monday },
	];
}
