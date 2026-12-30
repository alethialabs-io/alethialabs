// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the board makes of a design proposal (GIT-A3, #6874), as pure functions of the changeset the
// server holds and the draft the board holds. Kept apart from every component so the rules — which
// card is drawn, how sure a change reads, what accepting one does to the draft — are tested without
// rendering anything.
//
// A proposal is never IN the draft. A pending change is a card beside the design ("? Proposed");
// accepting it applies it to the draft as one undo step, after which it is an ordinary pending change
// ("+ New" / "~ Edited") and the bar counts it. So which proposed cards to draw is a question asked of
// both sides at once: the change is undecided on the server AND the draft does not already hold it.

import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import type { ProposalChange, ProposalChangeset } from "@/lib/proposals/contract";
import { parseProposalChangeKey } from "@/lib/proposals/contract";
import type { StagedDecider, StagedProposalDecision } from "@/lib/proposals/stage";
import { PROJECT_NODE_ID } from "@/lib/canvas/store/types";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { NODE_REGISTRY, type NodeFact, SINGLETON_KINDS } from "../graph/node-registry";
import type { CanvasNode, NodeKind } from "../graph/types";

/** The board kind each proposal component type is drawn as. A source repository has no card. */
const KIND_OF_COMPONENT: Readonly<Record<string, NodeKind>> = {
	network: "network",
	cluster: "cluster",
	dns: "dns",
	repositories: "repositories",
	database: "database",
	cache: "cache",
	queue: "queue",
	topic: "topic",
	nosql: "nosql",
	secret: "secret",
	bucket: "bucket",
	registry: "registry",
	helm_registry: "helm_registry",
	service: "service",
};

/** The board kind a proposed change is for, or null for one with no card (a source repository). */
export function kindOfChange(change: Pick<ProposalChange, "component_type">): NodeKind | null {
	return Object.hasOwn(KIND_OF_COMPONENT, change.component_type)
		? (KIND_OF_COMPONENT[change.component_type] ?? null)
		: null;
}

const NODE_PREFIX = "proposal-";

/** The id of the card a proposed change is drawn as. */
export function proposalNodeId(key: string): string {
	return `${NODE_PREFIX}${key}`;
}

/** The change key a proposal card's id names, or null for any other node id. */
export function proposalKeyOf(nodeId: string): string | null {
	return nodeId.startsWith(NODE_PREFIX) ? nodeId.slice(NODE_PREFIX.length) || null : null;
}

/** How sure a change reads, in one word. */
export type ConfidenceWord = "high" | "medium" | "low";

/** The confidence as a word: 0.8 and above is high, 0.5 and above medium, the rest low. */
export function confidenceWord(confidence: number): ConfidenceWord {
	if (confidence >= 0.8) return "high";
	if (confidence >= 0.5) return "medium";
	return "low";
}

/** What the evidence for a change amounts to: how many reasons, how many were found in the scan. */
export interface ReasonCount {
	total: number;
	verified: number;
	/** True when there is evidence and none of it could be located in the scanned files. */
	unverifiedOnly: boolean;
}

/** Counts a change's reasons. Unverified evidence is counted and said, never dropped. */
export function reasonCount(change: Pick<ProposalChange, "why">): ReasonCount {
	const verified = change.why.filter((e) => e.verified).length;
	return { total: change.why.length, verified, unverifiedOnly: change.why.length > 0 && verified === 0 };
}

/** "1 reason", "2 reasons", or "" for none. */
export function reasonsLabel(count: ReasonCount): string {
	if (count.total === 0) return "";
	return count.total === 1 ? "1 reason" : `${count.total} reasons`;
}

/**
 * A change's monthly price as the card prints it: the price of a new component, the signed delta of
 * an edit or removal, "unpriced" when nothing measured it.
 */
export function priceLabel(change: Pick<ProposalChange, "op" | "cost">): string {
	if (change.cost === null) return "unpriced";
	if (change.op === "CREATE") return formatMonthlyRate(change.cost.monthly);
	return formatMonthlyDelta(change.op === "DELETE" ? -change.cost.monthly : change.cost.monthly);
}

/** The name a proposed component goes by on the board: its config's name, else its key's. */
export function changeName(change: Pick<ProposalChange, "key" | "payload">): string {
	const name = change.payload.name;
	if (typeof name === "string" && name !== "") return name;
	return parseProposalChangeKey(change.key)?.name ?? "";
}

/** The draft node a change is about: the one of its kind (a singleton) or of its kind and name. */
export function draftNodeFor(change: ProposalChange, designNodes: readonly CanvasNode[]): CanvasNode | undefined {
	const kind = kindOfChange(change);
	if (kind === null) return undefined;
	if (SINGLETON_KINDS.includes(kind)) return designNodes.find((n) => n.data.kind === kind);
	const name = changeName(change);
	return designNodes.find(
		(n) => n.data.kind === kind && "name" in n.data.config && n.data.config.name === name,
	);
}

/** The source repositories the draft's project root lists, by URL. */
function draftSourceRepos(designNodes: readonly CanvasNode[]): string[] {
	const root = designNodes.find((n) => n.id === PROJECT_NODE_ID);
	if (root?.data.kind !== "project") return [];
	return (root.data.config.source_repos ?? []).map((r) => r.repo_url);
}

/**
 * Whether the draft already holds what a change asks for, so the change is no longer a suggestion
 * beside it: a new named component that is on the board, a removal of one that is gone, a repository
 * the project already lists. An edit, and a singleton's settings, cannot be told from the draft alone
 * — the server's decision says whether it was taken.
 */
