"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from "@repo/ui/utils";
import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";
import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import { APPROVAL_PANE_MEASURE, APPROVAL_REVIEW_MEASURE, APPROVALS_SPLIT, WORKSPACE_LIST } from "./layout";

/**
 * The loading form of the approvals inbox, in the boxes it renders: the one-row `ListToolbar` (a search
 * and the three facets: Operation, Environment, Requested through; no count), then the rail (its tabs
 * and rows) beside the open request in the pane's own shape. Synchronous: it reads nothing.
 */
export function ApprovalsSkeleton() {
	return (
		<SkeletonRoot className="space-y-4" data-skeleton="approvals" inert>
			<ListToolbarSkeleton facets={3} />
			<div className={APPROVALS_SPLIT}>
				<div className={cn(WORKSPACE_LIST, "space-y-px overflow-hidden rounded-md border")}>
					<div className="border-b p-2">
						<Skeleton className="h-8 w-full" />
					</div>
					{Array.from({ length: 6 }, (_, i) => (
						<div key={i} className="space-y-2 p-4">
							<Skeleton className="h-4 w-3/4" />
							<Skeleton className="h-3 w-1/2" />
						</div>
					))}
				</div>
				{/* The open request as approval-pane.tsx draws a waiting one: a header, the changes beside
				    the digest and note (two columns from xl, as the pane's own grid), and the decision. */}
				<div className={cn(APPROVAL_PANE_MEASURE, "hidden overflow-hidden rounded-md border md:block")}>
					{/* The byline ("requested … by … through …") wraps to two lines at the pane's width. */}
					<div className="space-y-2 border-b p-5">
						<Skeleton className="h-7 w-2/3" />
						<Skeleton className="h-4 w-full" />
						<Skeleton className="h-4 w-1/2" />
					</div>
					{/* The changes open on a framed summary, then lines of text; the digest beside them is a
					    framed box. Each frame is one block, the lines are thin bars filling the column. */}
					<div className="grid gap-6 p-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,16rem)]">
						<div className="min-h-96 space-y-3">
							<Skeleton className="h-28 w-full" />
							{Array.from({ length: 7 }, (_, i) => (
								<Skeleton key={i} className={cn("h-4", i % 3 === 2 ? "w-2/3" : "w-full")} />
							))}
						</div>
						<div className="space-y-4">
							<Skeleton className="h-28 w-full" />
							<Skeleton className="h-4 w-3/4" />
							<Skeleton className="h-4 w-1/2" />
						</div>
					</div>
					<div className="border-t p-5">
						<Skeleton className="h-10 w-full" />
					</div>
				</div>
			</div>
		</SkeletonRoot>
	);
}

/**
 * The loading form of a request's full review: the byline row, then the tabs and the changes beside the
 * readiness box. Synchronous: it reads nothing.
 */
export function ApprovalReviewSkeleton() {
	return (
		<SkeletonRoot className={cn("space-y-4", APPROVAL_REVIEW_MEASURE)} data-skeleton="approval-review" inert>
			<Skeleton className="h-5 w-2/3" />
			<div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
				<div className="space-y-4">
					<Skeleton className="h-9 w-56" />
					<Skeleton className="h-8 w-72" />
					<Skeleton className="h-64 w-full" />
				</div>
				<div className="space-y-4 rounded-md border p-4">
					<Skeleton className="h-4 w-full" />
					<Skeleton className="h-4 w-5/6" />
					<Skeleton className="h-20 w-full" />
					<Skeleton className="h-10 w-full" />
				</div>
			</div>
		</SkeletonRoot>
	);
}
