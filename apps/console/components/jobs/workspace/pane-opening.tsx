"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How the job on `/~/jobs/<id>` opens, handed from the route's layout to its loading skeleton.
//
// WHY A LAYOUT AND A CONTEXT. A `loading.tsx` takes no params and reads no data, so on its own the
// job page's skeleton could only ever draw one body — text lines — and a request that waits opens on
// four steps side by side (RUBRIC B2: one column under four). The segment's layout renders OUTSIDE
// the loading boundary, takes the route's params, and is part of the prefetch Next makes of a dynamic
// route, so it reads the job (the same `jobs.detail` the page prefetches, through the same per-request
// query client, so the page's read is a cache hit) and puts the answer here, where the skeleton under
// it can read it.

import { createContext, type ReactNode, useContext } from "react";
import type { PaneOpening } from "./pane-model";

const PaneOpeningContext = createContext<PaneOpening | null>(null);

/** Provides the job's opening to the skeleton below; `opening` is null when the job could not be read. */
export function PaneOpeningProvider({ opening, children }: { opening: PaneOpening | null; children: ReactNode }) {
	return <PaneOpeningContext.Provider value={opening}>{children}</PaneOpeningContext.Provider>;
}

/** The job's opening, or null outside a provider or when the layout could not read the job. */
export function usePaneOpening(): PaneOpening | null {
	return useContext(PaneOpeningContext);
}
