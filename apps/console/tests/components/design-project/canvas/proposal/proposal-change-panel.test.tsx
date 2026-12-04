// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-A3 (#6874): a proposed card and its inspector. What is real: the card, the panel, the board's
// document store, TanStack Query and the mutation hook. What is a stand-in: the proposal read (fake
// oRPC) and the decision action (its answer is the test's).
//
// The claims:
//   · the card wears the one new mark, "? Proposed", and its price, confidence word and reasons;
//   · the panel shows every reason — an unverified one marked, never hidden;
//   · Accept records the decision FIRST and then puts the change in the draft as ONE undo step;
//   · a refusal leaves the draft untouched and says why where the decision was taken;
//   · a removal's primary button is "Keep it".

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NodeProps } from "@xyflow/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasNode } from "@/components/design-project/canvas/graph/types";
import type { ProposalChange, ProposalChangeResult, ProposalChangeset } from "@/lib/proposals/contract";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	decide: vi.fn(),
}));

vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/proposals", () => ({
	decideProposalChangesAction: h.decide,
	setProposalAsideAction: vi.fn(),
	placeProposalAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const { ProposalChangePanel } = await import("@/components/design-project/canvas/proposal/proposal-change-panel");
const { ProposalNode } = await import("@/components/design-project/canvas/proposal/proposal-node");
const { proposalCardNodes } = await import("@/components/design-project/canvas/proposal/use-project-proposal");
const { nodeOfKind } = await import("@/components/design-project/canvas/graph/types");
const { formToGraph } = await import("@/components/design-project/canvas/graph/form-to-graph");
const { buildDefaultFormValues } = await import("@/components/design-project/source-project");
const { boardFor } = await import("@/lib/canvas/store/board");
const { BoardSourcesProvider, CanvasStoreProvider } = await import("@/lib/canvas/store/canvas-store-provider");

const SCOPE = "proj-a3:env-a";
const PROJECT = "proj-a3";
const board = boardFor(SCOPE);
const PROPOSAL = "0b0f4a52-7d5c-4a8e-9a53-0d6f1f1c2e11";
const API = "https://github.com/acme/shop-api";

const DB: ProposalChange = {
	key: "database:orders",
	op: "CREATE",
	component_type: "database",
	payload: { name: "orders", engine: "postgres", engine_version: "16" },
	why: [
		{ repo_url: API, path: "go.mod", line: 14, signal: "github.com/jackc/pgx/v5 v5.7.1", verified: true },
		{ repo_url: API, path: "config/database.yml", signal: "adapter: postgresql", verified: false },
	],
	confidence: 0.9,
	cost: { monthly: 51, currency: "USD", basis: "live" },
	decision: "pending",
};

/** A changeset over `changes` at `revision`. */
function changeset(changes: ProposalChange[], revision = 1): ProposalChangeset {
	return { proposal_id: PROPOSAL, revision, base_design_revision: null, placement: null, changes };
}

/** The proposal read's answer for a changeset. */
function ready(cs: ProposalChangeset) {
	return { projectId: PROJECT, proposal: { state: "ready" as const, proposal_id: PROPOSAL, origin: "scan" as const, changeset: cs } };
}

/** The decision action answering `result`. */
function answers(result: ProposalChangeResult) {
	h.decide.mockResolvedValue({ ok: true, data: result });
}

