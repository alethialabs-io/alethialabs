// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page while its read has not answered: shaped like the page (the toolbar with three
// facets, then the two panes — the list's group label and rows on the left, the chain's header, truth
// sentence, primary action and steps on the right), so nothing moves when the data lands. A server
// component: `loading.tsx` renders it too.

import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { EVIDENCE_SPLIT } from "./layout";

/** One placeholder list row: logo, name, sentence. */
function RowSkeleton() {
	return (
		<div className="flex items-start gap-3 border-b border-border px-4 py-3 last:border-b-0">
			<Skeleton className="mt-0.5 size-4 shrink-0 rounded-sm" />
			<div className="flex min-w-0 flex-1 flex-col gap-1.5">
				<Skeleton className="h-3.5 w-40 max-w-full" />
				<Skeleton className="h-3 w-56 max-w-full" />
			</div>
		</div>
	);
}

/** One placeholder chain step: node, title, line. */
function StepSkeleton() {
	return (
		<div className="flex gap-4 pb-7 last:pb-0">
			<Skeleton className="size-8 shrink-0 rounded-full" />
			<div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
				<Skeleton className="h-3.5 w-36" />
				<Skeleton className="h-3 w-72 max-w-full" />
			</div>
		</div>
	);
}

/**
 * The Evidence page while its read has not answered.
 *
 * @param rows placeholder environment rows (default 5).
 */
export function EvidenceSkeleton({ rows = 5 }: { rows?: number }) {
	return (
		<div data-slot="evidence-skeleton" aria-hidden className="pb-20">
			<ListToolbarSkeleton facets={3} />
			<div className={cn(EVIDENCE_SPLIT, "overflow-hidden rounded-lg border border-border bg-surface")}>
				<div className="border-b border-border lg:border-r lg:border-b-0">
					<div className="border-b border-border px-4 py-2.5">
						<Skeleton className="h-2.5 w-28" />
					</div>
					{Array.from({ length: rows }, (_, i) => (
						<RowSkeleton key={i} />
					))}
				</div>
				<div className="px-6 py-6 lg:px-8">
					<Skeleton className="h-5 w-56" />
					<Skeleton className="mt-2 h-3 w-40" />
					<Skeleton className="mt-6 h-6 w-3/4" />
					<Skeleton className="mt-2 h-3.5 w-2/3" />
					<Skeleton className="mt-5 h-8 w-36 rounded-md" />
					<div className="mt-8">
						{Array.from({ length: 4 }, (_, i) => (
							<StepSkeleton key={i} />
						))}
					</div>
				</div>
			</div>
		</div>
	);
}
