// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No "use client": the Activity routes' `loading.tsx` render this, and they are server components.

import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";
import { Skeleton } from "@repo/ui/skeleton";

/**
 * One day label and its rows (an avatar, a line, a clock time) — the feed's body while it has
 * no rows to show. `ActivityLog` draws this under its filter bar on a first load, and
 * {@link ActivityFeedSkeleton} draws it under the toolbar and bar it stands in for.
 */
export function ActivityRowsSkeleton({ rows = 8 }: { rows?: number }) {
	return (
		<div aria-hidden className="flex flex-col">
			<Skeleton className="mb-1.5 h-3.5 w-28" />
			<div className="border-t border-border">
				{Array.from({ length: rows }, (_, i) => (
					<div key={i} className="flex items-center gap-2 border-b border-border py-2">
						<Skeleton className="size-6 shrink-0 rounded-full" />
						<Skeleton className={i % 2 === 0 ? "h-4 w-1/3" : "h-4 w-5/12"} />
						<Skeleton className="ml-auto h-3 w-10 shrink-0" />
					</div>
				))}
			</div>
		</div>
	);
}

/**
 * The loading form of the Activity feed (#6129, RUBRIC B2), in the order and the boxes
 * `ActivityLog` renders: the one toolbar row (`ListToolbarSkeleton`) — the search box, one control per
 * facet (`facets`: Member, Project, Event type on the org feed; Member and Event type on a project's),
 * the one range control and, on the org feed, Export (`exportSlot`) on the right — then the rows.
 */
export function ActivityFeedSkeleton({
	facets,
	exportSlot = true,
	rows = 8,
}: {
	facets: number;
	exportSlot?: boolean;
	rows?: number;
}) {
	return (
		<SkeletonRoot>
			{/* The range control is a facet-sized trigger, so it counts as one more facet (the calendar
			    button beside it is gone, 2026-12-31 design Δ1). */}
			<ListToolbarSkeleton fluid facets={facets + 1} actions={exportSlot ? 1 : 0} />
			<ActivityRowsSkeleton rows={rows} />
		</SkeletonRoot>
	);
}
