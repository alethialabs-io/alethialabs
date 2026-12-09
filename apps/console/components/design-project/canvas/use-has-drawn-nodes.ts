"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useStore } from "@xyflow/react";

/**
 * Whether the board DRAWS at least one node — what "Fit view" has to fit. Why it is off when not is
 * `useToolReasons().nothingToFit` (`toolbar/reasons.ts`).
 *
 * Reads React Flow's own node lookup, not the canvas store: `CanvasFlow` never draws the project,
 * cluster and network nodes (and hides layers and BYO-IaC-governed kinds), so a store holding only
 * those draws nothing, and `fitView()` on it is a click that visibly does nothing (#4996). Must be
 * called inside a ReactFlowProvider.
 */
export function useHasDrawnNodes(): boolean {
	return useStore((s) => s.nodeLookup.size > 0);
}
