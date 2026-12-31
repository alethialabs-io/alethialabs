// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE PROPOSAL TOOLS' DECLARATIONS (#8730): `read_proposal`, `decide_proposal_change` and
// `place_proposal`, spread into `EXTERNAL_TOOLS` by lib/ai/mcp/surface.ts. Their handlers are in
// ./proposals.ts.
//
// With these an agent finishes the flow `scan_repo` starts: it reads what the scan proposes, decides
// each change, and prices it on another cloud account — through the proposal server the board's
// overlay calls (lib/proposals/server.ts), so the same checks, lock and refusals apply.
//
// THE SCOPE RULE. Reading needs `read`. Deciding and placing need `design`, the scope of every other
// write that changes a design and nothing in the cloud (`apply_design_patch`,
// `open_change_pull_request`). Neither applies anything: an accepted change is STAGED in the project
// (founder ruling 2026-12-04), so in a git-managed project it becomes a pull request a person merges
// (`open_change_pull_request`), and anywhere else it reaches the cloud only through a plan and
// `request_apply`, which needs a person's approval.
//
// This module imports nothing at runtime but zod and the pure proposal modules (contract.ts, stage.ts), because
// `surface.ts` imports it. Nothing here may import `surface.ts` other than as a type.

import { z } from "zod";
import type { ExternalToolAnnotations, ExternalToolContract } from "@/lib/ai/mcp/surface";
import {
	PROPOSAL_CHANGE_OPS,
	PROPOSAL_DECISIONS,
	PROPOSAL_ORIGINS,
	PROPOSAL_REFUSAL_REASONS,
} from "@/lib/proposals/contract";
import { PROPOSAL_STAGING_REFUSALS } from "@/lib/proposals/stage";

/** A read: changes nothing, safe to repeat, reaches nothing outside Alethia. */
const READ: ExternalToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

/**
 * A decision or a placement: it changes the proposal and the project's staged changes, never the
 * cloud. Destructive, because neither only adds: a decision replaces or removes the staged change of
 * the same component, and a placement replaces the proposal's placement and prices. Not idempotent as
 * a call — each one moves the revision on, so a repeat is refused `stale_revision` rather than
 * answered again.
 */
const PROPOSAL_WRITE: ExternalToolAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: false,
};

/** A JSON object whose shape the component's own schema owns. */
const jsonObject = z.record(z.string(), z.json());

/** Who took a change's decision: the person, and the program they acted through. */
const decider = z.object({
	user_id: z.string(),
	credential: z.string().describe("session (the board), cli_session or service_token (the CLI), agent_oauth or agent_in_app (an agent)."),
	client_id: z.string().nullable().describe("The agent's OAuth client, when an agent decided."),
	on_behalf_of_agent: z.boolean(),
	decided_at: z.string(),
});

/** One proposed change, as the proposal tools return it. */
const proposalChange = z.object({
	key: z.string().describe("Names the change in a decision: component_type, or component_type:name."),
	op: z.enum(PROPOSAL_CHANGE_OPS),
	component_type: z.string(),
	decision: z.enum(PROPOSAL_DECISIONS),
	confidence: z.number().describe("0 to 1: how sure the scan is that the repository needs this."),
	monthly_cost: z.number().nullable().describe("USD per month on the placement. Null while unplaced (compare_providers estimates each cloud without an account), and for a part with no known price."),
	cost_basis: z.enum(["live", "fallback"]).nullable(),
	reasons: z.number().int().nonnegative().describe("How many signals in the repository support the change."),
	verified_reasons: z.number().int().nonnegative().describe("How many of them were found in the scanned files."),
	payload: z.record(z.string(), z.unknown()).describe("The component's proposed configuration."),
	decided_by: decider.nullable(),
});

/** Where a proposal is placed. */
const placement = z.object({ identity_id: z.string(), provider: z.string(), region: z.string() });

/** Every refusal a proposal write can answer with: the board's codes, and staging's own. */
const refusalReason = z.enum([...PROPOSAL_REFUSAL_REASONS, ...PROPOSAL_STAGING_REFUSALS]);

