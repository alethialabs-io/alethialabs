// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The default dependencies of the MCP proposal tools (lib/ai/mcp/proposals.ts): the proposal server
// the board's overlay and the CLI's `/api/cli/proposals` routes call (lib/proposals/server.ts).

import "server-only";
import {
	decideAndStageProposalChanges,
	placeProposal,
	readProjectProposal,
	readProposal,
} from "@/lib/proposals/server";
import type { ProposalDeps } from "./proposals";

/** The default proposal dependencies. */
export const defaultProposalDeps: ProposalDeps = {
	readProposal,
	readProjectProposal,
	decide: decideAndStageProposalChanges,
	place: placeProposal,
};
