// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-A3 (#6874): the whole proposal as one inspector subject — the keyboard and screen-reader path —
// and the proposal's decisions kept in step with the draft's undo. What is real: the panel, the
// board's document store, TanStack Query, the mutation hook and the reconciler. What is a stand-in:
// the proposal read (fake oRPC) and the batch decision action (it answers what the server would).
//
// The claims:
//   · every change is a row, undecided first, each with the actions a card would offer;
//   · Accept all is ONE call at one revision and ONE undo step, and leaves removals to be decided;
//   · Restore takes a rejected change back to undecided;
//   · undoing an accepted change in the draft takes its decision back to undecided on the server.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DecideProposalChangesInput, ProposalChange, ProposalChangeset } from "@/lib/proposals/contract";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	decide: vi.fn<(input: DecideProposalChangesInput) => Promise<unknown>>(),
	aside: vi.fn(),
	place: vi.fn(),
}));

vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/proposals", () => ({
	decideProposalChangesAction: h.decide,
	setProposalAsideAction: h.aside,
	placeProposalAction: h.place,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

const { ProposalReviewSubject } = await import("@/components/design-project/canvas/proposal/proposal-review-panel");
const { useProposalReconcile } = await import("@/components/design-project/canvas/proposal/use-proposal-reconcile");
const { forgetAccepted } = await import("@/components/design-project/canvas/proposal/proposal-session");
const { formToGraph } = await import("@/components/design-project/canvas/graph/form-to-graph");
const { buildDefaultFormValues } = await import("@/components/design-project/source-project");
const { boardFor } = await import("@/lib/canvas/store/board");
const { CanvasStoreProvider } = await import("@/lib/canvas/store/canvas-store-provider");

const SCOPE = "proj-a3r:env-a";
const PROJECT = "proj-a3r";
const board = boardFor(SCOPE);
const PROPOSAL = "0b0f4a52-7d5c-4a8e-9a53-0d6f1f1c2e11";
const ACCOUNT = { id: "00000000-0000-4000-8000-00000000c001", name: "prod", displayId: "1111", provider: "aws" };

/** A proposed change with sensible defaults. */
function change(over: Partial<ProposalChange> & Pick<ProposalChange, "key" | "component_type">): ProposalChange {
	return { op: "CREATE", payload: {}, why: [], confidence: 0.9, cost: null, decision: "pending", ...over };
}

const DB = change({ key: "database:orders", component_type: "database", payload: { name: "orders" }, cost: { monthly: 51, currency: "USD", basis: "live" } });
const CACHE = change({ key: "cache:sessions", component_type: "cache", payload: { name: "sessions" }, decision: "rejected" });
const QUEUE_GONE = change({ key: "queue:jobs", component_type: "queue", op: "DELETE", payload: { name: "jobs" } });

/** The server's changeset: the test's, moved by each decision the fake action records. */
let server: ProposalChangeset;

/** The fake batch action: applies the decisions at the revision named, as the proposal server does. */
function serve() {
	h.decide.mockImplementation(async (input: DecideProposalChangesInput) => {
		if (input.revision !== server.revision) return { ok: true, data: { ok: false, reason: "stale_revision" } };
		const byKey = new Map(input.decisions.map((d) => [d.key, d.decision]));
		server = {
			...server,
			revision: server.revision + 1,
			changes: server.changes.map((c) => {
				const decided = byKey.get(c.key);
				return decided ? { ...c, decision: decided } : c;
			}),
		};
		return { ok: true, data: { ok: true, changeset: server } };
	});
	h.handlers["proposals.forProject"] = async () => ({
		projectId: PROJECT,
		proposal: { state: "ready", proposal_id: PROPOSAL, origin: "scan", changeset: server },
	});
	h.handlers["canvas.gitBoard"] = async () => ({ management: { mode: "ui" }, change: null, changeState: null });
}

/** Mounts the reconciler, as the board's notice does. */
function Reconciler() {
	useProposalReconcile(PROJECT);
	return null;
}

