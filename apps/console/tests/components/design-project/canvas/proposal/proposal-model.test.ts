// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-A3 (#6874): what the board makes of a design proposal. Pinned here, against a real draft (the
// board's own document store, seeded with a new project's design):
//   · which changes are drawn as proposed cards — undecided, with a card, and not already in the draft;
//   · how a change reads: its confidence word, its price, its reasons;
//   · what accepting a change does to the draft, for each op, and that a change with nothing to apply
//     to says so instead of pretending.

import { beforeEach, describe, expect, it } from "vitest";
import { formToGraph } from "@/components/design-project/canvas/graph/form-to-graph";
import {
	applyToDraft,
	confidenceWord,
	draftHolds,
	type DraftWriter,
	kindOfChange,
	priceLabel,
	proposalKeyOf,
	proposalNodeId,
	proposedCards,
	reasonCount,
	stagedCards,
	stagedDeciderPhrase,
	stagedDecisionSentence,
	undecidedMonthly,
} from "@/components/design-project/canvas/proposal/proposal-model";
import { landCounts, landingNotice } from "@/components/design-project/canvas/proposal/land-notice";
import { proposalCardNodes } from "@/components/design-project/canvas/proposal/use-project-proposal";
import { buildDefaultFormValues } from "@/components/design-project/source-project";
import { boardFor } from "@/lib/canvas/store/board";
import type { ProjectLanding, ProposalChange, ProposalChangeset } from "@/lib/proposals/contract";

const SCOPE = "proj-a3:env-a";
const board = boardFor(SCOPE);
const PROPOSAL = "0b0f4a52-7d5c-4a8e-9a53-0d6f1f1c2e11";
const API = "https://github.com/acme/shop-api";

/** A proposed change with sensible defaults. */
function change(over: Partial<ProposalChange> & Pick<ProposalChange, "key" | "component_type">): ProposalChange {
	return {
		op: "CREATE",
		payload: {},
		why: [],
		confidence: 0.9,
		cost: null,
		decision: "pending",
		...over,
	};
}

const DB = change({
	key: "database:orders",
	component_type: "database",
	payload: { name: "orders", engine: "postgres", engine_version: "16", cloud_identity_id: "unplaced" },
	why: [
		{ repo_url: API, path: "go.mod", line: 14, signal: "github.com/jackc/pgx/v5", verified: true },
		{ repo_url: API, path: "config/db.yml", signal: "adapter: postgresql", verified: false },
	],
	cost: { monthly: 51, currency: "USD", basis: "live" },
});
const CACHE = change({ key: "cache:sessions", component_type: "cache", payload: { name: "sessions" }, confidence: 0.6 });
const REPO = change({ key: `source_repo:${API}`, component_type: "source_repo", payload: { repo_url: API } });

/** A changeset over `changes`. */
function changeset(changes: ProposalChange[]): ProposalChangeset {
	return { proposal_id: PROPOSAL, revision: 2, base_design_revision: null, placement: null, changes };
}

/** The draft's design nodes. */
const nodes = () => board.document.getState().designNodes;

/** A writer onto the board's draft. */
function writer(): DraftWriter {
	const doc = () => board.document.getState();
	return {
		designNodes: nodes,
		addNodeWithConfig: (kind, config, identity) => {
			doc().addNodeWithConfig(kind, config, identity, undefined, null);
		},
		updateNodeConfig: (id, patch) => doc().updateNodeConfig(id, patch),
		removeNodes: (ids) => {
			doc().removeNodes(ids);
		},
	};
}

beforeEach(() => {
	sessionStorage.clear();
	board.reset();
	board.openDraftScope(SCOPE);
	board.reseed(formToGraph(buildDefaultFormValues(), []), { scope: SCOPE, revision: "r1" });
});

