// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ONE LINE OF TEXT in a skeleton, as tall as the line it stands for (RUBRIC B2). A fixed bar height
// (`h-4`, `h-5`) guesses at a line box; three of them under a byline, a note and a decision drifted a
// skeleton tens of pixels off the page it became. A line box is `1lh` of the type it is set in, so a
// placeholder drawn as `h-[1lh]` under the SAME `text-ui-*` class (and leading) as the real copy is
// exactly that line's height, by construction — the pattern `classification-skeleton.tsx` set.
//
// No "use client": route `loading.tsx` files and client panels both draw it.

import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";

/**
 * A line box at the type `className` sets (`text-ui-md leading-relaxed`, …), with a pulsing bar
 * inside it as wide as `bar` (`w-2/3`, …; the whole line by default).
 */
export function SkeletonLine({ className, bar }: { className?: string; bar?: string }) {
	return (
		<div aria-hidden className={cn("flex h-[1lh] items-center", className)}>
			<Skeleton className={cn("h-[0.75em] w-full", bar)} />
		</div>
	);
}
