"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE RAIL (approvals final design 2026-12-26 §1, §11): the tabs — Waiting on you · On others · Decided,
// or Waiting · Decided for a viewer who decides nothing — and the requests in the current tab as a
// listbox, each row three lines: what is asked, the one-line reason (only when it says something) or a
// decided row's short outcome, and who asked, when, and the time left. Waiting rows come soonest
// expiry first; the server splits the tabs and pages the list (keyset; the inbox passes its `ListFooter`). No counts.

import { formatMinutes } from "@repo/format";
import { Skeleton } from "@repo/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@repo/ui/tabs";
import { cn } from "@repo/ui/utils";
import { ArrowRight, Clock } from "lucide-react";
import { useTranslations } from "next-intl";
import type { KeyboardEvent, ReactNode } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useSecondsClock } from "@/components/jobs/columns";
import type { InboxRow } from "@/lib/queries/approvals-inbox";
import type { KeysetList } from "@/lib/query/use-keyset-list";
import { remainingAt } from "./approval-remaining";
import { RequesterMark } from "./approval-marks";
import { reasonLine, type ReasonLine, shortOutcome } from "./approval-reason";
import { approvalTitle } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import type { InboxTab } from "./approvals-query";
import { personInSentence } from "./approval-person";
import { useRelativeTime } from "@/components/time/relative-time";

/** The props of {@link ApprovalRail}. */
export interface ApprovalRailProps {
	tab: InboxTab;
	/** Which tabs the viewer has: all three, or Waiting (others) and Decided for one who decides nothing. */
	decides: boolean;
	onTab: (tab: InboxTab) => void;
	list: KeysetList<InboxRow, unknown>;
	selectedId: string | null;
	viewerId: string | null;
	onOpen: (row: InboxRow) => void;
	/** `↵` on the open request: its full review. */
	onReview: (row: InboxRow) => void;
	/** ↑ / ↓ inside the list. */
	onStep: (delta: 1 | -1) => void;
	/** The tab's own empty state, shown in place of the rows. */
	empty: ReactNode;
	/** The list's `ListFooter` (Load more, and its failure), rendered under the rows. */
	footer: ReactNode;
}

/** The rail: tabs, rows, the footer. */
export function ApprovalRail({ tab, decides, onTab, list, selectedId, viewerId, onOpen, onReview, onStep, empty, footer }: ApprovalRailProps) {
	const t = useTranslations("approvals.rail");
	const tabs: { value: InboxTab; label: string }[] = decides
		? [
				{ value: "mine", label: t("mine") },
				{ value: "others", label: t("others") },
				{ value: "decided", label: t("decided") },
			]
		: [
				{ value: "others", label: t("waiting") },
				{ value: "decided", label: t("decided") },
			];
	const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			onStep(1);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			onStep(-1);
		} else if (event.key === "Enter" && event.target === event.currentTarget) {
			const open = list.rows.find((r) => r.id === selectedId);
			if (open) {
				event.preventDefault();
				onReview(open);
			}
		}
	};
	return (
		<div className="overflow-hidden rounded-md border bg-surface" data-slot="approval-rail">
			<Tabs value={tab} onValueChange={(next) => onTab(tabs.find((x) => x.value === next)?.value ?? "decided")}>
				<div className="border-b p-2">
					{/* The mockup's `.seg2`: a sunken, bordered segmented control whose pressed segment is the
					    surface with a hairline shadow, no corner marks (`data-marks="none"`, tokens.css). */}
					<TabsList
						className="w-full gap-0.5 rounded-md border bg-surface-sunken p-0.5"
						data-marks="none"
						aria-label={t("tabsLabel")}
					>
						{tabs.map((x) => (
							<TabsTrigger
								key={x.value}
								value={x.value}
								className="h-7 rounded-sm px-1.5 text-ui-sm data-[active]:bg-surface data-[active]:shadow-xs"
							>
								{x.label}
							</TabsTrigger>
						))}
					</TabsList>
				</div>
			</Tabs>
			{list.isPending ? (
				<ul aria-busy className="divide-y divide-border" data-state="loading">
					{Array.from({ length: 5 }, (_, i) => (
						<li key={i} className="space-y-2 p-4">
							<Skeleton className="h-4 w-3/4" />
							<Skeleton className="h-3 w-1/2" />
						</li>
					))}
				</ul>
			) : list.rows.length === 0 ? (
				empty
			) : (
				<>
					<ul
						role="listbox"
						aria-label={t("listLabel")}
						tabIndex={0}
						onKeyDown={onKeyDown}
						className="divide-y divide-border outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						{list.rows.map((row) => (
							<RailRow
								key={`${row.kind}:${row.id}`}
								row={row}
								selected={row.id === selectedId}
								viewerId={viewerId}
								onOpen={onOpen}
								onReview={onReview}
							/>
						))}
					</ul>
					<div className="border-t p-2">
						{footer}
					</div>
				</>
			)}
		</div>
	);
}

