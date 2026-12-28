// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job pane's loading forms, their own module so the route skeletons (jobs-skeleton.tsx) draw them
// without pulling the pane's actions and queries into a loading boundary.

import { Skeleton } from "@repo/ui/skeleton";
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

/**
 * The Approval tab's layout while its review loads: the sentence, the four steps — side by side from
 * `sm`, two by two below it, exactly as `ApprovalReview` lays out its `<ol>` — and the digest.
 */
export function ApprovalTabSkeleton() {
	return (
		<div className="space-y-4" aria-hidden data-slot="approval-tab-skeleton">
			<Skeleton className="h-4 w-4/5" />
			<div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-part="steps">
				{[0, 1, 2, 3].map((i) => (
					<Skeleton key={i} className="h-16" />
				))}
			</div>
			<Skeleton className="h-14 w-full" />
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
 * full row over text lines, the shape of the Log, Changes and Details tabs' prose.
 */
export function PaneSkeleton({ tabs = ALL_TABS, tab = null }: { tabs?: readonly WorkspaceTab[]; tab?: WorkspaceTab | null } = {}) {
	return (
		<div aria-busy data-slot="job-pane-skeleton" data-tab={tab ?? undefined} className="flex h-full min-h-0 flex-col">
			<div aria-hidden className="shrink-0 space-y-2.5 border-b border-border/40 px-5 pt-4 pb-3">
				<div className="flex items-center gap-3">
					<Skeleton className="size-4 shrink-0" />
					<Skeleton className="h-4 w-56" />
					<Skeleton className="ml-auto h-8 w-24" />
				</div>
				<Skeleton className="h-3 w-72" />
				<div className="flex gap-4 pt-2" data-part="tabs">
					{tabs.map((key) => (
						<Skeleton key={key} className={`h-3.5 ${TAB_WIDTH[key]}`} />
					))}
				</div>
			</div>
			{tab === "approval" ? (
				<div aria-hidden className="flex-1 overflow-hidden px-5 py-4">
					<ApprovalTabSkeleton />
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