describe("reading a change", () => {
	it("maps each component type to its board kind; a source repository has no card", () => {
		expect(kindOfChange(DB)).toBe("database");
		expect(kindOfChange(REPO)).toBeNull();
		expect(kindOfChange({ component_type: "toString" })).toBeNull();
	});

	it("says how sure in a word, at 0.8 and 0.5", () => {
		expect([0.95, 0.8, 0.79, 0.5, 0.49].map(confidenceWord)).toEqual(["high", "high", "medium", "medium", "low"]);
	});

	it("counts reasons and keeps the unverified ones", () => {
		expect(reasonCount(DB)).toEqual({ total: 2, verified: 1, unverifiedOnly: false });
		expect(reasonCount(change({ key: "q", component_type: "queue", why: [{ repo_url: API, path: "q.yml", signal: "sqs", verified: false }] }))).toEqual({
			total: 1,
			verified: 0,
			unverifiedOnly: true,
		});
	});

	it("prices a new component as a rate, an edit or removal as a signed delta, nothing as unpriced", () => {
		expect(priceLabel(DB)).toBe("$51.00/mo");
		expect(priceLabel({ ...DB, op: "DELETE" })).toMatch(/^[−-]\$51/);
		expect(priceLabel(CACHE)).toBe("unpriced");
	});

	it("totals what the undecided changes would cost, a removal counting against", () => {
		const removal = change({ key: "queue:jobs", component_type: "queue", op: "DELETE", cost: { monthly: 1, currency: "USD", basis: "live" } });
		expect(undecidedMonthly(changeset([DB, CACHE, removal]))).toBe(50);
		expect(undecidedMonthly(changeset([CACHE]))).toBeNull();
	});

	it("names a card by its change key, and reads the key back", () => {
		expect(proposalKeyOf(proposalNodeId(REPO.key))).toBe(REPO.key);
		expect(proposalKeyOf("db-1")).toBeNull();
	});
});

describe("which changes are drawn", () => {
	it("draws the undecided changes that have a card and that the draft does not hold", () => {
		const accepted = { ...CACHE, decision: "accepted" as const };
		expect(proposedCards(changeset([DB, accepted, REPO]), nodes()).map((c) => c.key)).toEqual(["database:orders"]);
	});

	it("draws a change the CLI or an agent accepted and staged as a decided card, until the draft holds it (#8826)", () => {
		const accepted = { ...DB, decision: "accepted" as const };
		const decision = { key: DB.key, environment_ids: ["env-a"], decider: { name: "Ana Ivanova", you: false, agent: false } };
		// Decided elsewhere and staged: drawn, as decided. Decided on the board (not staged): not drawn.
		expect(stagedCards(changeset([accepted, { ...CACHE, decision: "accepted" }]), [decision], nodes()).map((c) => c.change.key)).toEqual([
			"database:orders",
		]);
		const cards = proposalCardNodes({ state: "ready", proposal_id: PROPOSAL, origin: "scan", changeset: changeset([accepted]) }, nodes(), [decision]);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.data.kind === "proposal" && cards[0].data.config.staged).toEqual(decision);
		board.document.getState().addNodeWithConfig("database", { name: "orders" }, null, undefined, null);
		expect(stagedCards(changeset([accepted]), [decision], nodes())).toEqual([]);
	});

	it("says who decided a staged change, and through what", () => {
		expect(stagedDecisionSentence("accepted", { name: "Ana Ivanova", you: false, agent: false })).toBe("Accepted by Ana Ivanova from the CLI");
		expect(stagedDecisionSentence("edited", { name: null, you: true, agent: true })).toBe("Accepted with changes by you through an agent");
		expect(stagedDecisionSentence("accepted", { name: null, you: false, agent: false })).toBe("Accepted by a teammate from the CLI");
		expect(stagedDecisionSentence("accepted", null)).toBe("Accepted outside the board");
	});

	it("gives the card its provenance line without repeating the flag's verb", () => {
		expect(stagedDeciderPhrase({ name: "Ana Ivanova", you: false, agent: false })).toBe("by Ana Ivanova from the CLI");
		expect(stagedDeciderPhrase({ name: null, you: true, agent: true })).toBe("by you through an agent");
		expect(stagedDeciderPhrase(null)).toBe("outside the board");
	});

	it("stops drawing a new component once the draft holds one of that kind and name", () => {
		board.document.getState().addNodeWithConfig("database", { name: "orders" }, null, undefined, null);
		expect(draftHolds(DB, nodes())).toBe(true);
		expect(proposedCards(changeset([DB]), nodes())).toEqual([]);
	});

	it("draws a card as a board node beside the design, never in it", () => {
		const view = { state: "ready" as const, proposal_id: PROPOSAL, origin: "scan" as const, changeset: changeset([DB]) };
		const [card] = proposalCardNodes(view, nodes());
		expect(card?.id).toBe(proposalNodeId(DB.key));
		expect(card?.data.kind).toBe("proposal");
		expect(card?.deletable).toBe(false);
		expect(nodes().some((n) => n.id === card?.id)).toBe(false);
		expect(proposalCardNodes({ state: "scanning", proposal_id: PROPOSAL, origin: "scan", pending_scans: 1 }, nodes())).toEqual([]);
	});
});

