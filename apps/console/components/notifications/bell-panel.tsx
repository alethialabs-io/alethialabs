"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bell's popover body, to the signed-off 2026-12-31 redraw: a header that only says
// "Notifications" (and Mark all read while anything is unread), three headed groups — Open alerts,
// Waiting on you, Recent — with no count line (Δ1, Δ7), a list as tall as the window allows that
// fades over its last row while more is below (Δ5), and a footer to Your jobs and Your cases (Δ6).
// It renders a BellModel and nothing else, so each state is a prop a test can pass.

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { approvalsPath } from "@/lib/approvals/paths";
import { globalHref } from "@/lib/routing";
import { groupShows, type BellGroupId, type BellModel, type GroupTrouble } from "./bell-model";
import { AlertRow, CaseRow, DecidedRow, JobRow, WaitingRow } from "./bell-rows";

/** What the panel does when a row is opened or Mark all read is pressed. */
interface BellHandlers {
	onMarkAllRead: () => void;
	/** A row was opened: it reads as read for the rest of this visit. */
	onOpen: (readKey: string) => void;
}

/** The panel's props: the decided model, where links go, and the handlers. */
export interface BellPanelProps {
	model: BellModel;
	org: string;
	/** The viewer's user id, for Your jobs' Started by filter; null while unknown. */
	viewerId: string | null;
	handlers: BellHandlers;
}

/** The Jobs list filtered to jobs the viewer started (the list's own `authors` filter). */
function yourJobsHref(org: string, viewerId: string | null): string {
	const base = globalHref(org, "jobs");
	return viewerId ? `${base}?authors=${encodeURIComponent(viewerId)}` : base;
}

/**
 * Whether a scroll box has content below what it shows. One pixel of slack, because a fractional
 * zoom leaves `scrollHeight - clientHeight` at 0.5 when there is nothing more.
 */
