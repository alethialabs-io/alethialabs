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
import { priceProposalSchema, proposalScanJobIdsSchema } from "@/lib/proposals/contract";
import {
	compareScanCosts,
	priceProposal,
	proposeFromScans,
	readProjectLanding,
	readProjectProposal,
	readProposal,
	readStagedProposalDecisions,
} from "@/lib/proposals/server";
import { query } from "@/lib/rpc/base";

/**
 * The proposal domain's read procedures. `forProject` answers the project it was asked about beside
 * the proposal open on it (null when there is none), so an empty answer still names whose it is, and
 * the decisions the CLI or an agent staged on it (`staged`, #8826), which the board draws as decided.
 */
export const proposalsRouter = {
	/**
	 * The proposal attached to a project and still open on it: scanning, failed, or its changeset.
	 * `landing` says whether the project still lands as the create that made it — for the person who
	 * made it, shortly after — which is what the board's landing notice asks before it says "Created …".
	 */
	forProject: query
		.input(z.object({ projectId: z.string().uuid() }))
		.handler(async ({ input }) => {
			const proposal = await readProjectProposal(input.projectId);
			const staged = proposal?.state === "ready" ? await readStagedProposalDecisions(input.projectId) : [];
			const landing = await readProjectLanding(input.projectId);
			return { projectId: input.projectId, proposal, staged, landing };
		}),
	/**
	 * The create screen's proposal (GIT-A2): the one proposal for the scans it holds, made on the
	 * first read and stored — null when a scan is not the reader's. Its first read once every scan
	 * has finished runs the inference, so the screen asks only then, and never again for that set.
	 */
	fromScans: query
		.input(z.object({ jobIds: proposalScanJobIdsSchema }))
		.handler(async ({ input }) => proposeFromScans(input.jobIds)),
	/**
	 * One proposal by id, as stored: never scans and never calls a model; null for one the reader may
	 * not see. The create screen reads the proposal its description made (Describe it) after a reload.
	 */
	byId: query
		.input(z.object({ proposalId: z.uuid() }))
		.handler(async ({ input }) => readProposal(input.proposalId)),
	/** What the scans would cost on each offered cloud, from list prices. Needs no cloud account. */
	compare: query
		.input(z.object({ jobIds: proposalScanJobIdsSchema }))
		.handler(async ({ input }) => compareScanCosts(input.jobIds)),
	/** What a proposal would cost on one cloud account and region, without placing it there. */
	price: query.input(priceProposalSchema).handler(async ({ input }) => priceProposal(input)),
};
