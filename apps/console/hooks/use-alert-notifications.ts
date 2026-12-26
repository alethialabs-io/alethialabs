"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useQuery } from "@tanstack/react-query";
import { notificationFeed, type NotificationFeed } from "@/hooks/use-job-notifications";
import type { AlertFeedItem } from "@/lib/queries/alerts-feed";
import { orpc } from "@/lib/rpc/client";

/**
 * The alerts half of the notifications bell: the org's open alerts (the in-app destination,
 * lib/queries/alerts-feed.ts) and how many are open. An open alert is not "unread" — it stays until
 * someone acknowledges, snoozes or resolves it on the Alerts page — so "Mark all read" leaves it, and
 * the bell's dot stays while one is open.
 *
 * NO POLL: an alert opening, counting an event or being resolved moves its row, which the `alerts`
 * change trigger turns into a hint for members who may `view_alerts` (lib/realtime/routing.ts); the
 * hint invalidates every `alerts.*` key (lib/query/topics.ts), this one included.
 */
export function useAlertNotifications(): {
	alerts: AlertFeedItem[];
	openCount: number;
	feed: NotificationFeed;
} {
	const query = useQuery(orpc.alerts.feed.queryOptions());
	return {
		alerts: query.data?.items ?? [],
		openCount: query.data?.openCount ?? 0,
		feed: notificationFeed(query),
	};
}