/** What a decision or a placement returns. */
const proposalWriteOutput = z.object({
	status: z.enum(["decided", "placed", "refused"]),
	proposal_id: z.string(),
	revision: z.number().int().nonnegative().nullable().describe("The new revision. Null when refused."),
	reason: refusalReason.nullable().describe("Why it was refused. Nothing was changed."),
	key: z.string().nullable().describe("On unknown_change or invalid_payload: the change it is about."),
	message: z.string().nullable().describe("On a refusal: the sentence to show the user, with the next step."),
	environment_id: z.string().nullable().describe("The environment the accepted changes were staged in."),
	staged: z.array(z.string()).describe("The keys this call staged."),
	unstaged: z.array(z.string()).describe("The keys this call took back out of the staged changes."),
	placement: placement.nullable(),
	changes: z.array(proposalChange),
});

/** The tools, keyed by name. */
export const PROPOSAL_TOOLS = {
	read_proposal: {
		title: "Read a repository proposal",
		description:
			"Read what a repository scan proposes for a project: each change with its key, evidence counts, monthly cost and decision, and the revision to decide at. Pass project_id for the proposal open on a project, or proposal_id. state is scanning, failed, ready, or none when the project has no open proposal. Costs are null until the proposal is placed on a cloud account; before that, call compare_providers for a list-price estimate on each cloud. Never scans and never calls a model.",
		kind: "read",
		scope: "read",
		group: "design",
		annotations: READ,
		inputSchema: z
			.object({
				project_id: z.uuid().optional(),
				proposal_id: z.uuid().optional(),
			})
			.refine((input) => (input.project_id === undefined) !== (input.proposal_id === undefined), {
				message: "Pass exactly one of project_id and proposal_id.",
			}),
		outputSchema: z.object({
			state: z.enum(["none", "scanning", "failed", "ready"]),
			proposal_id: z.string().nullable(),
			origin: z.enum(PROPOSAL_ORIGINS).nullable(),
			pending_scans: z.number().int().nonnegative().nullable(),
			failure: z.string().nullable(),
			revision: z.number().int().nonnegative().nullable().describe("Pass it to decide_proposal_change and place_proposal."),
			placement: placement.nullable(),
			changes: z.array(proposalChange),
		}),
		replaces: [],
	},

	decide_proposal_change: {
		title: "Accept or reject proposed changes",
		description:
			"Accept, edit or reject changes of a proposal at the revision you read, all of them or none. Accepted and edited changes are staged in the project (environment_id, or its default); nothing is applied. In a git-managed project, call open_change_pull_request next; otherwise a plan and request_apply put them in the cloud, with a person's approval. A stale revision is refused: read the proposal again.",
		kind: "write",
		scope: "design",
		group: "design",
		annotations: PROPOSAL_WRITE,
		inputSchema: z.object({
			proposal_id: z.uuid(),
			revision: z.number().int().nonnegative().describe("The revision read_proposal returned."),
			decisions: z
				.array(
					z.object({
						key: z.string().min(1),
						decision: z.enum(["accepted", "edited", "rejected"]),
						payload: jsonObject.optional().describe("Required for edited: the settings to stage instead of the proposed ones."),
					}),
				)
				.min(1)
				.max(200)
				.describe("One or more decisions, each on a different change."),
			environment_id: z.uuid().optional().describe("The environment to stage in. Default: the project's own."),
		}),
		outputSchema: proposalWriteOutput,
		replaces: [],
	},

	place_proposal: {
		title: "Set a proposal's cloud account",
		description:
			"Price a proposal on another of the user's verified cloud accounts and a region. Decisions carry over. It does not scan again and calls no model. A stale revision is refused: read the proposal again.",
		kind: "write",
		scope: "design",
		group: "design",
		// Off the default MCP list: pricing on another account is rarely the next step (core/tools.ts).
		listing: "on_request",
		annotations: PROPOSAL_WRITE,
		inputSchema: z.object({
			proposal_id: z.uuid(),
			revision: z.number().int().nonnegative(),
			identity_id: z.uuid().describe("A verified cloud account (list_resources kind cloud_identity)."),
			region: z.string().min(1),
		}),
		outputSchema: proposalWriteOutput,
		replaces: [],
	},
} satisfies Record<string, ExternalToolContract>;

/** The name of a proposal tool. */
export type ProposalToolName = keyof typeof PROPOSAL_TOOLS;
