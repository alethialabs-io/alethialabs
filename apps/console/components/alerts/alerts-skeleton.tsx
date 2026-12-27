// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's loading shape (#6125, RUBRIC B2): the page it stands in for, in the same order
// and at the same sizes — "Open now" (a SectionHeading row, then the list's rows as open-now.tsx
// renders them while pending) over "How you get told" (a SectionHeading row with the two add
// buttons, then the routing map's body as routing-map.tsx renders it while pending).
//
// No "use client": the route renders it as its `<Suspense>` fallback from the server, and the page
// renders it from the client while its settings read is pending.

import { useTranslations } from "next-intl";
import { Skeleton } from "@repo/ui/skeleton";

/** One section's heading row: the title and one aside line, and `actions` button shapes on the right. */
function SectionHeadingSkeleton({ actions }: { actions: number }) {
	return (
		<div className="flex items-start justify-between gap-4">
			<div className="space-y-2">
				<Skeleton className="h-7 w-36" />
				<Skeleton className="h-4 w-80 max-w-full" />
			</div>
			{actions > 0 && (
				<div className="flex gap-2">
					{Array.from({ length: actions }, (_, i) => (
						<Skeleton key={i} className="h-8 w-28 rounded-md" />
					))}
				</div>
			)}
		</div>
	);
}

/**
 * The whole page while its reads are prefetched on the server — the route's `<Suspense>` fallback.
 * Rendered only once the route has decided the org is entitled and the viewer may see alerts, so it
 * never promises the page to someone who will get the upsell or the no-access notice (F021). Never
 * a section's empty copy: a read that has not answered has not said there is nothing.
 */
export function AlertsSkeleton() {
	const t = useTranslations("alerts.page");
	return (
		<div className="space-y-12" role="status" aria-busy="true">
			<span className="sr-only">{t("loading")}</span>
			<div aria-hidden data-slot="alerts-panel-skeleton" className="space-y-12">
				<section className="space-y-3">
					<SectionHeadingSkeleton actions={0} />
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
				</section>
				<section className="space-y-3">
					<SectionHeadingSkeleton actions={2} />
					<Skeleton className="h-64 w-full" />
				</section>
			</div>
		</div>
	);
}