/** The card for `change` and its panel, over the board in scope. */
function mount(change: ProposalChange): ReactElement {
	const cs = changeset([change]);
	h.handlers["proposals.forProject"] = async () => ready(cs);
	const card = nodeOfKind(proposalCardNodes(ready(cs).proposal, board.document.getState().designNodes)[0], "proposal");
	if (!card) throw new Error("no card");
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const props: NodeProps<CanvasNode<"proposal">> = {
		id: card.id,
		data: card.data,
		type: "proposal",
		selected: false,
		dragging: false,
		zIndex: 0,
		isConnectable: false,
		positionAbsoluteX: 0,
		positionAbsoluteY: 0,
		selectable: true,
		deletable: false,
		draggable: true,
	};
	return (
		<QueryClientProvider client={client}>
			<CanvasStoreProvider scope={SCOPE} identities={[]}>
				<BoardSourcesProvider others={[card]} iacOutputs={[]}>
					<ProposalNode {...props} />
					<ProposalChangePanel nodeId={card.id} projectId={PROJECT} changeset={cs} />
				</BoardSourcesProvider>
			</CanvasStoreProvider>
		</QueryClientProvider>
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	sessionStorage.clear();
	board.reset();
	board.openDraftScope(SCOPE);
	board.reseed(formToGraph(buildDefaultFormValues(), []), { scope: SCOPE, revision: "r1" });
});

describe("a proposed card", () => {
	it("wears '? Proposed', its price, how sure, and how many reasons", () => {
		render(mount(DB));
		const card = screen.getByTestId("proposal-card");
		expect(card).toHaveTextContent("Proposed");
		expect(card).toHaveTextContent("$51.00/mo");
		expect(card).toHaveTextContent("high");
		expect(card).toHaveTextContent("2 reasons");
	});
});

describe("the proposed change's inspector", () => {
	it("shows every reason, the unverified one marked rather than hidden", () => {
		render(mount(DB));
		expect(screen.getByText("acme/shop-api · go.mod:14")).toHaveAttribute(
			"href",
			"https://github.com/acme/shop-api/blob/HEAD/go.mod#L14",
		);
		expect(screen.getByText("Found in the scan")).toBeInTheDocument();
		expect(screen.getByText("Not found in the scanned files")).toBeInTheDocument();
		expect(screen.getByText("1 of 2 reasons were found in the files the scan read.", { exact: false })).toBeInTheDocument();
	});

	it("records the decision first, then puts the change in the draft as one undo step", async () => {
		answers({ ok: true, changeset: changeset([{ ...DB, decision: "accepted" }], 2) });
		const user = userEvent.setup();
		render(mount(DB));
		const before = board.document.getState().history.past.length;
		await user.click(screen.getByRole("button", { name: "Accept" }));
		await waitFor(() => expect(board.document.getState().designNodes.some((n) => n.data.kind === "database")).toBe(true));
		expect(h.decide).toHaveBeenCalledWith({ proposal_id: PROPOSAL, revision: 1, decisions: [{ key: DB.key, decision: "accepted" }] });
		expect(board.document.getState().history.past.length).toBe(before + 1);
	});

	it("leaves the draft untouched on a refusal, and says why", async () => {
		answers({ ok: false, reason: "unknown_change", key: DB.key });
		const user = userEvent.setup();
		render(mount(DB));
		const before = board.document.getState().designNodes;
		await user.click(screen.getByRole("button", { name: "Accept" }));
		expect(await screen.findByText("This change is no longer part of the proposal.")).toBeInTheDocument();
		expect(board.document.getState().designNodes).toBe(before);
	});

	it("Edit accepts the change and opens the new component's own settings", async () => {
		answers({ ok: true, changeset: changeset([{ ...DB, decision: "accepted" }], 2) });
		const user = userEvent.setup();
		render(mount(DB));
		await user.click(screen.getByRole("button", { name: "Edit" }));
		await waitFor(() => expect(board.view.getState().subject?.kind).toBe("node"));
		const subject = board.view.getState().subject;
		const added = board.document.getState().designNodes.find((n) => n.data.kind === "database");
		expect(subject?.kind === "node" && subject.id).toBe(added?.id);
	});

	it("makes keeping the component the primary choice for a removal", () => {
		board.document.getState().addNodeWithConfig("database", { name: "orders" }, null, undefined, null);
		render(mount({ ...DB, op: "DELETE" }));
		const [first] = screen.getAllByRole("button", { name: /Keep it|Accept removal/ });
		expect(first).toHaveTextContent("Keep it");
	});
});
