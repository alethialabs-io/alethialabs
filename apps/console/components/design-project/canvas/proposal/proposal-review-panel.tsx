"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The whole proposal as one inspector subject (GIT-A3, #6874): every change, undecided first, with
// what it costs and where it stands, and the actions that need no card — Accept all, Restore, Undo.
//
// THIS IS THE KEYBOARD AND SCREEN-READER PATH. Everything a pointer can do to a proposed card on the
// board can be done from this list, row by row, so nobody has to find a card on a canvas to decide on
// it. Selecting a row's name opens that change's own inspector (and selects its card).
//
// "Accept all" is one call at one revision and one undo step on the board. It accepts every
// undecided change except removals: a removal is always its own explicit decision.

import { formatMonthlyRate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { useState } from "react";
import { placeProposalAction, setProposalAsideAction } from "@/app/server/actions/proposals";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { DEFAULT_REGION } from "@/lib/cloud-providers";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { useBoard, useIdentities } from "@/lib/canvas/store/canvas-store-provider";
import { PROJECT_NODE_ID } from "@/lib/canvas/store/types";
import type { ProposalChange, ProposalChangeset } from "@/lib/proposals/contract";
import type { StagedProposalDecision } from "@/lib/proposals/stage";
import { useAnyNode, useDesignNodes } from "@/lib/canvas/store/use-board";
import { NODE_REGISTRY, SINGLETON_KINDS } from "../graph/node-registry";
import { isGitManaged, useGitBoard } from "../git-mode/use-git-board";
import { InspectorFrame } from "../inspector-shell/inspector-frame";
import { useCloseInspector } from "../inspector-shell/subject";
import {
	changeName,
	confidenceWord,
	kindOfChange,
	priceLabel,
	proposalNodeId,
	stagedDecisionSentence,
	undecided,
	undecidedMonthly,
} from "./proposal-model";
import { proposedFlag } from "./proposal-node";
import { useQueryClient } from "@tanstack/react-query";
import { projectProposalQuery, useProjectProposal, useStagedDecisions, writeChangeset } from "./use-project-proposal";
import { type BoardDecisionEntry, refusalSentence, useProposalDecisions } from "./use-proposal-decisions";

/** The order rows are listed in: what is left to decide first, what was rejected last. */
const ORDER: Record<ProposalChange["decision"], number> = { pending: 0, accepted: 1, edited: 1, rejected: 2 };

/** Where a change stands, as a status pill. */
const STANDING: Record<ProposalChange["decision"], { label: string; tier: StatusTier }> = {
	pending: { label: "To decide", tier: "idle" },
	accepted: { label: "Accepted", tier: "active" },
	edited: { label: "Accepted with changes", tier: "active" },
	rejected: { label: "Rejected", tier: "idle" },
};

/** What a change is called in the list: its kind and its name. */
function rowName(change: ProposalChange): string {
	const kind = kindOfChange(change);
	const label = kind ? NODE_REGISTRY[kind].eyebrow : "Source repository";
	const name = change.component_type === "source_repo" ? String(change.payload.repo_url ?? "") : changeName(change);
	return name ? `${label} ${name}` : label;
}

/** Who decided `change`, when it is one the CLI or an agent decided and staged; null otherwise. */
function stagedBy(change: ProposalChange, staged: readonly StagedProposalDecision[]): string | null {
	if (change.decision !== "accepted" && change.decision !== "edited") return null;
	const decision = staged.find((d) => d.key === change.key);
	return decision ? stagedDecisionSentence(change.decision, decision.decider) : null;
}

/** Whether taking an accepted change back can also take it out of the draft: a new, named component. */
function canUndo(change: ProposalChange): boolean {
	const kind = kindOfChange(change);
	return change.op === "CREATE" && kind !== null && !SINGLETON_KINDS.includes(kind);
}

/**
 * Where the proposal is priced, and the accounts it can be priced on instead. Placing it again prices
 * every change again and never scans again; decisions already taken carry over.
 */
function Placement({ projectId, changeset }: { projectId: string; changeset: ProposalChangeset }) {
	const identities = useIdentities();
	const client = useQueryClient();
	const designNodes = useDesignNodes();
	const [refusal, setRefusal] = useState<string | null>(null);
	const place = useActionMutation(placeProposalAction, {
		invalidates: [projectProposalQuery(projectId).queryKey],
		onSuccess: (result) => {
			if (result.ok) writeChangeset(client, projectId, result.changeset);
			setRefusal(result.ok ? null : refusalSentence(result.reason));
		},
	});
	const current = identities.find((i) => i.id === changeset.placement?.identity_id);
	const root = designNodes.find((n) => n.id === PROJECT_NODE_ID);
	const projectRegion = root?.data.kind === "project" ? root.data.config.region : undefined;
	const choices = identities.filter((i) => i.id !== changeset.placement?.identity_id && isCloudProviderSlug(i.provider));
	const basis = changeset.changes.find((c) => c.cost !== null)?.cost?.basis;

	return (
		<section className="space-y-2">
			<SectionHeading level={3} title="Priced on" />
			<p className="text-ui-sm">
				{changeset.placement
					? `${current?.name ?? "A cloud account"} · ${changeset.placement.region}${basis ? ` · ${basis === "live" ? "live prices" : "built-in prices"}` : ""}`
					: "No cloud account yet, so the changes are not priced. Accepting them still works; Review plan asks for an account."}
			</p>
			{choices.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{choices.map((identity) => (
						<Button
							key={identity.id}
							type="button"
							size="xs"
							variant="outline"
							pending={place.isPending && place.variables?.identity_id === identity.id}
							disabled={place.isPending}
							onClick={() => {
								if (!isCloudProviderSlug(identity.provider)) return;
								place.submit({
									proposal_id: changeset.proposal_id,
									revision: changeset.revision,
									identity_id: identity.id,
									region: projectRegion || DEFAULT_REGION[identity.provider],
								});
							}}
						>
							Price on {identity.name}
						</Button>
					))}
				</div>
			)}
			{refusal && (
				<p role="alert" className="text-ui-sm text-foreground">
					{refusal}
				</p>
			)}
		</section>
	);
}

