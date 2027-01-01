"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { notificationFeed, type IsUnread } from "@/hooks/use-job-notifications";
import type { BellApprovalEntry } from "@/lib/approvals/bell";
import { orpc } from "@/lib/rpc/client";

/** A bell entry from the approvals read, with whether the person has seen it. */
export interface ApprovalNotification extends BellApprovalEntry {
	read: boolean;
}

/**
 * The approvals half of the notifications bell (feedback-system SPEC §5.5): the requests waiting on
 * the person, and the decisions others made on their requests, from `approvals.bell` — the mirror of
 * `useSupportNotifications`. An entry is unread when it is news after the person's read mark (made,
 * for a waiting request; decided, for a decision: `news_at`) and was not opened in this visit. Its
 * overlay key is the entry's key (`waiting:<id>` / `decided:<id>`), so the decision on a request the
 * person opened while it waited is news again.
 *
 * NO POLL. A plan approval recorded, decided, used or replaced fires the `environments` topic, which
 * invalidates every `orpc.approvals` key (lib/query/topics.ts), so the bell follows the inbox within
 * about a second; while the stream is down, the sanctioned fallback poll covers it. An access change
 * fires no topic of its own: its entries are as fresh as the last refetch of this key (any approvals
 * invalidation, or the window regaining focus past the shared 30-second staleness).
 */
export function useApprovalNotifications(isUnread: IsUnread) {
	const bellQuery = useQuery(orpc.approvals.bell.queryOptions());

	const notifications = useMemo<ApprovalNotification[]>(
		() => (bellQuery.data?.entries ?? []).map((entry) => ({ ...entry, read: !isUnread(entry.key, entry.news_at) })),
		[bellQuery.data, isUnread],
	);

	const unreadCount = useMemo(() => notifications.filter((n) => !n.read).length, [notifications]);

	return {
		notifications,
		/** More requests wait on the person than the bell shows: the inbox holds the rest. */
		waitingMore: bellQuery.data?.waitingMore ?? false,
		unreadCount,
		feed: notificationFeed(bellQuery),
	};
}
