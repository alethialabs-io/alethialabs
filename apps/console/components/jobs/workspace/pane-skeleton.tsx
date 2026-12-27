// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job pane's loading form, its own module so the route skeletons (jobs-skeleton.tsx) draw it
// without pulling the pane's actions and queries into a loading boundary.

import { Skeleton } from "@repo/ui/skeleton";

/** The pane while its job is read: the header's two lines, the tab row, and a block of text lines. */
export function PaneSkeleton() {
	return (
		<div aria-busy data-slot="job-pane-skeleton" className="flex h-full min-h-0 flex-col">
			<div aria-hidden className="shrink-0 space-y-2.5 border-b border-border/40 px-5 pt-4 pb-3">
				<div className="flex items-center gap-3">
					<Skeleton className="size-4 shrink-0" />
					<Skeleton className="h-4 w-56" />
					<Skeleton className="ml-auto h-8 w-24" />
				</div>
				<Skeleton className="h-3 w-72" />
				<div className="flex gap-4 pt-2">
					{["w-16", "w-10", "w-16", "w-14"].map((w) => (
						<Skeleton key={w} className={`h-3.5 ${w}`} />
					))}
				</div>
			</div>
			<div aria-hidden className="flex-1 space-y-2 overflow-hidden px-5 py-4">
				{["w-3/4", "w-2/3", "w-5/6", "w-1/2", "w-4/6", "w-3/5"].map((w, i) => (
					<Skeleton key={i} className={`h-3 ${w}`} />
				))}
			</div>
		</div>
	);
}