/** One change's row. */
function ChangeRow({
	change,
	decidedBy,
	busy,
	onDecide,
	onOpen,
}: {
	change: ProposalChange;
	/** Who decided it, when the CLI or an agent did and it is staged (#8826); null otherwise. */
	decidedBy: string | null;
	busy: boolean;
	onDecide: (entry: BoardDecisionEntry) => void;
	onOpen: () => void;
}) {
	const standing = STANDING[change.decision];
	const name = rowName(change);
	const card = useAnyNode(proposalNodeId(change.key));
	return (
		<li data-testid="proposal-row" data-decision={change.decision} className="flex flex-col gap-1.5 border-t border-border py-2.5 first:border-t-0">
			<span className="flex items-center gap-2">
				{card ? (
					<button type="button" className="min-w-0 truncate text-left text-ui-md font-medium underline-offset-4 hover:underline" onClick={onOpen}>
						{name}
					</button>
				) : (
					<span className="min-w-0 truncate text-ui-md font-medium">{name}</span>
				)}
				<StatusBadge status={standing.label} tier={standing.tier} className="ml-auto shrink-0" />
			</span>
			<span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs text-muted-foreground">
				<span>{proposedFlag(change.op)}</span>
				<span aria-hidden="true">·</span>
				<span className="font-mono text-foreground">{priceLabel(change)}</span>
				<span aria-hidden="true">·</span>
				<span>{confidenceWord(change.confidence)} confidence</span>
				{decidedBy && (
					<>
						<span aria-hidden="true">·</span>
						<span data-testid="proposal-row-decided-by">{decidedBy}, staged</span>
					</>
				)}
				<span className="ml-auto flex gap-1.5">
					{change.decision === "pending" && (
						<>
							<Button type="button" size="xs" variant="outline" disabled={busy} aria-label={`${change.op === "DELETE" ? "Accept removal of" : "Accept"} ${name}`} onClick={() => onDecide({ change, decision: "accepted" })}>
								{change.op === "DELETE" ? "Accept removal" : "Accept"}
							</Button>
							<Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={`${change.op === "DELETE" ? "Keep" : "Reject"} ${name}`} onClick={() => onDecide({ change, decision: "rejected" })}>
								{change.op === "DELETE" ? "Keep it" : "Reject"}
							</Button>
						</>
					)}
					{change.decision === "rejected" && (
						<Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={`Restore ${name}`} onClick={() => onDecide({ change, decision: "pending" })}>
							Restore
						</Button>
					)}
					{(change.decision === "accepted" || change.decision === "edited") && canUndo(change) && (
						<Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={`Undo accepting ${name}`} onClick={() => onDecide({ change, decision: "pending" })}>
							Undo
						</Button>
					)}
				</span>
			</span>
		</li>
	);
}

