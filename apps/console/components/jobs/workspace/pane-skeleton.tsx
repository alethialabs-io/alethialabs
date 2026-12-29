// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job pane's loading forms, their own module so the route skeletons (jobs-skeleton.tsx) draw them
// without pulling the pane's actions and queries into a loading boundary.

import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonLine } from "@/components/skeleton/skeleton-line";
import type { WorkspaceTab } from "./use-workspace-params";

/** Every tab, the row a skeleton draws when it does not know the job. */
const ALL_TABS: readonly WorkspaceTab[] = ["changes", "log", "approval", "details"];

/** Each tab label's placeholder width, so the row reads as the same words in the same places. */
const TAB_WIDTH: Record<WorkspaceTab, string> = {
	changes: "w-16",
	log: "w-10",
	approval: "w-16",
	details: "w-14",
};

/** A `SectionHeading` with a description, as two line boxes: the title's rung over the description's. */
function HeadingSkeleton() {
	return (
		<div className="flex flex-col gap-1">
			<SkeletonLine className="text-ui-lg" bar="w-28" />
			<SkeletonLine className="text-ui-md" bar="w-56" />
		</div>
	);
}

/**
 * The Approval tab's layout while its review loads, box for box as `ApprovalReview` draws a request
 * that waits (approval-tab.tsx), each line a line box at the copy's own rung (`SkeletonLine`):
 *
 * - the one-sentence lede;
 * - the requester's note — the quoted sentence and its caption — when the request has one (`note`):
 *   drawing it for a request without one, or leaving it out for one with, moves every block under it
 *   by its height (RUBRIC B2 scored the four steps landing on the note at 0.037 against 0.02);
 * - the four steps as ONE strip divided by hairlines, side by side from `sm` and two by two below
 *   it, as the `<ol>` lays them out, each three lines tall like the real one;
 * - the digest's heading, its bordered box (the eight characters at their size over the full hash)
 *   and the sentence under it;
 * - who can decide: the heading and the bordered sentence-and-button box.
 */
export function ApprovalTabSkeleton({ note = false }: { note?: boolean } = {}) {
	return (
		<div className="space-y-5" aria-hidden data-slot="approval-tab-skeleton" data-note={note || undefined}>
			<SkeletonLine className="text-ui-md leading-relaxed" bar="w-4/5" />
			{note ? (
				<div className="space-y-1" data-part="note">
					<SkeletonLine className="text-ui-md" bar="w-3/4" />
					<SkeletonLine className="text-ui-xs" bar="w-64" />
				</div>
			) : null}
			<div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4" data-part="steps">
				{[0, 1, 2, 3].map((i) => (
					<div key={i} className="min-w-0 bg-surface px-3 pt-2.5 pb-3">
						<SkeletonLine className="font-mono text-ui-2xs" bar="w-14" />
						<SkeletonLine className="mt-1.5 text-ui-md leading-snug" bar="w-3/4" />
						<SkeletonLine className="mt-0.5 text-ui-sm" bar="w-1/2" />
					</div>
				))}
			</div>
			<div className="space-y-2" data-part="digest">
				<HeadingSkeleton />
				<div className="flex items-start gap-3 rounded-md border px-3 py-2">
					<div className="min-w-0 flex-1">
						<SkeletonLine className="text-ui-xl" bar="w-28" />
						<SkeletonLine className="mt-1 text-ui-xs" bar="w-3/4" />
					</div>
					<Skeleton className="size-4 shrink-0" />
				</div>
				<SkeletonLine className="text-ui-sm" bar="w-2/3" />
			</div>
			<div className="space-y-3" data-part="deciders">
				<HeadingSkeleton />
				<div className="flex items-center gap-3 rounded-md border px-3 py-2">
					<SkeletonLine className="min-w-0 flex-1 text-ui-sm leading-relaxed" bar="w-2/3" />
					<Skeleton className="h-8 w-28 shrink-0" />
				</div>
			</div>
		</div>
	);
}

/**
 * The pane while its job is read: the header's two lines, the tab row, and the first tab's frame.
 *
 * `tabs` and `tab` are the job's, when the caller knows them (the job page's route skeleton is told
 * by its layout, `PaneOpening`): the row then draws that job's tabs, and the body draws the tab it
 * opens on — the Approval tab's four steps for a request that waits, which a block of text lines
 * under them would turn into a one-column-to-four-column jump (RUBRIC B2). Without them it is the
 * full row over text lines, the shape of the Log, Changes and Details tabs' prose. `note` says whether
 * the Approval tab's request carries the requester's note, which only the layout's read can know.
 */
export function PaneSkeleton({
	tabs = ALL_TABS,
	tab = null,
	note = false,
}: {
	tabs?: readonly WorkspaceTab[];
	tab?: WorkspaceTab | null;
	/** The Approval tab opens on a request with a note (`PaneOpening.note`). */
	note?: boolean;
} = {}) {
	return (
		<div aria-busy data-slot="job-pane-skeleton" data-tab={tab ?? undefined} className="flex h-full min-h-0 flex-col">
			{/* The header as the pane draws it: the title line, the meta line, the tab row (job-pane.tsx). */}
			<div aria-hidden className="shrink-0 border-b border-border/40 px-[18px] pt-3.5">
				<div className="flex items-center gap-3">
					<Skeleton className="size-4 shrink-0" />
					<SkeletonLine className="min-w-0 flex-1 text-ui-lg" bar="w-56" />
					<Skeleton className="ml-auto h-8 w-24" />
				</div>
				<SkeletonLine className="mt-2.5 text-ui-sm" bar="w-72" />
				<div className="mt-2 flex h-9 items-center gap-5" data-part="tabs">
					{tabs.map((key) => (
						<Skeleton key={key} className={`h-3.5 ${TAB_WIDTH[key]}`} />
					))}
				</div>
			</div>
			{tab === "approval" ? (
				<div aria-hidden className="flex-1 overflow-hidden px-5 py-4">
					<ApprovalTabSkeleton note={note} />
				</div>
			) : (
				<div aria-hidden className="flex-1 space-y-2 overflow-hidden px-5 py-4">
					{["w-3/4", "w-2/3", "w-5/6", "w-1/2", "w-4/6", "w-3/5"].map((w, i) => (
						<Skeleton key={i} className={`h-3 ${w}`} />
					))}
				</div>
			)}
		</div>
	);
}