function hasMoreBelow(box: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean {
	return box.scrollHeight - box.scrollTop - box.clientHeight > 1;
}

/** The popover's header, body and footer. */
export function BellPanel({ model, org, viewerId, handlers }: BellPanelProps) {
	const t = useTranslations("shell.notifications");
	const tw = useTranslations("shell.notifications.approval");
	const bodyRef = useRef<HTMLDivElement>(null);
	const [moreBelow, setMoreBelow] = useState(false);

	/** Re-reads whether the list continues below its visible end. */
	const measure = useCallback(() => {
		const box = bodyRef.current;
		if (box) setMoreBelow(hasMoreBelow(box));
	}, []);

	useEffect(() => {
		measure();
		const box = bodyRef.current;
		if (!box || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(measure);
		ro.observe(box);
		return () => ro.disconnect();
	}, [measure, model]);

	/** The sentence for a group's failed sources: the one that failed, or several. */
	function failedLine(group: BellGroupId, trouble: GroupTrouble): string {
		if (trouble.failed.length > 1) return t("failedSeveral");
		const id = trouble.failed[0]?.id;
		if (group === "alerts") return t("failedAlerts");
		if (group === "waiting") return t("failedApprovals");
		return id === "support" ? t("failedSupport") : t("failedJobs");
	}

	/** A group's failure (with Try again) and its refusals (one sentence each, no retry). */
	function troubleOf(group: BellGroupId): ReactNode {
		const trouble = model.trouble[group];
		return (
			<>
				{trouble.failed.length > 0 && (
					<RegionError
						title={t("failedTitle")}
						description={failedLine(group, trouble)}
						onRetry={() => {
							for (const s of trouble.failed) s.feed.retry();
						}}
						className="gap-3 border-b border-border/50 p-4 md:p-4"
					/>
				)}
				{trouble.refused.map((id) => (
					<p
						key={id}
						data-state="forbidden"
						className="border-b border-border/50 px-4 py-2.5 text-ui-xs text-text-tertiary"
					>
						{id === "jobs" ? t("jobsRefused") : id === "support" ? t("supportRefused") : t("approvalsRefused")}
					</p>
				))}
			</>
		);
	}

	/** One skeleton row in the shape of a bell row. */
	function skeletonRow(key: number): ReactNode {
		return (
			<div key={key} className="flex items-center gap-3 border-b border-border/50 px-4 py-2.5">
				<Skeleton className="h-3.5 w-3.5 shrink-0 rounded-full" />
				<div className="min-w-0 flex-1 space-y-1.5">
					<Skeleton className="h-3 w-2/3" />
					<Skeleton className="h-2.5 w-1/2" />
				</div>
			</div>
		);
	}

	/** One headed group: a region named by its heading. */
	function group(id: BellGroupId, heading: string, children: ReactNode): ReactNode {
		if (!groupShows(model, id)) return null;
		const headingId = `bell-group-${id}`;
		return (
			<section aria-labelledby={headingId} data-group={id}>
				<p
					id={headingId}
					className="border-b border-border/50 px-4 pb-1.5 pt-2.5 text-ui-xs font-medium text-text-secondary"
				>
					{heading}
				</p>
				{children}
				{model.loading[id] && (
					<div role="status" aria-label={t("loadingLabel")} data-state="pending">
						{skeletonRow(0)}
					</div>
				)}
				{troubleOf(id)}
			</section>
		);
	}

	const moreLink = "block border-b border-border/50 px-4 py-2 text-ui-xs text-text-secondary hover:bg-muted/50 hover:text-foreground";

	return (
		<div className="flex flex-col">
			<div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
				<p className="text-ui-md font-semibold text-foreground">{t("title")}</p>
				{model.unreadCount > 0 && (
					<button
						type="button"
						onClick={handlers.onMarkAllRead}
						className="text-ui-xs text-text-secondary transition-colors hover:text-foreground"
					>
						{t("markAllRead")}
					</button>
				)}
			</div>
			<div
				ref={bodyRef}
				onScroll={measure}
				data-more-below={moreBelow ? "true" : undefined}
				className={cn(
					"max-h-[calc(100dvh-200px)] overflow-y-auto overscroll-contain",
					moreBelow &&
						"[mask-image:linear-gradient(to_bottom,#000_calc(100%-48px),transparent)]",
				)}
			>
				{model.pending ? (
					<div role="status" aria-label={t("loadingLabel")} data-state="pending">
						{[0, 1, 2, 3].map((i) => skeletonRow(i))}
					</div>
				) : (
					<>
						{group(
							"alerts",
							t("groupAlerts"),
							<>
								{model.alerts.map((a) => (
									<AlertRow key={`alert-${a.id}`} n={a} org={org} />
								))}
								{model.alertsMore > 0 && (
									<Link href={globalHref(org, "alerts")} className={moreLink}>
										{t("alertsMore", { count: model.alertsMore })}
									</Link>
								)}
							</>,
						)}
						{group(
							"waiting",
							tw("waitingHeading"),
							<>
								{model.waiting.map((n) => (
									<WaitingRow key={n.key} n={n} org={org} onRead={handlers.onOpen} />
								))}
								{model.waitingMore && (
									<Link href={approvalsPath(org)} className={moreLink}>
										{tw("seeAllWaiting")}
									</Link>
								)}
							</>,
						)}
						{group(
							"recent",
							t("groupRecent"),
							model.recent.map((item) =>
								item.kind === "job" ? (
									<JobRow key={item.key} n={item.job} org={org} onRead={handlers.onOpen} />
								) : item.kind === "support" ? (
									<CaseRow key={item.key} n={item.support} org={org} onRead={handlers.onOpen} />
								) : (
									<DecidedRow key={item.key} n={item.approval} org={org} onRead={handlers.onOpen} />
								),
							),
						)}
						{model.empty && (
							<EmptyState
								title={t("emptyTitle")}
								description={t("emptyDescription")}
								className="p-6 md:p-6"
							/>
						)}
					</>
				)}
			</div>
			{!model.pending && (model.links.jobs || model.links.cases) && (
				<nav
					aria-label={t("footerLabel")}
					className="flex gap-4 border-t border-border px-4 py-2.5 text-ui-xs"
				>
					{model.links.jobs && (
						<Link
							href={yourJobsHref(org, viewerId)}
							className="text-text-secondary underline underline-offset-3 hover:text-foreground"
						>
							{t("yourJobs")}
						</Link>
					)}
					{model.links.cases && (
						<Link
							href={globalHref(org, "support/my-cases")}
							className="text-text-secondary underline underline-offset-3 hover:text-foreground"
						>
							{t("yourCases")}
						</Link>
					)}
				</nav>
			)}
		</div>
	);
}