/** The whole proposal's panel over a changeset. */
function ProposalReviewPanel({ projectId, changeset }: { projectId: string; changeset: ProposalChangeset }) {
	const board = useBoard();
	const close = useCloseInspector();
	const { decide, decideMany, pending, message } = useProposalDecisions(projectId);
	const setAside = useActionMutation(setProposalAsideAction, {
		invalidates: [projectProposalQuery(projectId).queryKey],
		closes: () => board.view.getState().setSubject(null),
	});
	const git = isGitManaged(useGitBoard(projectId));
	const staged = useStagedDecisions(projectId);
	const rows = [...changeset.changes].sort((a, b) => ORDER[a.decision] - ORDER[b.decision]);
	const left = undecided(changeset);
	const acceptable = left.filter((c) => c.op !== "DELETE");
	const monthly = undecidedMonthly(changeset);

	const summary =
		left.length === 0
			? "Every change is decided."
			: `${left.length === 1 ? "1 change" : `${left.length} changes`} to decide${monthly !== null && monthly > 0 ? ` · ${formatMonthlyRate(monthly)} if all accepted` : ""}`;

	return (
		<InspectorFrame
			eyebrow="Proposal"
			title={changeset.placement ? "Proposed design" : "Proposed design · unpriced"}
			summary={summary}
			error={message}
			onClose={close}
		>
			<div className="space-y-5" data-testid="proposal-review-panel">
				<div className="flex flex-wrap items-center gap-2">
					<Button
						type="button"
						size="sm"
						pending={pending}
						disabled={acceptable.length === 0}
						onClick={() => void decideMany(changeset, acceptable.map((change) => ({ change, decision: "accepted" as const })))}
					>
						Accept all
					</Button>
					<Button type="button" size="sm" variant="ghost" pending={setAside.isPending} onClick={() => setAside.submit({ proposal_id: changeset.proposal_id })}>
						Set the proposal aside
					</Button>
				</div>
				<p className="text-ui-sm text-muted-foreground">
					{git
						? "Accepted changes join the draft. This project's design lives in its repository, so they reach it through Open pull request in the bar."
						: "Accepted changes join the draft as pending changes. Nothing is deployed until you review the plan and deploy it."}
					{acceptable.length < left.length ? " Accept all leaves removals for you to decide one by one." : ""}
				</p>
				<Placement projectId={projectId} changeset={changeset} />
				<section className="space-y-2">
					<SectionHeading level={3} title="Changes" />
					<ul>
						{rows.map((change) => (
							<ChangeRow
								key={change.key}
								change={change}
								decidedBy={stagedBy(change, staged)}
								busy={pending}
								onDecide={(entry) => void decide(changeset, entry.change, entry.decision)}
								onOpen={() => board.view.getState().setSubject({ kind: "node", id: proposalNodeId(change.key) })}
							/>
						))}
					</ul>
				</section>
			</div>
		</InspectorFrame>
	);
}

/** The inspector subject for the whole proposal: the panel over the proposal as the board reads it. */
export function ProposalReviewSubject({ projectId }: { projectId: string }) {
	const view = useProjectProposal(projectId);
	const close = useCloseInspector();
	if (view === undefined) return null;
	if (view?.state !== "ready") {
		return (
			<InspectorFrame eyebrow="Proposal" title="Nothing to review" onClose={close}>
				<p className="text-ui-sm text-muted-foreground">
					{view === null
						? "This project has no open proposal. It was decided to the end, or set aside."
						: view.state === "scanning"
							? "The repositories are still being scanned. The proposal appears here when the scan finishes."
							: view.failure}
				</p>
			</InspectorFrame>
		);
	}
	return <ProposalReviewPanel projectId={projectId} changeset={view.changeset} />;
}
