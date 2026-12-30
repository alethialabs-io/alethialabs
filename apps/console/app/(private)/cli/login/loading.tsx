// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/* Reached from BOTH graphs: Next renders the default export as this segment's server-side
   loading boundary, and `page.tsx` — a client component — imports `CliLoginBodySkeleton` for
   its Suspense fallback. A module reached from both without a declared boundary is what threw
   "Element type is invalid … got: undefined" twice during this rollout (see the same note at
   the top of components/auth/auth-shell.tsx), so the boundary is declared rather than
   inferred. Everything here is static markup, so the cost is a few divs in the client bundle. */
"use client";

import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/** The card's shape with no root of its own, so the route skeleton and the fallback each own one. */
function CliLoginBodyShape() {
	return (
		<>
			{/* the heading */}
			<Skeleton className="h-5 w-48" />
			{/* who is asking */}
			<div className="flex items-start gap-3">
				<Skeleton className="size-9 shrink-0 rounded-md" />
				<div className="flex flex-1 flex-col gap-1.5 pt-0.5">
					<Skeleton className="h-3.5 w-44" />
					<Skeleton className="h-3 w-56" />
				</div>
			</div>
			{/* the device-code plate */}
			<Skeleton className="h-[58px] w-full rounded-none" />
			{/* deny · approve */}
			<div className="grid grid-cols-2 gap-2">
				<Skeleton className="h-9 w-full rounded-sm" />
				<Skeleton className="h-9 w-full rounded-sm" />
			</div>
			{/* the consequence line */}
			<Skeleton className="h-3 w-64" />
		</>
	);
}

/**
 * The card's body while the approval UI resolves. `page.tsx` renders this as its Suspense
 * fallback, and it is the same picture the route skeleton draws, so the card does not change shape
 * twice on the way to a single screen. Exported rather than duplicated, so the two cannot drift.
 */
export function CliLoginBodySkeleton() {
	return (
		<SkeletonRoot className="flex flex-col gap-5">
			<CliLoginBodyShape />
		</SkeletonRoot>
	);
}

/**
 * The route skeleton for `/cli/login`. It renders INSIDE `layout.tsx`'s `AuthShell`/`AuthCard`, so
 * it draws only the card's contents and inherits the shell's width.
 */
export default function CliLoginLoading() {
	return <CliLoginBodySkeleton />;
}
