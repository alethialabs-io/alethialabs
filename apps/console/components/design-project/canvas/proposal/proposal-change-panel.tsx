"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inspector for one proposed change (GIT-A3, #6874): why it is proposed, what it costs, how sure
// the scan is, what it adds — and Accept, Edit or Reject. Drawn in the board's one `InspectorFrame`, like
// every other subject, so a proposed card is inspected the way any card is.
//
// WHY is the evidence as the server checked it: each reason names its repository, file and line, and
// the text it matched. A reason the server could not locate in the scanned files is shown, marked as
// not found — never hidden, because "the model said so" is exactly what a person needs to see.
//
// For a removal the safe choice is the primary one: "Keep it" rejects the proposal; "Accept removal"
// stages the removal in the draft, where nothing is destroyed until Review plan → Deploy.

import { useTranslations } from "next-intl";
import { FileText } from "lucide-react";
import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import type { ProposalChange, ProposalChangeset, ProposalEvidence } from "@/lib/proposals/contract";
import { useAnyNode } from "@/lib/canvas/store/use-board";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import { NODE_REGISTRY } from "../graph/node-registry";
import { nodeOfKind } from "../graph/types";
import { cardIdentity } from "../nodes/node-name";
import { InspectorFrame } from "../inspector-shell/inspector-frame";
import { useCloseInspector } from "../inspector-shell/subject";
import {
	confidenceWord,
	draftNodeFor,
	kindOfChange,
	proposedSpec,
	reasonCount,
	stagedDecisionSentence,
	undecided,
} from "./proposal-model";
import { proposedFlag, stagedFlag } from "./proposal-node";
import { useProjectProposal } from "./use-project-proposal";
import { type BoardDecision, useProposalDecisions } from "./use-proposal-decisions";

/** A link to the line a reason was found at, on a GitHub repository; null on any other host. */
function evidenceHref(e: ProposalEvidence): string | null {
	if (!/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(e.repo_url.replace(/\.git$/, ""))) return null;
	const repo = e.repo_url.replace(/\.git$/, "");
	return `${repo}/blob/HEAD/${e.path}${e.line ? `#L${e.line}` : ""}`;
}

/** "acme/shop-api", the short form of a repository URL. */
function repoName(url: string): string {
	return url.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
}

/** One reason, as the scan found it, or as a description (Describe it) gave it: no repository, no file. */
function Reason({ evidence }: { evidence: ProposalEvidence }) {
	const t = useTranslations("design.proposalChange");
	const described = evidence.repo_url === "" && evidence.path === "";
	const where = described
		? t("fromDescription")
		: `${repoName(evidence.repo_url)} · ${evidence.path}${evidence.line ? `:${evidence.line}` : ""}`;
	const href = described ? null : evidenceHref(evidence);
	return (
		<li className="flex flex-col gap-1.5 border border-border bg-background px-2.5 py-2">
			<span className="flex flex-wrap items-center gap-2">
				<FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
				{href ? (
					<a href={href} target="_blank" rel="noreferrer" className="font-mono text-ui-sm underline-offset-4 hover:underline">
						{where}
					</a>
				) : (
					<span className="font-mono text-ui-sm">{where}</span>
				)}
				<StatusBadge
					status={evidence.verified ? "found" : "not-found"}
					label={evidence.verified ? t("found") : t("notFound")}
					tier={evidence.verified ? "active" : "idle"}
					className="ml-auto"
				/>
			</span>
			<code className="whitespace-pre-wrap break-all bg-muted px-2 py-1 font-mono text-ui-xs">{evidence.signal}</code>
		</li>
	);
}

