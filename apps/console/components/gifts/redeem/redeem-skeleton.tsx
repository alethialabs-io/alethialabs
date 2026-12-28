// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The loading forms of the gift, guest-pass and typed-code pages (`/gift/[code]`, `/pass/[code]`,
// `/redeem`), drawn inside the same `AuthShell` the answered page renders in. Each is the shape of
// the screen the visitor most often lands on — a link's landing (`RedeemScreen` → `Landing`) and the
// typed-code form (`TypedCodeForm`) — line for line, so the answered page does not move when it
// arrives. No "use client": these render from `loading.tsx`, which is synchronous.

import { PLAN_CATALOG } from "@repo/plan-catalog";
import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/** How many "includes" lines the landing lists — the same catalog the landing reads. */
const PRO_HIGHLIGHT_COUNT = PLAN_CATALOG.find((p) => p.id === "pro")?.highlights.length ?? 0;

/** `ConsentHeading`: the eyebrow, the display title, and the lede. */
function HeadingSkeleton() {
	return (
		<div className="space-y-3">
			<Skeleton className="h-3 w-24" />
			<Skeleton className="h-9 w-72 max-w-full" />
			<div className="space-y-1.5">
				<Skeleton className="h-4 w-full" />
				<Skeleton className="h-4 w-3/5" />
			</div>
		</div>
	);
}

/**
 * A gift or guest-pass link while the server reads it (`loadRedeemView`): the landing — heading, the
 * three-row summary (plan, length, redeem by), the plan's highlights, the two full-width buttons and
 * the fine print.
 */
export function RedeemLinkSkeleton() {
	return (
		<SkeletonRoot className="space-y-6">
			<HeadingSkeleton />
			<div className="overflow-hidden rounded-lg border border-border">
				{[0, 1, 2].map((i) => (
					<div key={i} className="flex items-baseline justify-between gap-4 border-b border-border px-3 py-2.5 last:border-b-0">
						<Skeleton className="h-3.5 w-20" />
						<Skeleton className="h-4 w-28" />
					</div>
				))}
			</div>
			{PRO_HIGHLIGHT_COUNT > 0 ? (
				<div className="space-y-1.5">
					{Array.from({ length: PRO_HIGHLIGHT_COUNT }, (_, i) => (
						<div key={i} className="flex items-center gap-2">
							<Skeleton className="size-3.5 shrink-0" />
							<Skeleton className="h-4 w-56 max-w-full" />
						</div>
					))}
				</div>
			) : null}
			<div className="flex flex-col gap-2">
				<Skeleton className="h-12 w-full rounded-none" />
				<Skeleton className="h-12 w-full rounded-none" />
			</div>
			<Skeleton className="h-3.5 w-4/5" />
		</SkeletonRoot>
	);
}

/** `/redeem` while the page resolves: the typed-code form — heading, the labelled code field, the button. */
export function RedeemTypedCodeSkeleton() {
	return (
		<SkeletonRoot className="space-y-6">
			<HeadingSkeleton />
			<div className="space-y-2">
				<Skeleton className="h-3.5 w-16" />
				<Skeleton className="h-9 w-full rounded-sm" />
			</div>
			<Skeleton className="h-12 w-full rounded-none" />
		</SkeletonRoot>
	);
}
