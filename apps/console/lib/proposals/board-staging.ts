// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The board's staging writes, merged with the decisions the CLI and agents stage (#8826).
//
// The board's Stage, save, deploy and Discard (app/server/actions/staged-changes.ts) each clear an
// environment's staged rows before writing their own. They clear through here, which keeps every row
// that holds a decision of the project's open proposal the board's write does not speak for. The
// rule, and why it merges instead of refusing, is `boardClearableRows` in stage.ts. Kept apart from
// server.ts so the staged-changes actions do not load the scan and inference machinery.

import "server-only";
import type { Tx } from "@/lib/db";
import type { ProposalChange } from "./contract";
import { deleteStagedRows, findOpenProjectProposal, findProposal, loadStagedRows, lockProposalKey } from "./repository";
import { boardClearableRows, type StagedRowShape } from "./stage";

/**
 * Clears what a board write replaces in one environment's staged changes, and nothing else (#8826):
 * every staged row except one that holds an accepted or edited change of the project's open proposal
 * which the board's own diff (`boardRows`) does not cover. See `boardClearableRows` (stage.ts) for the
 * rule and why it merges rather than refuses. Runs on the caller's transaction, under the lock every
 * proposal writer takes, so a decision staged by the CLI or an agent cannot land between the read of
 * the proposal and the delete.
 */
export async function clearBoardStaging(
	tx: Tx,
	target: { projectId: string; environmentId: string },
	boardRows: readonly StagedRowShape[],
): Promise<void> {
	const open = await findOpenProjectProposal(tx, target.projectId);
	let changes: readonly ProposalChange[] = [];
	if (open) {
		await lockProposalKey(tx, `proposal-row:${open.id}`);
		const current = await findProposal(tx, open.id);
		changes = current && current.status !== "closed" ? (current.changeset?.changes ?? []) : [];
	}
	const staged = await loadStagedRows(tx, target.projectId, target.environmentId);
	const clearable = boardClearableRows(staged, changes, boardRows);
	await deleteStagedRows(
		tx,
		target.projectId,
		clearable.map((row) => row.id),
	);
}