describe("accepting into the draft", () => {
	it("adds a new component with its proposed settings, never the placeholder account", () => {
		expect(applyToDraft(DB, null, writer())).toBe(true);
		const added = nodes().find((n) => n.data.kind === "database");
		expect(added?.data.kind === "database" && added.data.config.name).toBe("orders");
		expect(added && "cloud_identity_id" in added.data.config).toBe(false);
	});

	it("updates the environment's singleton instead of adding a second one", () => {
		const before = nodes().filter((n) => n.data.kind === "cluster").length;
		const cluster = change({ key: "cluster", component_type: "cluster", payload: { node_desired_size: 5 } });
		expect(applyToDraft(cluster, null, writer())).toBe(true);
		const after = nodes().filter((n) => n.data.kind === "cluster");
		expect(after).toHaveLength(before);
		expect(after[0]?.data.kind === "cluster" && after[0].data.config.node_desired_size).toBe(5);
	});

	it("removes a component for a removal, and says when there is nothing to remove", () => {
		const removal = change({ key: "database:orders", component_type: "database", op: "DELETE", payload: { name: "orders" } });
		expect(applyToDraft(removal, null, writer())).toBe(false);
		board.document.getState().addNodeWithConfig("database", { name: "orders" }, null, undefined, null);
		expect(applyToDraft(removal, null, writer())).toBe(true);
		expect(nodes().some((n) => n.data.kind === "database")).toBe(false);
	});

	it("adds a source repository to the project's list once", () => {
		expect(applyToDraft(REPO, null, writer())).toBe(true);
		expect(draftHolds(REPO, nodes())).toBe(true);
		expect(applyToDraft(REPO, null, writer())).toBe(false);
	});
});

describe("landCounts", () => {
	it("counts the drawn components apart from the repository link, and all undecided changes together", () => {
		expect(landCounts(changeset([DB, CACHE, REPO]))).toEqual({ components: 2, links: 1, changes: 3 });
	});

	it("leaves out what is already decided", () => {
		expect(landCounts(changeset([{ ...DB, decision: "accepted" }, CACHE]))).toEqual({ components: 1, links: 0, changes: 1 });
	});
});

describe("landingNotice", () => {
	const SCAN = "00000000-0000-4000-8000-0000000000a1";
	const OTHER = "00000000-0000-4000-8000-0000000000b2";
	const attached: ProjectLanding = { state: "attached", proposal_id: PROPOSAL, scan_job_ids: [SCAN] };

	it("says the ordinary landing only for the proposal the hand-off names", () => {
		expect(landingNotice({ kind: "ok", proposalId: PROPOSAL }, attached)).toBe("ok");
		expect(landingNotice({ kind: "ok", proposalId: "another" }, attached)).toBeNull();
	});

	it("offers the attach only on a project just made with nothing attached", () => {
		expect(landingNotice({ kind: "partial", scanJobIds: [SCAN] }, { state: "unattached" })).toBe("partial");
		expect(landingNotice({ kind: "ok", proposalId: PROPOSAL }, { state: "unattached" })).toBeNull();
	});

	it("reads a replayed attach link on a project attached since as the ordinary landing, not a failure", () => {
		expect(landingNotice({ kind: "partial", scanJobIds: [SCAN] }, attached)).toBe("ok");
		expect(landingNotice({ kind: "partial", scanJobIds: [OTHER] }, attached)).toBeNull();
	});

	it("says nothing about a create on a project that is not new", () => {
		expect(landingNotice({ kind: "ok", proposalId: PROPOSAL }, { state: "not_new" })).toBeNull();
		expect(landingNotice({ kind: "partial", scanJobIds: [SCAN] }, { state: "not_new" })).toBeNull();
	});
});
