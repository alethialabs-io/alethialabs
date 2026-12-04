// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import { badRequest, forbidden, type OpenApiOperation, ok, serverError } from "@/lib/openapi/operation-kit";
import {
	cliProposalDecisionRequest,
	cliProposalDecisionResponse,
	cliProposalPlacementRequest,
	cliProposalResponse,
} from "@/lib/validations/cli-contract";

/**
 * The `/api/cli/proposals` operations (#8730): read, decide and place the proposal a repository scan
 * left open on a project. Each calls the proposal server (lib/proposals/server.ts) the board's
 * overlay calls, so a decision is checked, locked and refused exactly as on the board.
 */
export const PROPOSAL_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/proposals",
		operationId: "readProjectProposal",
		tag: "Projects",
		summary: "Read the proposal open on a project",
		description:
			"The proposal a repository scan left open on a project: `scanning`, `failed` (with `failure`), or `ready` with its `revision` and each proposed change's key, decision, evidence counts and monthly cost. `none` when the project has no open proposal. Reading never scans again and never calls a model.",
		permission: { action: "view", resource: "project" },
		query: [{ name: "project", description: "The project, by id or name, within the caller's organization.", schema: z.string() }],
		responses: [
			ok(cliProposalResponse, "The proposal, or `state: none`."),
			badRequest,
			{ status: 404, description: "The project was not found, or the caller may not view it." },
			serverError,
		],
	},
	{
		method: "post",
		path: "/api/cli/proposals/decisions",
		operationId: "decideProposalChanges",
		tag: "Projects",
		summary: "Accept or reject proposed changes, and stage the accepted ones",
		description:
			"Decides changes of the proposal open on a project at the `revision` the caller read: all of them or none. Each accepted or edited change is staged in the environment named by `environment` (the project's default when omitted); a change taken back is unstaged. Nothing is applied: in a git-managed project, open the change pull request next. A refusal carries `code`, the proposal's own refusal reason, and `key` for the change it is about.",
		permission: { action: "edit", resource: "project" },
		body: cliProposalDecisionRequest,
		responses: [
			ok(cliProposalDecisionResponse, "The proposal at its new revision, and what was staged."),
			{ status: 400, description: "The request is malformed, or `code` is `unknown_change` or `invalid_payload`." },
			forbidden,
			{ status: 404, description: "The project, its open proposal or the environment was not found (`code` `not_found` or `unknown_environment`)." },
			{ status: 409, description: "The proposal's state refuses the decision: `not_ready`, `stale_revision` (read it again), `base_moved` or `not_placed`." },
			serverError,
		],
	},
	{
		method: "post",
		path: "/api/cli/proposals/placement",
		operationId: "placeProposal",
		tag: "Projects",
		summary: "Place a proposal on another cloud account and region",
		description:
			"Prices the proposal open on a project again for another of the caller's verified cloud accounts and a region. Decisions carry over by change key. Nothing is scanned again and no model is called.",
		permission: { action: "edit", resource: "project" },
		body: cliProposalPlacementRequest,
		responses: [
			ok(cliProposalResponse, "The proposal at its new revision, priced for the new placement."),
			{ status: 400, description: "The request is malformed, or the account cannot be used (`code` `unusable_identity`)." },
			forbidden,
			{ status: 404, description: "The project or its open proposal was not found." },
			{ status: 409, description: "The proposal's state refuses the placement: `not_ready` or `stale_revision`." },
			serverError,
		],
	},
];
