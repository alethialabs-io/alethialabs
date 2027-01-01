"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useQuery } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { markAllNotificationsRead } from "@/app/server/actions/notifications";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { isAfterMark, type BellReadMark } from "@/lib/notifications/unread";
import { orpc } from "@/lib/rpc/client";

// WHAT THIS VISIT OPENED. The server mark is the one durable answer (lib/notifications/read-mark.ts),
// and it is a single moment, so it cannot say "this one row is read". Opening a row must still clear
// its dot at once, so this tab remembers the rows opened in this visit, IN MEMORY ONLY: never written
// to disk, gone on reload, not shared with another tab or device. After a reload a row reads by the
// server mark again; Mark all read is what makes "read" durable everywhere.

let opened: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const EMPTY: ReadonlySet<string> = new Set();

/** Records that the row `key` was opened in this visit. */
export function markOpenedThisVisit(key: string): void {
	if (opened.has(key)) return;
	opened = new Set([...opened, key]);
	for (const l of listeners) l();
}

/** Forgets every row opened in this visit (tests; and Mark all read, which covers them all). */
export function resetOpenedThisVisit(): void {
	if (opened.size === 0) return;
	opened = new Set();
	for (const l of listeners) l();
}

/** Subscribes to the overlay. */
function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * The bell's read state: the person's server mark plus this visit's opened rows. `isUnread(key, at)`
 * answers for one entry:
 *  - opened in this visit → read;
 *  - mark not answered yet → read, so nothing flashes unread for the moment before the mark arrives
 *    (the `[org]` layout prefetches it, so a server render already knows it);
 *  - mark read failed → unread, the first-visit answer (the rows are listed either way);
 *  - no mark (first visit) or the entry happened after it → unread.
 *
 * The server render has no overlay (an empty set is the server snapshot), so the first client render
 * agrees with the server's HTML whatever this tab opened.
 */
export function useNotificationsMark() {
	const query = useQuery(orpc.notifications.mark.queryOptions());
	const seen = useSyncExternalStore(subscribe, () => opened, () => EMPTY);
	const mark: BellReadMark | undefined = query.data;
	const failed = query.isError && mark === undefined;

	const isUnread = useCallback(
		(key: string, at: string): boolean => {
			if (seen.has(key)) return false;
			if (mark === undefined) return failed;
			return isAfterMark(mark, at);
		},
		[seen, mark, failed],
	);

	const markAll = useActionMutation(markAllNotificationsRead, {
		invalidates: [orpc.notifications.mark.key()],
		// The rows read at once; the server's moment replaces this one when it answers.
		optimistic: [
			{
				key: orpc.notifications.mark.queryKey(),
				update: (): BellReadMark => ({ seenAt: new Date().toISOString() }),
			},
		],
		outcome: { on: "screen" },
		onSuccess: () => resetOpenedThisVisit(),
	});

	/** Mark all read: moves the server mark to now. */
	const markAllRead = useCallback(() => markAll.submit({}), [markAll]);

	return { isUnread, markOpened: markOpenedThisVisit, markAllRead };
}
