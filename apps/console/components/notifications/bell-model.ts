// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE BELL'S MODEL: what the four sources say, arranged into the three headed groups of the
// 2026-12-31 redraw (Open alerts · Waiting on you · Recent) and the four body states the bell keeps
// apart (#6114). Pure, so every state the popover can show is a value a unit test can build, and
// the popover (shell/notifications-popover.tsx) only reads the hooks and renders this.

import type { StatusTier } from "@repo/ui/status-badge";
import type { JobNotification, NotificationFeed } from "@/hooks/use-job-notifications";
import type { SupportNotification } from "@/hooks/use-support-notifications";
import type { ApprovalNotification } from "@/hooks/use-approval-notifications";
import type { AlertFeedItem } from "@/lib/queries/alerts-feed";
import type { AlertSeverity, SupportCaseStatus } from "@/lib/db/schema/enums";

/** One of the bell's four sources. */
type BellSourceId = "jobs" | "support" | "alerts" | "approvals";

/** The three headed groups, in the order they are drawn. */
export type BellGroupId = "alerts" | "waiting" | "recent";

/** Which group reports on a source's failure or refusal: the group its rows would have been in. */
const GROUP_OF_SOURCE: Record<BellSourceId, BellGroupId> = {
	alerts: "alerts",
	// The approvals read also carries decisions (they sort into Recent), but what is lost when it
	// fails is first of all what is waiting on you.
	approvals: "waiting",
	jobs: "recent",
	support: "recent",
};

/** A source as the bell sees it: its id and its read status, with the retry for an error. */
interface BellSource {
	id: BellSourceId;
	feed: NotificationFeed;
}

/** One entry of Recent: a finished job, a case with activity, or a decision on your request. */
type RecentItem =
	| { kind: "job"; key: string; ts: number; job: JobNotification }
	| { kind: "support"; key: string; ts: number; support: SupportNotification }
	| { kind: "decided"; key: string; ts: number; approval: ApprovalNotification };

/** What each source hook hands the bell (the fields of the hooks' returns it reads). */
export interface BellInputs {
	jobs: { notifications: JobNotification[]; unreadCount: number; feed: NotificationFeed };
	support: { notifications: SupportNotification[]; unreadCount: number; feed: NotificationFeed };
	alerts: { alerts: AlertFeedItem[]; openCount: number; feed: NotificationFeed };
	approvals: {
		notifications: ApprovalNotification[];
		waitingMore: boolean;
		unreadCount: number;
		feed: NotificationFeed;
	};
}

/** A group's failed and refused sources, which it reports under its own heading. */
export interface GroupTrouble {
	failed: BellSource[];
	refused: BellSourceId[];
}

/** Everything the popover renders, decided. */
export interface BellModel {
	alerts: AlertFeedItem[];
	/** Open alerts beyond the ones listed: the "N more open alerts on the Alerts page" link. */
	alertsMore: number;
	waiting: ApprovalNotification[];
	/** More requests wait than the bell lists: the "See everything waiting in Approvals" link. */
	waitingMore: boolean;
	recent: RecentItem[];
	trouble: Record<BellGroupId, GroupTrouble>;
	/**
	 * A group whose own read is still out, once the panel is past its first skeleton: the group draws
	 * its heading and a skeleton row until that read answers, so a read that is late never reads as
	 * "nothing waiting on you".
	 */
	loading: Record<BellGroupId, boolean>;
	/** No source has answered with a row yet and one is still reading: the skeleton, nothing else. */
	pending: boolean;
	/** Every source that could answer did, none has a row, and none failed: "Nothing new". */
	empty: boolean;
	/** Jobs, cases and approvals not yet read. Open alerts are not "unread". */
	unreadCount: number;
	/** Open alerts in all (they keep the bell's dot on until resolved on Alerts). */
	openAlerts: number;
	/** Whether the footer may offer each link: a refused source's page would refuse too. */
	links: { jobs: boolean; cases: boolean };
}

/** Whether a group draws: it has rows, or something to say about a source of its own. */
export function groupShows(model: BellModel, group: BellGroupId): boolean {
	const rows =
		group === "alerts" ? model.alerts.length : group === "waiting" ? model.waiting.length : model.recent.length;
	const t = model.trouble[group];
	return rows > 0 || model.loading[group] || t.failed.length > 0 || t.refused.length > 0;
}

