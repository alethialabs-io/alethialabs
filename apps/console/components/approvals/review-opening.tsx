"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How the request on `/approvals/{id}` opens, handed from the route's layout to its loading skeleton —
// the pattern of the job page (components/jobs/workspace/pane-opening.tsx). A `loading.tsx` takes no
// params and reads no data; the segment's layout renders OUTSIDE the loading boundary, takes the
// params, is part of the prefetch Next makes of a dynamic route, and reads the request through the
// same `approvals.get` key and per-request query client as the page, so the page's read is a cache hit.
//
// Plain props through a context, never a query: nothing here asks the client cache for anything above
// the page's HydrationBoundary (#10373).

import { createContext, type ReactNode, useContext } from "react";
import type { ReviewOpening } from "./review-opening-model";

const ReviewOpeningContext = createContext<ReviewOpening | null>(null);

/** Provides the request's opening to the skeleton below; null when the layout could not read it. */
export function ReviewOpeningProvider({ opening, children }: { opening: ReviewOpening | null; children: ReactNode }) {
	return <ReviewOpeningContext.Provider value={opening}>{children}</ReviewOpeningContext.Provider>;
}

/** The request's opening, or null outside a provider or when the layout could not read it. */
export function useReviewOpening(): ReviewOpening | null {
	return useContext(ReviewOpeningContext);
}
