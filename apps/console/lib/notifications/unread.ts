// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bell's unread rule, client-safe: an entry is unread when it happened after the person's server
// read mark (lib/notifications/read-mark.ts), or when there is no mark yet (first visit: nothing has
// been seen), unless the person opened it in this visit (the per-tab overlay in
// hooks/use-notifications-mark.ts).

/** The bell's mark as the browser reads it: when the person last marked everything read, if ever. */
export interface BellReadMark {
	/** ISO time of the last Mark all read in this org; null when the person never pressed it. */
	seenAt: string | null;
}

/**
 * Whether an entry that happened at `at` is after `mark`. No mark at all is "after" (first visit), and
 * so is an unreadable time: the entry is shown as unread and the person can clear it.
 */
export function isAfterMark(mark: BellReadMark | null | undefined, at: string): boolean {
	if (!mark?.seenAt) return true;
	const t = Date.parse(at);
	const seen = Date.parse(mark.seenAt);
	if (!Number.isFinite(t) || !Number.isFinite(seen)) return true;
	return t > seen;
}