/** One row of the rail. */
function RailRow({
	row,
	selected,
	viewerId,
	onOpen,
	onReview,
}: {
	row: InboxRow;
	selected: boolean;
	viewerId: string | null;
	onOpen: (row: InboxRow) => void;
	onReview: (row: InboxRow) => void;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("approvals.rail");
	const words = useApprovalWords();
	const title = row.kind === "access" ? row.feature_label : approvalTitle(row, words);
	const who = personInSentence({ userId: row.requester_user_id, name: row.requester_name }, viewerId, { you: t("you"), fallback: t("someone") });
	const reason = reasonLine(row);
	const outcome = shortOutcome(row);
	return (
		<li
			role="option"
			aria-selected={selected}
			aria-current={selected ? "true" : undefined}
			data-list-item
			data-row-id={row.id}
			className={cn(
				// The approved mockup's `.qi` row: 11/12/11/14 padding, the second and third lines indented
				// under the title past the requester's mark.
				"cursor-pointer border-l-2 border-l-transparent py-[11px] pr-3 pl-3 hover:bg-surface-sunken",
				selected && "border-l-foreground bg-surface-sunken",
			)}
			onClick={() => onOpen(row)}
			onKeyDown={(event) => {
				// Space opens a row; Enter opens it, and on the open one, its full review (§7).
				if (event.key === " " || (event.key === "Enter" && !selected)) {
					event.preventDefault();
					event.stopPropagation();
					onOpen(row);
				} else if (event.key === "Enter") {
					event.preventDefault();
					event.stopPropagation();
					onReview(row);
				}
			}}
		>
			<p className={cn("flex min-w-0 items-center gap-2 text-ui-md text-text-primary", outcome ? "font-normal" : "font-medium")}>
				<RequesterMark approval={row} size={16} />
				<span className="truncate">{title}</span>
			</p>
			{outcome ? (
				// A decided row is two lines (fidelity audit APR-8): the title, then the short outcome with
				// when it was decided on the right. Who decided is in the pane's four steps.
				<p className="mt-1 flex min-w-0 items-center gap-1.5 pl-6 text-ui-sm text-text-secondary" data-outcome={`${outcome.decision}:${outcome.after}`}>
					<span className="flex min-w-0 items-center gap-1.5 truncate">
						{t(`short.${outcome.decision}`)}
						<ArrowRight aria-label={t("then")} className="size-3 shrink-0 text-text-tertiary" />
						{outcome.failed ? <span aria-hidden className="size-1.5 shrink-0 rounded-full border border-text-primary" /> : null}
						<span className={outcome.failed ? "text-text-primary" : undefined}>{t(`after.${outcome.after}`)}</span>
					</span>
					<span className="ml-auto shrink-0 text-text-tertiary">{rel(row.decided_at ?? row.created_at)}</span>
				</p>
			) : (
				<>
					{reason ? (
						<p className="mt-[5px] flex min-w-0 items-center gap-[7px] pl-6 text-ui-sm text-text-primary" data-reason={reason.kind}>
							<span aria-hidden className="size-[5px] shrink-0 rounded-[1px] bg-foreground" />
							<span className="truncate">
								<Reason reason={reason} />
							</span>
						</p>
					) : null}
					<p className="mt-1 flex items-center justify-between gap-2 pl-6 text-ui-sm text-text-secondary">
						<span className="truncate">{`${who} · ${rel(row.created_at)}`}</span>
						<TimeLeft expiresAt={row.expires_at} />
					</p>
				</>
			)}
		</li>
	);
}

/** "9 min left", or a caution marker under five minutes. Not live: the pane's countdown speaks. */
function TimeLeft({ expiresAt }: { expiresAt: string }) {
	const t = useTranslations("approvals.rail");
	const formatLocale = useFormatLocale();
	const now = useSecondsClock();
	if (now === null) return null;
	const left = remainingAt(expiresAt, now);
	if (left.expired) return <span className="shrink-0">{t("expired")}</span>;
	return (
		<span className={cn("inline-flex shrink-0 items-center gap-1", left.soon && "text-text-primary")} data-soon={left.soon || undefined}>
			{left.soon ? <Clock aria-hidden className="size-3" /> : null}
			{t("left", { time: formatMinutes(Math.max(1, Math.ceil(left.ms / 60_000)), formatLocale) })}
		</span>
	);
}

/** The reason line's words. */
function Reason({ reason }: { reason: ReasonLine }) {
	const t = useTranslations("approvals.reason");
	switch (reason.kind) {
		case "facts":
			return (
				<>
					{reason.facts
						.map((f) => {
							switch (f.key) {
								case "production":
									return t("production");
								case "resources":
									return t("resources", { count: f.count });
								case "replaces":
									return t("replaces", { count: f.count });
								case "removes":
									return t("removes", { count: f.count });
								case "warnings":
									return t("warnings", { count: f.count });
							}
						})
						.join(" · ")}
				</>
			);
		case "destroy":
			return <>{reason.count === null ? t("destroyAll") : t("destroyCount", { count: reason.count })}</>;
		case "release":
			return <>{t("release")}</>;
		case "delete_project":
			return <>{t("deleteProject")}</>;
		case "access":
			return <>{reason.summary}</>;
		case "blocked":
			return <>{t("blocked")}</>;
		case "deciders":
			return (
				<>
					{reason.names.length
						? t("decidersNames", { access: t(`access.${reason.access}`), names: reason.names.join(", "), more: reason.more })
						: t("decidersAccess", { access: t(`access.${reason.access}`), project: reason.project ?? "" })}
				</>
			);
	}
}
