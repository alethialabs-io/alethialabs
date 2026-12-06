// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { PageToolbarSkeleton } from "@repo/ui/page-toolbar";
import { Skeleton } from "@repo/ui/skeleton";

/** The License page's pending render (artboard E1): the toolbar and the status card's known rows. */
export function LicenseSkeleton() {
	return (
		<div className="space-y-8" aria-busy="true" aria-label="Loading the license" data-skeleton="license">
			<PageToolbarSkeleton actions={1} />
			<div className="space-y-3">
				<Skeleton className="h-4 w-24" />
				<div className="divide-y divide-border rounded-sm border border-border bg-surface px-4">
					{[0, 1, 2, 3, 4].map((row) => (
						<div key={row} className="grid gap-1 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
							<Skeleton className="h-3.5 w-20" />
							<Skeleton className="h-3.5 w-48" />
						</div>
					))}
				</div>
			</div>
		</div>
	);
}
