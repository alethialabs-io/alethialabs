// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How much of a waiting request's window is left. The rail and the decision read it against the shared
// seconds clock; under five minutes a caution marker replaces the plain time (design 2026-12-26 §5).

/** Under this many milliseconds left, a request is "expiring soon" (spec §1.4). */
const EXPIRING_SOON_MS = 5 * 60 * 1000;

/** What is left of a waiting request's window, read against `now`. */
export interface Remaining {
	/** Milliseconds left; 0 or less once it has expired. */
	ms: number;
	/** Inside the last five minutes, and not yet expired. */
	soon: boolean;
	expired: boolean;
}

/** The window left before `expiresAt`, at `now` (epoch ms). */
export function remainingAt(expiresAt: string, now: number): Remaining {
	const ms = Date.parse(expiresAt) - now;
	return { ms, soon: ms > 0 && ms <= EXPIRING_SOON_MS, expired: ms <= 0 };
}
