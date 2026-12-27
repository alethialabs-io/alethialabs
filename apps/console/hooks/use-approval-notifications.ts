"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { notificationFeed } from "@/hooks/use-job-notifications";
import type { BellApprovalEntry } from "@/lib/approvals/bell";
import { orpc } from "@/lib/rpc/client";
import { useNotificationsStore } from "@/lib/stores/use-notifications-store";

/** A bell entry from the approvals read, with whether this browser has acknowledged it. */
export interface ApprovalNotification extends BellApprovalEntry {
	read: boolean;
}

/**
 * The approvals half of the notifications bell (feedback-system SPEC §5.5): the requests waiting on
 * the person, and the decisions others made on their requests, from `approvals.bell` — the mirror of
 * `useSupportNotifications`. An entry is unread until acknowledged here, by its key, so the decision
 * on a request the person saw waiting is news again.
 *
 * NO POLL. A plan approval recorded, decided, used or replaced fires the `environments` topic, which
 * invalidates every `orpc.approvals` key (lib/query/topics.ts), so the bell follows the inbox within
 * about a second; while the stream is down, the sanctioned fallback poll covers it. An access change
 * fires no topic of its own: its entries are as fresh as the last refetch of this key (any approvals
 * invalidation, or the window regaining focus past the shared 30-second staleness).
 */
export function useApprovalNotifications() {
	const bellQuery = useQuery(orpc.approvals.bell.queryOptions());
	const approvalAcks = useNotificationsStore((s) => s.approvalAcks);
	const markApprovalRead = useNotificationsStore((s) => s.markApprovalRead);
	const markAllApprovalsRead = useNotificationsStore((s) => s.markAllApprovalsRead);

	const notifications = useMemo<ApprovalNotification[]>(() => {
		const acked = new Set(approvalAcks);
		return (bellQuery.data?.entries ?? []).map((entry) => ({ ...entry, read: acked.has(entry.key) }));
	}, [bellQuery.data, approvalAcks]);

	const unreadCount = useMemo(() => notifications.filter((n) => !n.read).length, [notifications]);

	/** Acknowledges one entry, by its key. */
	const markAsRead = useCallback((key: string) => markApprovalRead(key), [markApprovalRead]);

	/** Acknowledges every entry the bell shows. */
	const markAllRead = useCallback(
		() => markAllApprovalsRead(notifications.map((n) => n.key)),
		[markAllApprovalsRead, notifications],
	);

	return {
		notifications,
		/** More requests wait on the person than the bell shows: the inbox holds the rest. */
		waitingMore: bellQuery.data?.waitingMore ?? false,
		unreadCount,
		markAsRead,
		markAllRead,
		feed: notificationFeed(bellQuery),
	};
}