/** The scalar settings of a payload, as label and value: what accepting adds. */
function settingsOf(payload: Record<string, unknown>): { field: string; value: string }[] {
	return Object.entries(payload)
		.filter(([field, value]) => field !== "cloud_identity_id" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
		.filter(([, value]) => value !== "")
		.map(([field, value]) => ({ field: field.replaceAll("_", " "), value: String(value) }));
}

type ProposalChangeT = ReturnType<typeof useTranslations<"design.proposalChange">>;

/** How sure a change is, in a sentence: the word, and what it rests on. */
function surenessSentence(t: ProposalChangeT, change: ProposalChange): string {
	const count = reasonCount(change);
	if (count.total === 0) return t("sure.none");
	if (count.unverifiedOnly) return t("sure.unverified");
	if (count.verified === count.total) {
		return count.total === 1 ? t("sure.one") : t("sure.every");
	}
	return t("sure.some", { verified: count.verified, total: count.total });
}

/** The cost section's line. */
function costLine(t: ProposalChangeT, change: ProposalChange, basis: "live" | "fallback"): string {
	if (!change.cost) return t("notPriced");
	const prices = basis === "live" ? t("livePrices") : t("builtInPrices");
	if (change.op === "CREATE") return `${formatMonthlyRate(change.cost.monthly)} · ${prices}`;
	const delta = formatMonthlyDelta(change.op === "DELETE" ? -change.cost.monthly : change.cost.monthly);
	return `${delta} · ${prices}`;
}

/** The inspector for the proposed card `nodeId`. */
export function ProposalChangePanel({
	nodeId,
	projectId,
	changeset,
}: {
	nodeId: string;
	projectId: string;
	changeset: ProposalChangeset;
}) {
	const t = useTranslations("design.proposalChange");
	const node = nodeOfKind(useAnyNode(nodeId), "proposal");
	const close = useCloseInspector();
	const board = useBoard();
	const { decide, adopt, pending, message } = useProposalDecisions(projectId);
	if (!node) return null;
	// Read the change from the changeset, not the card: the card is gone the moment it is decided.
	const change = changeset.changes.find((c) => c.key === node.data.config.change.key) ?? node.data.config.change;
	const kind = kindOfChange(change);
	const Icon = kind ? NODE_REGISTRY[kind].icon : NODE_REGISTRY.proposal.icon;
	const { eyebrow, title } = cardIdentity(node.data);
	const spec = proposedSpec(kind, change, node.data.provider);
	const left = undecided(changeset);
	const position = left.findIndex((c) => c.key === change.key);

	/** Takes the decision; on success the card leaves the board, so the inspector closes with it. */
	const take = async (decision: BoardDecision) => {
		const outcome = await decide(changeset, change, decision);
		if (outcome.ok) board.view.getState().setSubject(null);
	};

	/**
	 * Edit: accept the change into the draft, then open the component's own settings — the same form
	 * every card is configured with — so it is changed there before anything is saved. One undo step
	 * takes the acceptance back, and with it the edits made on top.
	 */
	const edit = async () => {
		const outcome = await decide(changeset, change, "accepted");
		if (!outcome.ok) return;
		const added = draftNodeFor(change, board.document.getState().designNodes);
		board.view.getState().setSubject(added ? { kind: "node", id: added.id } : null);
	};

	/** Add to draft: a change decided elsewhere joins the draft as it was decided, then its card leaves. */
	const takeIn = () => {
		const outcome = adopt(changeset, change);
		if (!outcome.ok) return;
		const added = draftNodeFor(change, board.document.getState().designNodes);
		board.view.getState().setSubject(added ? { kind: "node", id: added.id } : null);
	};

	const decided = node.data.config.staged;
	const removal = change.op === "DELETE";
	// A decision taken elsewhere can be taken back here too, as an accepted row's "Undo" does in the
	// A3 canvas's proposal list: back to undecided, which unstages it in the same call.
	const actions = decided ? (
		<>
			<Button type="button" size="sm" disabled={pending} onClick={takeIn}>
				{t("addToDraft")}
			</Button>
			<Button
				type="button"
				size="sm"
				variant="ghost"
				pending={pending}
				aria-label={t("undoAria", { name: title })}
				onClick={() => void take("pending")}
			>
				{t("undo")}
			</Button>
		</>
	) : removal ? (
		<>
			<Button type="button" size="sm" pending={pending} onClick={() => void take("rejected")}>
				{t("keep")}
			</Button>
			<Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void take("accepted")}>
				{t("acceptRemoval")}
			</Button>
		</>
	) : (
		<>
			<Button type="button" size="sm" pending={pending} onClick={() => void take("accepted")}>
				{t("accept")}
			</Button>
			{kind !== null && (
				<Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void edit()}>
					{t("edit")}
				</Button>
			)}
			<Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void take("rejected")}>
				{t("reject")}
			</Button>
		</>
	);

	return (
		<InspectorFrame
			icon={<Icon className="h-4 w-4" />}
			external
			eyebrow={`${decided ? stagedFlag(change.decision) : proposedFlag(change.op)} · ${eyebrow}`}
			title={title}
			summary={spec || undefined}
			error={message}
			onClose={close}
		>
			<div className="space-y-5" data-testid="proposal-change-panel">
				{decided && (
					<section className="space-y-2" data-testid="proposal-decided">
						<SectionHeading level={3} title={t("decided")} />
						<p className="text-ui-sm">
							{t("stagedNote", { decision: stagedDecisionSentence(change.decision, decided.decider) })}
						</p>
					</section>
				)}
				<section className="space-y-2">
					<SectionHeading level={3} title={t("why")} />
					{change.why.length > 0 ? (
						<ul className="space-y-2">
							{change.why.map((e, i) => (
								<Reason key={`${e.repo_url}:${e.path}:${e.line ?? i}`} evidence={e} />
							))}
						</ul>
					) : (
						<p className="text-ui-sm text-muted-foreground">{t("noFile")}</p>
					)}
				</section>
				<section className="space-y-2">
					<SectionHeading level={3} title={t("cost")} />
					<p className="font-mono text-ui-sm">{costLine(t, change, change.cost?.basis ?? "fallback")}</p>
				</section>
				{/* An agent's change: its own confidence is not evidence, so "How sure" is not shown. */}
				{node.data.config.origin !== "agent" && (
					<section className="space-y-2">
						<SectionHeading level={3} title={t("howSure")} />
						<p className="text-ui-sm">
							<span className="font-medium capitalize">{confidenceWord(change.confidence)}</span>
							<span className="text-muted-foreground"> · {surenessSentence(t, change)}</span>
						</p>
					</section>
				)}
				{!removal && (
					<section className="space-y-2">
						<SectionHeading level={3} title={change.op === "UPDATE" ? t("whatChanges") : t("whatAdds")} />
						<dl className="flex flex-col gap-1 text-ui-sm">
							{settingsOf(change.payload).map((s) => (
								<div key={s.field} className="flex gap-3">
									<dt className="w-2/5 shrink-0 text-muted-foreground first-letter:uppercase">{s.field}</dt>
									<dd className="min-w-0 truncate font-mono">{s.value}</dd>
								</div>
							))}
						</dl>
					</section>
				)}
				<div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
					{actions}
					{position >= 0 && (
						<span className="ml-auto text-ui-xs text-muted-foreground">
							{t("position", { position: position + 1, total: left.length })}
						</span>
					)}
				</div>
			</div>
		</InspectorFrame>
	);
}

/**
 * The inspector subject for a proposed card: the panel over the proposal as the board reads it now.
 * Nothing while the proposal is not ready — the card it names is not drawn then either.
 */
export function ProposalChangeSubject({ nodeId, projectId }: { nodeId: string; projectId: string }) {
	const view = useProjectProposal(projectId);
	if (view?.state !== "ready") return null;
	return <ProposalChangePanel nodeId={nodeId} projectId={projectId} changeset={view.changeset} />;
}
