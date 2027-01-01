"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useMemo } from "react";
import { notificationFeed, type IsUnread } from "@/hooks/use-job-notifications";
import { useSupportCasesQuery } from "@/lib/query/use-support-cases-query";
import type {
	SupportAuthorType,
	SupportCaseStatus,
} from "@/lib/db/schema/enums";

/** A bell entry derived from a recent support case with activity. */
export interface SupportNotification {
	caseId: string;
	caseNumber: number;
	subject: string;
	status: SupportCaseStatus;
	lastAuthorType: SupportAuthorType;
	/** ISO timestamp of the case's most recent message. */
	lastMessageAt: string;
	/**
	 * What opening this row records as read in this visit: the case AND its newest message, so a later
	 * reply on a case opened earlier in the visit is unread again (G-08).
	 */
	readKey: string;
	read: boolean;
}

const MAX_NOTIFICATIONS = 20;

/**
 * Derives the support half of the notifications-bell feed live from the shared support-cases query —
 * the mirror of `useJobNotifications`. Pure (no toasts — those live in `use-support-toasts.ts`). A
 * case is unread only when BOTH answers say so: the case's own server watermark (`unread`: a message
 * the person has not read on the case) and the bell's (`isUnread`: its newest message is after the
 * person's read mark and the row was not opened in this visit). Capped to the most-recent cases.
 */
export function useSupportNotifications(isUnread: IsUnread) {
	const casesQuery = useSupportCasesQuery();
	const cases = casesQuery.data;

	const notifications = useMemo<SupportNotification[]>(() => {
		return (cases ?? [])
			.slice()
			.sort(
				(a, b) =>
					new Date(b.last_message_at).getTime() -
					new Date(a.last_message_at).getTime(),
			)
			.slice(0, MAX_NOTIFICATIONS)
			.map((c) => {
				const lastMessageAt = new Date(c.last_message_at).toISOString();
				const readKey = `case:${c.id}:${lastMessageAt}`;
				return {
					caseId: c.id,
					caseNumber: c.case_number,
					subject: c.subject,
					status: c.status,
					lastAuthorType: c.last_author_type,
					lastMessageAt,
					readKey,
					read: !c.unread || !isUnread(readKey, lastMessageAt),
				};
			});
	}, [cases, isUnread]);

	const unreadCount = useMemo(
		() => notifications.filter((n) => !n.read).length,
		[notifications],
	);

	return {
		notifications,
		unreadCount,
		feed: notificationFeed(casesQuery),
	};
}
