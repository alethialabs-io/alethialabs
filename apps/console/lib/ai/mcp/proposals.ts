// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handlers of the proposal tools (#8730), declared in ./proposal-tools.ts.
//
// Each is a thin edge over the proposal server (lib/proposals/server.ts) — the functions the board's
// overlay and the CLI's `/api/cli/proposals` routes call — run as the MCP request's actor, which the
// route binds with `runWithActor` (app/api/mcp/route.ts). So an agent is held to the person's own
// grants under the token's ceiling (scopes and projects), to `edit` on the project before it decides
// or places, and to the same revision check, lock and refusals as a person on the board.
//
// An agent's decision is recorded with the agent's OAuth client AND the person it acts for
// (`decided_by`), and its accepted changes are STAGED, never applied (lib/proposals/stage.ts): the
// way into the cloud from there is a pull request a person merges, or `request_apply`, which needs a
// person's approval. Nothing here asks for an approval itself, as `apply_design_patch` and
// `open_change_pull_request` do not: nothing here changes the cloud.

import "server-only";
import type { z } from "zod";
import type { DecideProposalChangesInput, ProposalChangeResult, ProposalView } from "@/lib/proposals/contract";
import { type ProposalStagedRefusalReason, type ProposalStagedResult, proposalRefusalText } from "@/lib/proposals/stage";
import { changeSummary, proposalSummary } from "@/lib/proposals/wire";
import { PROPOSAL_TOOLS, type ProposalToolName } from "./proposal-tools";
import { type HandledTool, McpToolRefusal, served } from "./served";
import type { ExternalToolName } from "./surface";

/**
 * Everything the proposal tools reach outside themselves: the proposal server's calls. The default
 * set is lib/ai/mcp/proposal-deps.ts, kept apart so this module loads without the server's imports.
 */
export interface ProposalDeps {
	readProposal(proposalId: string): Promise<ProposalView | null>;
	readProjectProposal(projectId: string): Promise<ProposalView | null>;
	decide(input: DecideProposalChangesInput, target: { environmentId: string | null }): Promise<ProposalStagedResult>;
	place(input: { proposal_id: string; revision: number; identity_id: string; region: string }): Promise<ProposalChangeResult>;
}

/** The proposal tools this module serves, in listing order. */
export const PROPOSAL_TOOL_NAMES = [
	"read_proposal",
	"decide_proposal_change",
	"place_proposal",
] as const satisfies readonly (ExternalToolName & ProposalToolName)[];

/** What a proposal write returns. */
type WriteOutput = z.input<typeof PROPOSAL_TOOLS.decide_proposal_change.outputSchema>;

/** The answer to a refused write: nothing changed, the code, and the sentence with its next step. */
function refused(proposalId: string, reason: ProposalStagedRefusalReason, key: string | undefined): WriteOutput {
	const text = proposalRefusalText(reason);
	return {
		status: "refused",
		proposal_id: proposalId,
		revision: null,
		reason,
		key: key ?? null,
		message: `${text.message} ${text.next}`,
		environment_id: null,
		staged: [],
		unstaged: [],
		placement: null,
		changes: [],
	};
}

/** The handler of every proposal tool, over `deps`. */
export function createProposalHandlers(deps: ProposalDeps): Record<ProposalToolName, HandledTool> {
	return {
		read_proposal: served(PROPOSAL_TOOLS.read_proposal, async (input) => {
			if (input.project_id !== undefined) return proposalSummary(await deps.readProjectProposal(input.project_id));
			const view = input.proposal_id === undefined ? null : await deps.readProposal(input.proposal_id);
			// A proposal the caller may not see reads exactly as one that does not exist.
			if (!view) throw new McpToolRefusal("not_found", "No proposal with that id is visible to you.");
			return proposalSummary(view);
		}),

		decide_proposal_change: served(PROPOSAL_TOOLS.decide_proposal_change, async (input): Promise<WriteOutput> => {
			const decisions: DecideProposalChangesInput["decisions"] = [];
			for (const d of input.decisions) {
				if (d.decision === "edited") {
					if (d.payload === undefined) return refused(input.proposal_id, "invalid_payload", d.key);
					decisions.push({ key: d.key, decision: "edited", payload: d.payload });
				} else {
					decisions.push({ key: d.key, decision: d.decision });
				}
			}
			const keys = new Set(decisions.map((d) => d.key));
			if (keys.size !== decisions.length) {
				throw new McpToolRefusal("duplicate_key", "Each change may be decided once per call.");
			}
			const result = await deps.decide(
				{ proposal_id: input.proposal_id, revision: input.revision, decisions },
				{ environmentId: input.environment_id ?? null },
			);
			if (!result.ok) return refused(input.proposal_id, result.reason, result.key);
			return {
				status: "decided",
				proposal_id: result.changeset.proposal_id,
				revision: result.changeset.revision,
				reason: null,
				key: null,
				message: null,
				environment_id: result.staging.environment_id,
				staged: result.staging.staged,
				unstaged: result.staging.unstaged,
				placement: result.changeset.placement,
				changes: result.changeset.changes.map(changeSummary),
			};
		}),

		place_proposal: served(PROPOSAL_TOOLS.place_proposal, async (input): Promise<WriteOutput> => {
			const result = await deps.place(input);
			if (!result.ok) return refused(input.proposal_id, result.reason, result.key);
			return {
				status: "placed",
				proposal_id: result.changeset.proposal_id,
				revision: result.changeset.revision,
				reason: null,
				key: null,
				message: null,
				environment_id: null,
				staged: [],
				unstaged: [],
				placement: result.changeset.placement,
				changes: result.changeset.changes.map(changeSummary),
			};
		}),
	};
}
