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

import { useTranslations } from "next-intl";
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

/** Where a change stands, as a status pill's tier; its words are `design.proposalReview.standing`. */
const STANDING: Record<ProposalChange["decision"], StatusTier> = {
	pending: "idle",
	accepted: "active",
	edited: "active",
	rejected: "idle",
};

type ProposalReviewT = ReturnType<typeof useTranslations<"design.proposalReview">>;

/** What a change is called in the list: its kind and its name. */
function rowName(t: ProposalReviewT, change: ProposalChange): string {
	const kind = kindOfChange(change);
	const label = kind ? NODE_REGISTRY[kind].eyebrow : t("sourceRepository");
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
	const t = useTranslations("design.proposalReview");
	const identities = useIdentities();
	const client = useQueryClient();
	const designNodes = useDesignNodes();
	const tDecision = useTranslations("design.proposalDecision");
	const [refusal, setRefusal] = useState<string | null>(null);
	const place = useActionMutation(placeProposalAction, {
		outcome: { on: "screen" },
		invalidates: [projectProposalQuery(projectId).queryKey],
		onSuccess: (result) => {
			if (result.ok) writeChangeset(client, projectId, result.changeset);
			setRefusal(result.ok ? null : refusalSentence(tDecision, result.reason));
		},
	});
	const current = identities.find((i) => i.id === changeset.placement?.identity_id);
	const root = designNodes.find((n) => n.id === PROJECT_NODE_ID);
	const projectRegion = root?.data.kind === "project" ? root.data.config.region : undefined;
	const choices = identities.filter((i) => i.id !== changeset.placement?.identity_id && isCloudProviderSlug(i.provider));
	const basis = changeset.changes.find((c) => c.cost !== null)?.cost?.basis;

	return (
		<section className="space-y-2">
			<SectionHeading level={3} title={t("pricedOn")} />
			<p className="text-ui-sm">
				{changeset.placement
					? [
							current?.name ?? t("aCloudAccount"),
							changeset.placement.region,
							...(basis ? [basis === "live" ? t("livePrices") : t("builtInPrices")] : []),
						].join(" · ")
					: t("unpricedNote")}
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
							{t("priceOn", { name: identity.name })}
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
	const t = useTranslations("design.proposalReview");
	const tier = STANDING[change.decision];
	const name = rowName(t, change);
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
				<StatusBadge
					status={change.decision}
					label={t(`standing.${change.decision}`)}
					tier={tier}
					className="ml-auto shrink-0"
				/>
			</span>
			<span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs text-muted-foreground">
				<span>{proposedFlag(change.op)}</span>
				<span aria-hidden="true">·</span>
				<span className="font-mono text-foreground">{priceLabel(change)}</span>
				<span aria-hidden="true">·</span>
				<span>{t("confidence", { level: confidenceWord(change.confidence) })}</span>
				{decidedBy && (
					<>
						<span aria-hidden="true">·</span>
						<span data-testid="proposal-row-decided-by">{t("staged", { decidedBy })}</span>
					</>
				)}
				<span className="ml-auto flex gap-1.5">
					{change.decision === "pending" && (
						<>
							<Button type="button" size="xs" variant="outline" disabled={busy} aria-label={t(change.op === "DELETE" ? "aria.acceptRemoval" : "aria.accept", { name })} onClick={() => onDecide({ change, decision: "accepted" })}>
								{change.op === "DELETE" ? t("acceptRemoval") : t("accept")}
							</Button>
							<Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={t(change.op === "DELETE" ? "aria.keep" : "aria.reject", { name })} onClick={() => onDecide({ change, decision: "rejected" })}>
								{change.op === "DELETE" ? t("keep") : t("reject")}
							</Button>
						</>
					)}
					{change.decision === "rejected" && (
						<Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={t("aria.restore", { name })} onClick={() => onDecide({ change, decision: "pending" })}>
							{t("restore")}
						</Button>
					)}
					{(change.decision === "accepted" || change.decision === "edited") && canUndo(change) && (
						<Button type="button" size="xs" variant="ghost" disabled={busy} aria-label={t("aria.undo", { name })} onClick={() => onDecide({ change, decision: "pending" })}>
							{t("undo")}
						</Button>
					)}
				</span>
			</span>
		</li>
	);
}

/** The whole proposal's panel over a changeset. */
function ProposalReviewPanel({ projectId, changeset }: { projectId: string; changeset: ProposalChangeset }) {
	const t = useTranslations("design.proposalReview");
	const board = useBoard();
	const close = useCloseInspector();
	const { decide, decideMany, pending, message } = useProposalDecisions(projectId);
	const setAside = useActionMutation(setProposalAsideAction, {
		outcome: { on: "screen" },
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
			? t("allDecided")
			: monthly !== null && monthly > 0
				? t("toDecideCost", { count: left.length, cost: formatMonthlyRate(monthly) })
				: t("toDecide", { count: left.length });

	return (
		<InspectorFrame
			eyebrow={t("eyebrow")}
			title={changeset.placement ? t("title") : t("titleUnpriced")}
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
						{t("acceptAll")}
					</Button>
					<Button type="button" size="sm" variant="ghost" pending={setAside.isPending} onClick={() => setAside.submit({ proposal_id: changeset.proposal_id })}>
						{t("setAside")}
					</Button>
				</div>
				<p className="text-ui-sm text-muted-foreground">
					{git
						? t("joinsDraftGit")
						: t("joinsDraft")}
					{acceptable.length < left.length ? t("removalsLeft") : ""}
				</p>
				<Placement projectId={projectId} changeset={changeset} />
				<section className="space-y-2">
					<SectionHeading level={3} title={t("changes")} />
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
	const t = useTranslations("design.proposalReview");
	const view = useProjectProposal(projectId);
	const close = useCloseInspector();
	if (view === undefined) return null;
	if (view?.state !== "ready") {
		return (
			<InspectorFrame eyebrow={t("eyebrow")} title={t("nothing.title")} onClose={close}>
				<p className="text-ui-sm text-muted-foreground">
					{view === null
						? t("nothing.none")
						: view.state === "scanning"
							? t("nothing.scanning")
							: view.failure}
				</p>
			</InspectorFrame>
		);
	}
	return <ProposalReviewPanel projectId={projectId} changeset={view.changeset} />;
}
