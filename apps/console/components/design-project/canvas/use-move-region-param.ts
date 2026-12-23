"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Move to <region>" on a job that failed for capacity (job-failure-summary.tsx) lands here with
// `?move_region=<code>`: the board puts that region in the draft and opens the review on it. Nothing
// is saved, planned or deployed by the link; the person runs the plan, and reads what the move
// recreates, before anything moves (lib/projects/region-move.ts).

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { REGION_LABELS } from "@/lib/cloud-providers";
import { useBoard, useIdentities } from "@/lib/canvas/store/canvas-store-provider";
import { effectiveProvider } from "@/lib/canvas/store/derive";
import { PROJECT_NODE_ID } from "@/lib/canvas/store/types";
import { MOVE_REGION_PARAM } from "@/lib/projects/region-move";

/**
 * Applies `?move_region=` once: a region the project's cloud knows becomes the draft's region and the
 * review opens; any other value is ignored. The parameter is then dropped, so a reload does not apply
 * it again over later edits.
 */
export function useMoveRegionParam(): void {
	const board = useBoard();
	const identities = useIdentities();
	const router = useRouter();
	const searchParams = useSearchParams();
	const requested = searchParams.get(MOVE_REGION_PARAM);

	useEffect(() => {
		if (!requested) return;
		const document = board.document.getState();
		const provider = effectiveProvider(document.designNodes, PROJECT_NODE_ID, identities);
		if (provider && requested in (REGION_LABELS[provider] ?? {})) {
			document.updateNodeConfig(PROJECT_NODE_ID, { region: requested });
			board.view.getState().openReview();
		}
		const rest = new URLSearchParams(searchParams.toString());
		rest.delete(MOVE_REGION_PARAM);
		const query = rest.toString();
		const path = window.location.pathname;
		router.replace(query ? `${path}?${query}` : path);
	}, [requested, board, identities, router, searchParams]);
}
