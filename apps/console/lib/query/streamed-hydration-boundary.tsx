"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The browser half of `streamed-reads.ts` (#8281): a page that dehydrates with `dehydrateStreamed`
// renders its state through this boundary, which turns each failed streamed read back into the
// rejection TanStack's `hydrate` expects before hydrating.

import { HydrationBoundary, type DehydratedState } from "@tanstack/react-query";
import { useMemo, type ReactNode } from "react";
import { restoreStreamedState } from "@/lib/query/streamed-reads";

/** Props of {@link StreamedHydrationBoundary}. */
interface StreamedHydrationBoundaryProps {
	/** The state `dehydrateStreamed` produced on the server. */
	state: DehydratedState;
	children?: ReactNode;
}

/**
 * `HydrationBoundary` for a state made by `dehydrateStreamed`: a streamed read that failed on the
 * server settles in `error` in the browser, as it did when the server sent the rejection itself.
 */
export function StreamedHydrationBoundary({ state, children }: StreamedHydrationBoundaryProps) {
	const restored = useMemo(() => restoreStreamedState(state), [state]);
	return <HydrationBoundary state={restored}>{children}</HydrationBoundary>;
}
