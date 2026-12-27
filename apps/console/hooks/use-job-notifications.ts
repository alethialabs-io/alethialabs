"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useMemo } from "react";
import { useViewer } from "@/components/providers/viewer-provider";
import { useRecentJobsQuery } from "@/lib/query/use-jobs-query";
import { readStatusOf, type ReadStatus, type StatusQuery } from "@/lib/query/read-status";
import { useNotificationsStore } from "@/lib/stores/use-notifications-store";
import { NOTIFY_JOB_TYPES } from "@/lib/jobs/toast-copy";
import type {
	ProvisionJobStatus as PublicProvisionJobStatus,
	ProvisionJobType as PublicProvisionJobType,
} from "@/lib/db/schema";

/** A bell entry derived from a recent notifiable job. */
export interface JobNotification {
	jobId: string;
	jobType: PublicProvisionJobType;
	status: PublicProvisionJobStatus;
	projectName: string | null;
	environmentName: string | null;
	/** ISO timestamp of completion (or of creation, when the store kept no completion time). */
	createdAt: string;
	read: boolean;
}

const MAX_NOTIFICATIONS = 20;
const TERMINAL: ReadonlySet<PublicProvisionJobStatus> = new Set([
	"SUCCESS",
	"FAILED",
	"CANCELLED",
]);

/**
 * Whether a job entry asks for the person's attention: unread, and not a success (SPEC §5.5, the
 * badge rule). A job you started that went fine is listed, as the durable record of its toast, but it
 * neither counts toward the bell's badge nor carries an unread dot: a badge reading 7 for seven things
 * that went fine teaches people to ignore it. A failed or cancelled job counts until it is read.
 */
export function jobWantsAttention(n: Pick<JobNotification, "status" | "read">): boolean {
	return !n.read && (n.status === "FAILED" || n.status === "CANCELLED");
}

/** One bell source's read status plus the retry for its `error` render. */
export interface NotificationFeed {
	status: ReadStatus;
	/** Re-run the source's read. Only meaningful for `error`. */
	retry: () => void;
}

/**
 * A bell source's {@link NotificationFeed}, from its query. Before #6114 the bell read `data ?? []`,
 * so a failed or refused read rendered as "You're all caught up!".
 */
export function notificationFeed(
	query: StatusQuery & { refetch?: () => Promise<unknown> },
): NotificationFeed {
	return {
		status: readStatusOf(query),
		retry: () => {
			void query.refetch?.();
		},
	};
}

/**
 * Derives the notifications-bell feed live from the shared jobs query plus the persisted
 * read-state store. Pure (no toasts — those live in `use-job-toasts.ts`) and stateless, so
 * the feed is always correct and survives navigation/reloads (the old hook kept an ephemeral
 * list that emptied on every remount). It lists only FINISHED jobs (SPEC §5.5 item 1: "once they
 * finish"); a running job is on its own page and row, not in the bell. The unread count is
 * {@link jobWantsAttention}: failed and cancelled jobs not yet read, never a success.
 *
 * Only the viewer's own jobs (SPEC §5.5: the bell does not carry teammates' jobs, #10094); until the
 * viewer is known, none.
 */
export function useJobNotifications() {
	const jobsQuery = useRecentJobsQuery();
	const jobs = jobsQuery.data;
	const viewerId = useViewer().viewer?.id ?? null;
	const readJobIds = useNotificationsStore((s) => s.readJobIds);
	const markRead = useNotificationsStore((s) => s.markRead);
	const markAllReadStore = useNotificationsStore((s) => s.markAllRead);

	const readSet = useMemo(() => new Set(readJobIds), [readJobIds]);

	const notifications = useMemo<JobNotification[]>(() => {
		// getJobs() already returns newest-first; take the most recent notifiable ones.
		return (jobs ?? [])
			.filter(
				(j) =>
					NOTIFY_JOB_TYPES.has(j.job_type) &&
					TERMINAL.has(j.status) &&
					viewerId !== null &&
					j.user_id === viewerId,
			)
			.slice(0, MAX_NOTIFICATIONS)
			.map((j) => {
				const ts = j.completed_at ?? j.created_at;
				return {
					jobId: j.id,
					jobType: j.job_type,
					status: j.status,
					projectName: j.project_name,
					environmentName: j.environment_name,
					createdAt: new Date(ts).toISOString(),
					read: readSet.has(j.id),
				};
			});
	}, [jobs, readSet, viewerId]);

	const unreadCount = useMemo(
		() => notifications.filter(jobWantsAttention).length,
		[notifications],
	);

	const markAsRead = useCallback(
		(jobId: string) => markRead(jobId),
		[markRead],
	);

	const markAllRead = useCallback(
		() => markAllReadStore(notifications.map((n) => n.jobId)),
		[markAllReadStore, notifications],
	);

	return {
		notifications,
		unreadCount,
		markAsRead,
		markAllRead,
		feed: notificationFeed(jobsQuery),
	};
}
