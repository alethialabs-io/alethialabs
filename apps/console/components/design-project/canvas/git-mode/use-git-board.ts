"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The board's one read of where its project's design lives (GIT-G7b, #6937): `canvas.gitBoard`.
// The banner and the bar both read it here, so they cannot disagree. It is live through the change
// stream (`lib/query/topics.ts`: the render and sync jobs end on `jobs`, the sync's component writes
// on `environments`), never polled.

import { useQuery } from "@tanstack/react-query";
import { orpc } from "@/lib/rpc/client";
import type { GitBoardState } from "@/lib/rpc/procedures/canvas";

/** The query key every git-board read and write invalidates. */
export function gitBoardKey() {
	return orpc.canvas.gitBoard.key();
}

/**
 * The board's git state for `projectId`, or null while it is unknown (no project, still loading, or
 * the read failed). A null answer leaves the board as a UI-managed board draws itself.
 */
export function useGitBoard(projectId: string | null): GitBoardState | null {
	const query = useQuery({
		...orpc.canvas.gitBoard.queryOptions({ input: { projectId: projectId ?? "" } }),
		enabled: projectId !== null,
	});
	return query.data ?? null;
}

/** True when the git state says the project is managed in git. */
export function isGitManaged(state: GitBoardState | null): boolean {
	return state?.management.mode === "git";
}
