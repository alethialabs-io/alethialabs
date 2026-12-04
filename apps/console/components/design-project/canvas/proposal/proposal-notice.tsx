"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The proposal's one line on the board (GIT-A3, #6874), in the board's notice region under the
// toolbar — where the seed's sentence used to say the proposal was "coming with the repository scan
// and not drawn here yet" (`PROPOSAL_PENDING`, #6836). Three states, read from the server:
//
//   scanning   the repositories are still being read; the board is usable meanwhile
//   failed     a scan ended without a result — said as an alert, never as a silently empty board,
//              with "Continue without it", which sets the proposal aside
//   ready      how many changes are still to decide and what they would cost if all were accepted
//
// Nothing is drawn when there is no open proposal, or when every change has been decided.

import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import { setProposalAsideAction } from "@/app/server/actions/proposals";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ProposalView } from "@/lib/proposals/contract";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import { undecided, undecidedMonthly } from "./proposal-model";
import { useProposalReconcile } from "./use-proposal-reconcile";
import { projectProposalQuery, useProjectProposal } from "./use-project-proposal";

/** The sentence while the scan runs. */
export const PROPOSAL_SCANNING =
	"Designing this project from its repositories. The proposed components appear here as suggestions to accept or reject; nothing is added to your design until you accept it.";

/** What a ready proposal would cost a month if everything still undecided were accepted, in words. */
function totalLine(monthly: number | null): string | null {
	if (monthly === null) return null;
	return monthly < 0 ? `${formatMonthlyDelta(monthly)} if all accepted` : `${formatMonthlyRate(monthly)} if all accepted`;
}

/** The notice's content for a proposal view, or null when there is nothing to say. */
function ProposalNoticeView({
	view,
	onSetAside,
	onReview,
	settingAside = false,
}: {
	view: ProposalView | null | undefined;
	onSetAside: () => void;
	/** Open the whole proposal in the inspector. */
	onReview: () => void;
	settingAside?: boolean;
}) {
	if (!view) return null;
	if (view.state === "scanning") {
		return (
			<div role="status" data-slot="proposal-notice" className="pointer-events-auto flex max-w-xl items-start gap-2.5 border border-border bg-background p-2.5 shadow-sm">
				<StatusBadge status="Scanning" tier="pending" className="shrink-0" />
				<p className="text-ui-sm text-foreground">{PROPOSAL_SCANNING}</p>
			</div>
		);
	}
	if (view.state === "failed") {
		return (
			<div role="alert" data-slot="proposal-notice" className="pointer-events-auto flex max-w-xl flex-wrap items-center gap-2.5 border border-border bg-background p-2.5 shadow-sm">
				<StatusBadge status="Failed" tier="failed" className="shrink-0" />
				<p className="min-w-0 flex-1 text-ui-sm text-foreground">{view.failure}</p>
				<Button type="button" size="xs" variant="outline" pending={settingAside} onClick={onSetAside}>
					Continue without it
				</Button>
			</div>
		);
	}
	const left = undecided(view.changeset);
	if (left.length === 0) return null;
	const total = totalLine(undecidedMonthly(view.changeset));
	return (
		<div role="status" data-slot="proposal-notice" className="pointer-events-auto flex max-w-xl flex-wrap items-center gap-x-2 gap-y-1 border border-border bg-background px-3 py-2 text-ui-sm shadow-sm">
			<span className="vx-eyebrow text-foreground">Proposal</span>
			<span aria-hidden="true" className="text-muted-foreground">
				·
			</span>
			<span>{left.length === 1 ? "1 change to decide" : `${left.length} changes to decide`}</span>
			{total && (
				<>
					<span aria-hidden="true" className="text-muted-foreground">
						·
					</span>
					<span className="font-mono">{total}</span>
				</>
			)}
			<Button type="button" size="xs" variant="outline" className="ml-1" onClick={onReview}>
				Review proposal
			</Button>
		</div>
	);
}

/**
 * The proposal's notice for a project, with its actions wired: set it aside, or open the whole
 * proposal in the inspector. It is mounted for as long as the board is, so it also keeps the
 * proposal's decisions in step with the draft's undo, redo and discard.
 */
export function ProposalNotice({ projectId }: { projectId: string }) {
	const view = useProjectProposal(projectId);
	const board = useBoard();
	useProposalReconcile(projectId);
	const setAside = useActionMutation(setProposalAsideAction, {
		invalidates: [projectProposalQuery(projectId).queryKey],
	});
	return (
		<div className="pointer-events-none flex max-w-full justify-center">
			<ProposalNoticeView
				view={view}
				settingAside={setAside.isPending}
				onReview={() => board.view.getState().setSubject({ kind: "proposal" })}
				onSetAside={() => {
					if (view) setAside.submit({ proposal_id: view.proposal_id });
				}}
			/>
		</div>
	);
}
