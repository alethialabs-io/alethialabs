"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A proposed component on the board (GIT-A3, #6874): one undecided change of a design proposal, drawn
// beside the design and never in it. It carries the board's one new mark — a dotted outline and the
// flag "? Proposed" — and the three facts that decide whether to take it: what it costs, how sure the
// scan is, and how many reasons it has. Selecting it opens the inspector on it like any other card;
// the decision is taken there (`proposal-change-panel.tsx`).
//
// It has no connection nubs: a proposed card is not a component yet, so nothing can be bound to it.
//
// A change the CLI or an agent accepted (#8826) is drawn by the same card, flagged "Accepted" (or
// "Accepted · edited") in place of "? Proposed", and says who decided it where the A3 canvas's accepted
// card says "from the proposal": the decision is taken and staged, and the card stays beside the
// design until the draft takes it in. It keeps the dotted outline because it is still not in the
// draft. The flag carries no glyph: the brand keeps "✓" to terminal output, and a word is the mark.

import type { NodeProps } from "@xyflow/react";
import { cn } from "@repo/ui/utils";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { useAnyNode } from "@/lib/canvas/store/use-board";
import type { ProposalChange } from "@/lib/proposals/contract";
import { NODE_REGISTRY, type NodeFact } from "../graph/node-registry";
import { type CanvasNode, type NodeKind, nodeOfKind } from "../graph/types";
import { CardDescription, PENDING_MARK, PROPOSED_OUTLINE_CLASS } from "../nodes/card-marks";
import { cardIdentity } from "../nodes/node-name";
import {
	confidenceWord,
	priceLabel,
	reasonCount,
	reasonsLabel,
	stagedDeciderPhrase,
	stagedDecisionSentence,
} from "./proposal-model";

/**
 * The flag a card decided elsewhere wears (#8826): the decision is taken, the draft has not taken it
 * in. An edited acceptance says so, as the A3 canvas's "+ New · edited" does for one in the draft.
 */
export function stagedFlag(decision: ProposalChange["decision"]): string {
	return decision === "edited" ? "Accepted · edited" : "Accepted";
}

/** The flag a proposed card wears: what kind of change it would be. */
export function proposedFlag(op: ProposalChange["op"]): string {
	if (op === "UPDATE") return "Proposed edit";
	if (op === "DELETE") return "Proposed removal";
	return PENDING_MARK.proposed.word;
}

/**
 * The one-line spec of a proposed component, read through its kind's own card facts ("postgres 16 ·
 * db.t4g.medium"), so a proposed database reads like a database. Empty when the kind has none to say.
 */
export function proposedSpec(kind: NodeKind | null, change: ProposalChange, provider: CloudProviderSlug | null): string {
	if (kind === null) return "";
	// The same correlated-union limit base-node.tsx documents: a kind's facts take that kind's config,
	// which TypeScript cannot prove through the keyed lookup. The payload is that kind's form fragment.
	// @ts-expect-error the per-kind facts function is not callable with a payload the type cannot see
	const factsOf: (ctx: { config: Record<string, unknown>; provider: CloudProviderSlug | null }) => NodeFact[] =
		NODE_REGISTRY[kind].card.facts;
	try {
		const facts = factsOf({ config: change.payload, provider });
		return facts
			.map((f) => f.value)
			.filter(Boolean)
			.slice(0, 2)
			.join(" · ");
	} catch {
		// A fact that cannot read a partial payload is not worth a broken card.
		return "";
	}
}

/** React Flow node renderer for a `proposal` kind. */
export function ProposalNode({ id, selected }: NodeProps<CanvasNode<"proposal">>) {
	const node = nodeOfKind(useAnyNode(id), "proposal");
	if (!node) return null;
	const { change, mappedKind } = node.data.config;
	const { eyebrow, title } = cardIdentity(node.data);
	const reasons = reasonCount(change);
	const price = priceLabel(change);
	// The agent's own confidence is not evidence, so its changes say "agent" in place of a word.
	const agent = node.data.config.origin === "agent";
	const sure = agent ? "agent" : confidenceWord(change.confidence);
	const spec = proposedSpec(mappedKind, change, node.data.provider);
	const decided = node.data.config.staged;
	const flag = decided ? stagedFlag(change.decision) : proposedFlag(change.op);
	const decidedBy = decided ? stagedDecisionSentence(change.decision, decided.decider) : null;
	const reasonsText = reasons.unverifiedOnly ? "unverified" : reasonsLabel(reasons);

	return (
		<div
			data-testid="proposal-card"
			data-op={change.op}
			data-decision={decided ? change.decision : undefined}
			className={cn(
				"relative w-[212px] cursor-pointer rounded-none border bg-card text-card-foreground transition-colors",
				PROPOSED_OUTLINE_CLASS,
				selected ? "border-foreground" : "border-border hover:border-border-strong",
			)}
		>
			<CardDescription
				nodeId={id}
				facts={{
					status: flag,
					pending: decidedBy ? `${decidedBy}. Staged, not in this draft yet` : PENDING_MARK.proposed.spoken,
					notes: [
						price === "unpriced" ? "Unpriced" : `About ${price}`,
						agent ? "Proposed by the agent" : `${sure} confidence`,
						reasons.unverifiedOnly ? "Its evidence was not found in the scanned files" : reasonsText,
					],
				}}
			/>
			<span
				data-testid="pending-mark"
				data-op="proposed"
				title={decidedBy ?? PENDING_MARK.proposed.spoken}
				className="absolute -top-2.5 left-2 flex items-center gap-1 border border-dotted border-foreground bg-background px-1 font-mono text-ui-3xs uppercase leading-4 tracking-wide text-foreground"
			>
				{!decided && <span aria-hidden="true">{PENDING_MARK.proposed.glyph}</span>}
				<span>{flag}</span>
			</span>
			<div className="flex flex-col gap-1.5 px-3 pb-2.5 pt-3">
				<span className="vx-eyebrow truncate">{eyebrow}</span>
				<span className="truncate text-ui-md font-medium">{title}</span>
				{spec && <span className="truncate font-mono text-ui-xs text-muted-foreground">{spec}</span>}
				{decided ? (
					// The A3 canvas's accepted card trades the price and confidence row for one provenance
					// line: the decision is taken, so what is left to say is who took it.
					<span data-testid="proposal-decided-by" className="truncate text-ui-xs text-muted-foreground">
						{stagedDeciderPhrase(decided.decider)}
					</span>
				) : (
					<span className="flex flex-wrap items-center gap-1.5 text-ui-xs text-muted-foreground">
						<span className="font-mono text-ui-sm text-foreground">{price}</span>
						<span aria-hidden="true">·</span>
						<span>{sure}</span>
						{reasonsText && (
							<>
								<span aria-hidden="true">·</span>
								<span>{reasonsText}</span>
							</>
						)}
					</span>
				)}
			</div>
		</div>
	);
}