/** Milliseconds of an ISO instant, or 0 when it is not one (it then sorts last). */
function ms(iso: string): number {
	const n = Date.parse(iso);
	return Number.isFinite(n) ? n : 0;
}

/**
 * Arranges the four sources into the bell. A role that cannot view alerts simply has no alert rows
 * and no sentence about them (nothing of theirs is missing); every other refused source is named
 * under its group, without a retry, and a failed one is named with a retry. A failure is never
 * reported as "Nothing new".
 */
export function buildBell(input: BellInputs): BellModel {
	const sources: BellSource[] = [
		{ id: "jobs", feed: input.jobs.feed },
		{ id: "support", feed: input.support.feed },
		...(input.alerts.feed.status === "forbidden" ? [] : [{ id: "alerts" as const, feed: input.alerts.feed }]),
		{ id: "approvals", feed: input.approvals.feed },
	];

	const waiting = input.approvals.notifications.filter((n) => n.reason === "waiting");
	const recent: RecentItem[] = [
		...input.jobs.notifications.map<RecentItem>((job) => ({
			kind: "job",
			key: `job-${job.jobId}`,
			ts: ms(job.createdAt),
			job,
		})),
		...input.support.notifications.map<RecentItem>((support) => ({
			kind: "support",
			key: `support-${support.caseId}`,
			ts: ms(support.lastMessageAt),
			support,
		})),
		...input.approvals.notifications
			.filter((n) => n.reason === "decided")
			.map<RecentItem>((approval) => ({ kind: "decided", key: approval.key, ts: ms(approval.at), approval })),
	].sort((a, b) => b.ts - a.ts);

	const trouble: Record<BellGroupId, GroupTrouble> = {
		alerts: { failed: [], refused: [] },
		waiting: { failed: [], refused: [] },
		recent: { failed: [], refused: [] },
	};
	const loading: Record<BellGroupId, boolean> = { alerts: false, waiting: false, recent: false };
	for (const s of sources) {
		if (s.feed.status === "pending") loading[GROUP_OF_SOURCE[s.id]] = true;
		if (s.feed.status === "error") trouble[GROUP_OF_SOURCE[s.id]].failed.push(s);
		if (s.feed.status === "forbidden") trouble[GROUP_OF_SOURCE[s.id]].refused.push(s.id);
	}

	const rowCount = input.alerts.alerts.length + waiting.length + recent.length;
	const anyPending = sources.some((s) => s.feed.status === "pending");
	const anyReady = sources.some((s) => s.feed.status === "ready");
	const anyFailed = sources.some((s) => s.feed.status === "error");

	return {
		alerts: input.alerts.alerts,
		alertsMore: Math.max(0, input.alerts.openCount - input.alerts.alerts.length),
		waiting,
		waitingMore: input.approvals.waitingMore,
		recent,
		trouble,
		loading,
		pending: rowCount === 0 && anyPending,
		empty: rowCount === 0 && anyReady && !anyPending && !anyFailed,
		unreadCount: input.jobs.unreadCount + input.support.unreadCount + input.approvals.unreadCount,
		openAlerts: input.alerts.openCount,
		links: {
			jobs: input.jobs.feed.status !== "forbidden",
			cases: input.support.feed.status !== "forbidden",
		},
	};
}

/** Severity onto the row's one status mark (Δ3): critical is failed's mark, warning caution's. */
export function alertTier(severity: AlertSeverity): StatusTier {
	return severity === "critical" ? "failed" : severity === "warning" ? "caution" : "idle";
}

/** A finished job's outcome onto its mark: failed, cancelled (grey) or done. */
export function jobTier(status: JobNotification["status"]): StatusTier {
	return status === "FAILED" ? "failed" : status === "CANCELLED" ? "disabled" : status === "SUCCESS" ? "active" : "idle";
}

/**
 * A case's status onto its mark. Awaiting your reply is the one that asks something of you, so it
 * takes caution's mark (Δ3: "amber … awaiting your reply"); waiting on support is in flight; a
 * resolved case is settled but reopenable; a closed one is inert.
 */
export function caseTier(status: SupportCaseStatus): StatusTier {
	const tiers: Record<SupportCaseStatus, StatusTier> = {
		pending_customer: "caution",
		open: "pending",
		pending_support: "pending",
		resolved: "idle",
		closed: "disabled",
	};
	return tiers[status];
}

/** A decision on your request: approved is done, denied is failed. */
export function decidedTier(decision: ApprovalNotification["decision"]): StatusTier {
	return decision === "denied" ? "failed" : "active";
}
