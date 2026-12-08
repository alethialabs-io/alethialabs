// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No "use client": the Activity route's `loading.tsx` renders this, and it is a server component.

import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/**
 * The Streaming section while its reads load (#8655): the heading's place and two row placeholders
 * — not three, because the count is unknown and three is only the cap. The reads are prefetched with
 * the feed, so this shows on the route's loading render and on a client refetch, never a spinner.
 */
export function AuditStreamSkeleton({ heading = true }: { heading?: boolean }) {
	return (
		<SkeletonRoot className="space-y-3">
			{heading ? (
				<div className="flex items-center justify-between">
					<Skeleton className="h-5 w-24" />
					<Skeleton className="h-8 w-32" />
				</div>
			) : null}
			<div className="rounded-lg border border-border">
				{[0, 1].map((i) => (
					<div key={i} className="space-y-2 border-t border-border px-4 py-3.5 first:border-t-0">
						<div className="flex items-center gap-2">
							<Skeleton className="h-4 w-32" />
							<Skeleton className="h-4 w-16" />
							<Skeleton className="ml-auto h-5 w-9" />
						</div>
						<Skeleton className="h-3 w-2/3" />
						<Skeleton className="h-3 w-1/2" />
					</div>
				))}
			</div>
		</SkeletonRoot>
	);
}