export function draftHolds(change: ProposalChange, designNodes: readonly CanvasNode[]): boolean {
	if (change.component_type === "source_repo") {
		const url = change.payload.repo_url;
		return typeof url === "string" && draftSourceRepos(designNodes).includes(url);
	}
	const kind = kindOfChange(change);
	if (kind === null) return false;
	const node = draftNodeFor(change, designNodes);
	if (change.op === "DELETE") return node === undefined;
	if (change.op === "UPDATE" || SINGLETON_KINDS.includes(kind)) return false;
	return node !== undefined;
}

/** The changes drawn as proposed cards: undecided, with a card of their own, not already in the draft. */
export function proposedCards(changeset: ProposalChangeset, designNodes: readonly CanvasNode[]): ProposalChange[] {
	return changeset.changes.filter(
		(c) => c.decision === "pending" && kindOfChange(c) !== null && !draftHolds(c, designNodes),
	);
}

/**
 * The changes decided elsewhere, drawn as decided cards (#8826): accepted or edited by the CLI or an
 * agent, staged on the server (`staged`), with a card of their own, and not in the draft yet. A change
 * the board accepted is applied to its draft and never staged by the decision, so it is not here.
 */
export function stagedCards(
	changeset: ProposalChangeset,
	staged: readonly StagedProposalDecision[],
	designNodes: readonly CanvasNode[],
): { change: ProposalChange; staged: StagedProposalDecision }[] {
	return changeset.changes.flatMap((change) => {
		if (change.decision !== "accepted" && change.decision !== "edited") return [];
		const decision = staged.find((d) => d.key === change.key);
		if (!decision || kindOfChange(change) === null || draftHolds(change, designNodes)) return [];
		return [{ change, staged: decision }];
	});
}

/**
 * Who decided a staged change, as one sentence: "Accepted by Ana Ivanova from the CLI", "Accepted
 * with changes by you through an agent". Only the CLI and agents stage a decision, so a decision not
 * taken through an agent was taken from the CLI.
 */
export function stagedDecisionSentence(decision: ProposalChange["decision"], decider: StagedDecider | null): string {
	const verb = decision === "edited" ? "Accepted with changes" : "Accepted";
	return `${verb} ${stagedDeciderPhrase(decider)}`;
}

/**
 * Who decided a staged change, without the verb: "by Ana Ivanova from the CLI", "outside the board".
 * The card's provenance line (the A3 canvas's "from the proposal" slot) — its flag already says
 * "Accepted", so the line does not say it twice.
 */
export function stagedDeciderPhrase(decider: StagedDecider | null): string {
	if (decider === null) return "outside the board";
	const who = decider.you ? "you" : (decider.name ?? "a teammate");
	return `by ${who} ${decider.agent ? "through an agent" : "from the CLI"}`;
}

/** The changes still to decide, cards or not. */
export function undecided(changeset: ProposalChangeset): ProposalChange[] {
	return changeset.changes.filter((c) => c.decision === "pending");
}

/** What the undecided changes would cost a month if all were accepted; null when none is priced. */
export function undecidedMonthly(changeset: ProposalChangeset): number | null {
	const priced = undecided(changeset).filter((c) => c.cost !== null);
	if (priced.length === 0) return null;
	return priced.reduce((sum, c) => {
		const monthly = c.cost?.monthly ?? 0;
		return sum + (c.op === "DELETE" ? -monthly : monthly);
	}, 0);
}

/** A payload as the draft takes it: the placement's account is the node's, never a field of its own. */
function configOf(payload: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(payload).filter(([field]) => field !== "cloud_identity_id"));
}

/** The draft operations accepting one change takes. The board runs them inside one transaction. */
export interface DraftWriter {
	designNodes: () => readonly CanvasNode[];
	addNodeWithConfig: (kind: NodeKind, config: Record<string, unknown>, cloudIdentityId: string | null) => void;
	updateNodeConfig: (id: string, patch: Record<string, unknown>) => void;
	removeNodes: (ids: string[]) => void;
}

/**
 * Applies an accepted change to the draft. A new component is added on the proposal's account (an
 * existing one of the same kind and name, or the environment's singleton, is updated instead); an
 * edit updates it; a removal removes it; a source repository is added to the project's list. Returns
 * false when there was nothing to apply it to (an edit or removal of a component the draft does not
 * hold), so the caller can say so instead of recording a decision that changed nothing.
 */
export function applyToDraft(change: ProposalChange, identityId: string | null, writer: DraftWriter): boolean {
	const nodes = writer.designNodes();
	if (change.component_type === "source_repo") {
		const root = nodes.find((n) => n.id === PROJECT_NODE_ID);
		if (root?.data.kind !== "project") return false;
		const repos = root.data.config.source_repos ?? [];
		const url = change.payload.repo_url;
		if (typeof url !== "string" || repos.some((r) => r.repo_url === url)) return false;
		writer.updateNodeConfig(PROJECT_NODE_ID, { source_repos: [...repos, configOf(change.payload)] });
		return true;
	}
	const kind = kindOfChange(change);
	if (kind === null) return false;
	const existing = draftNodeFor(change, nodes);
	switch (change.op) {
		case "CREATE":
			if (existing) writer.updateNodeConfig(existing.id, configOf(change.payload));
			else writer.addNodeWithConfig(kind, configOf(change.payload), identityId);
			return true;
		case "UPDATE":
			if (!existing) return false;
			writer.updateNodeConfig(existing.id, configOf(change.payload));
			return true;
		case "DELETE":
			if (!existing) return false;
			writer.removeNodes([existing.id]);
			return true;
	}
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
