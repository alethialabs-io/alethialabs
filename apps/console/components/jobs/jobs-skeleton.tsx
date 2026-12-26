"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Both jobs routes' `loading.tsx` (server components) render it with one boolean prop, which is all
// that crosses the boundary.

import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";
import { Skeleton } from "@repo/ui/skeleton";

/**
 * The loading form of the jobs list (`JobsClient`), in the order and the boxes it renders:
 *
 * - the one-row `ListToolbar` — the search, one placeholder per facet (Type, Status, Project on the
 *   org route only, Environment, Started by) and the two range controls `JobsRangeControls` renders
 *   (the quick range, then the date range). No count (the list standard carries no list sizes) and
 *   no description line (polish-wave spec §3, #7738);
 * - the list — two-line row placeholders (icon, type and target; status and time) in the list's own
 *   bordered frame (Jobs final design §1). It grows with the page, as the list does; the rows
 *   landing extend it downward and move nothing above or beside it.
 *
 * `showProject` is false on a project's own jobs route, which drops the Project facet and column
 * exactly as `JobsClient` does when given a `projectId`.
 */
/** How many row placeholders the skeleton draws: a screenful. */
const LIST_SKELETON_ROWS = 11;

export function JobsListSkeleton({ showProject = true }: { showProject?: boolean }) {
	return (
		<div className="space-y-6" aria-busy inert data-slot="jobs-list-skeleton">
			<ListToolbarSkeleton facets={showProject ? 5 : 4} dateRange={2} />
			<div className="overflow-hidden rounded-md border border-border" data-slot="jobs-list-rows-skeleton">
				{Array.from({ length: LIST_SKELETON_ROWS }, (_, i) => (
					<div key={i} data-part="row" className="flex gap-3 border-b border-border/40 px-3.5 py-2.5 last:border-b-0">
						<Skeleton className="mt-0.5 size-4 shrink-0" />
						<div className="flex flex-1 flex-col gap-1.5">
							<Skeleton className="h-3.5" style={{ width: `${55 + ((i * 13) % 30)}%` }} />
							<Skeleton className="h-3" style={{ width: `${30 + ((i * 17) % 30)}%` }} />
						</div>
					</div>
				))}
			</div>
		</div>
	);
}
