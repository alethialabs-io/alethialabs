// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// The proposal domain's read procedure (GIT-A3, #6874): what the Architecture board reads to draw a
// proposal over the canvas. A GET on the read router, like every other board read, so the board can
// re-read it after its own decision and on a refetch without queueing a POST.
//
// The body is the proposal server's `readProjectProposal` (lib/proposals/server.ts), unchanged: it reads
// the row under the actor's row security and answers null for a proposal the reader may not see, the
// same as for none. The decisions are server actions (app/server/actions/proposals.ts).

import { z } from "zod";
import { readProjectProposal } from "@/lib/proposals/server";
import { query } from "@/lib/rpc/base";

/**
 * The proposal domain's read procedures. `forProject` answers the project it was asked about beside
 * the proposal open on it (null when there is none), so an empty answer still names whose it is.
 */
export const proposalsRouter = {
	/** The proposal attached to a project and still open on it: scanning, failed, or its changeset. */
	forProject: query
		.input(z.object({ projectId: z.string().uuid() }))
		.handler(async ({ input }) => ({
			projectId: input.projectId,
			proposal: await readProjectProposal(input.projectId),
		})),
};