/** The whole-proposal subject over the board in scope. */
function mount(): ReactElement {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return (
		<QueryClientProvider client={client}>
			<CanvasStoreProvider scope={SCOPE} identities={[ACCOUNT]}>
				<Reconciler />
				<ProposalReviewSubject projectId={PROJECT} />
			</CanvasStoreProvider>
		</QueryClientProvider>
	);
}

/** The decisions of each call the board made. */
function decisionsSent(): DecideProposalChangesInput["decisions"][] {
	return h.decide.mock.calls.map(([input]) => input.decisions);
}

beforeEach(() => {
	vi.clearAllMocks();
	sessionStorage.clear();
	forgetAccepted();
	board.reset();
	board.openDraftScope(SCOPE);
	board.reseed(formToGraph(buildDefaultFormValues(), []), { scope: SCOPE, revision: "r1" });
	server = { proposal_id: PROPOSAL, revision: 1, base_design_revision: null, placement: null, changes: [CACHE, DB, QUEUE_GONE] };
	serve();
});

describe("the whole proposal", () => {
	it("lists every change, undecided first, with what a card would offer", async () => {
		render(mount());
		const rows = await screen.findAllByTestId("proposal-row");
		expect(rows.map((r) => r.dataset.decision)).toEqual(["pending", "pending", "rejected"]);
		expect(within(rows[0] ?? document.body).getByRole("button", { name: "Accept Database orders" })).toBeInTheDocument();
		expect(within(rows[1] ?? document.body).getByRole("button", { name: "Keep Queue jobs" })).toBeInTheDocument();
		expect(within(rows[2] ?? document.body).getByRole("button", { name: "Restore Cache sessions" })).toBeInTheDocument();
	});

	it("accepts all in ONE call and ONE undo step, and leaves the removal to be decided", async () => {
		const user = userEvent.setup();
		render(mount());
		const before = board.document.getState().history.past.length;
		await user.click(await screen.findByRole("button", { name: "Accept all" }));
		await waitFor(() => expect(board.document.getState().designNodes.some((n) => n.data.kind === "database")).toBe(true));
		expect(decisionsSent()).toEqual([[{ key: DB.key, decision: "accepted" }]]);
		expect(board.document.getState().history.past.length).toBe(before + 1);
		expect(server.changes.find((c) => c.key === QUEUE_GONE.key)?.decision).toBe("pending");
	});

	it("restores a rejected change to undecided", async () => {
		const user = userEvent.setup();
		render(mount());
		await user.click(await screen.findByRole("button", { name: "Restore Cache sessions" }));
		await waitFor(() => expect(server.changes.find((c) => c.key === CACHE.key)?.decision).toBe("pending"));
		expect(decisionsSent()).toEqual([[{ key: CACHE.key, decision: "pending" }]]);
	});

	it("takes an accepted change back to undecided when the draft's undo removes it", async () => {
		const user = userEvent.setup();
		render(mount());
		await user.click(await screen.findByRole("button", { name: "Accept Database orders" }));
		await waitFor(() => expect(server.changes.find((c) => c.key === DB.key)?.decision).toBe("accepted"));
		act(() => {
			board.undo([]);
		});
		await waitFor(() => expect(server.changes.find((c) => c.key === DB.key)?.decision).toBe("pending"));
		expect(board.document.getState().designNodes.some((n) => n.data.kind === "database")).toBe(false);
		expect(decisionsSent().at(-1)).toEqual([{ key: DB.key, decision: "pending" }]);
	});

	it("prices an unpriced proposal on one of the project's accounts, without scanning again", async () => {
		h.place.mockImplementation(async (input: { identity_id: string; region: string }) => {
			server = { ...server, revision: server.revision + 1, placement: { identity_id: input.identity_id, provider: "aws", region: input.region } };
			return { ok: true, data: { ok: true, changeset: server } };
		});
		const user = userEvent.setup();
		render(mount());
		await user.click(await screen.findByRole("button", { name: "Price on prod" }));
		await waitFor(() => expect(h.place).toHaveBeenCalled());
		expect(h.place.mock.calls[0]?.[0]).toMatchObject({ proposal_id: PROPOSAL, revision: 1, identity_id: ACCOUNT.id });
		expect(await screen.findByText(/^prod · /)).toBeInTheDocument();
	});
});
