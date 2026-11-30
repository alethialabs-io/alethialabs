// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The billing page streams its sections (#7756): every read but the summary is started on the
// server with `void` and dehydrated while pending, so it resolves in the browser. Locked here, over
// a REAL round trip through the page's `dehydrateStreamed` → `StreamedHydrationBoundary` (#8281),
// over TanStack's own dehydrate and redaction:
//   · a streamed read that succeeds renders its section with no browser read at all;
//   · a streamed read the server REFUSED crosses as a value, never a rejection, and settles in the
//     browser as `Error("redacted")`, which is not an answer:
//     the section asks once from the browser and renders the refusal that read returns — never the
//     generic error, and never a second browser read;
//   · the same holds under the console's real browser client (`getQueryClient`), whose hydration
//     retry would otherwise race the section's own re-read;
//   · the keyset form (Transaction history) follows the same rule;
//   · a browser read that fails again is final: the section's error, with no third read.

import { QueryClient, QueryClientProvider, type DehydratedState } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanHistoryEntry } from "@/lib/rpc/procedures/billing";

vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("../billing-rpc-fake")).fakeOrpc }));

import { PlanHistoryTimeline } from "@/components/settings/billing/plan-history-timeline";
import { TransactionsTable } from "@/components/settings/billing/transactions-table";
import { getQueryClient } from "@/lib/query/client";
import { StreamedHydrationBoundary } from "@/lib/query/streamed-hydration-boundary";
import { dehydrateStreamed } from "@/lib/query/streamed-reads";
import { failed, fakeOrpc, reads, refused, resetReads } from "../billing-rpc-fake";

/** The server's request-scoped client, configured as `lib/query/client.ts` configures it. */
function serverClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			dehydrate: { shouldDehydrateQuery: (query) => query.state.status === "pending" },
		},
	});
}

/**
 * A browser client whose HYDRATION does not retry, so the only browser read a test can see is the
 * one the section's rule makes.
 */
function browserClient(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false, retryDelay: 0 } } });
}

/** Renders `ui` under `client`, hydrated from the server's streamed `state`. */
function renderStreamed(ui: ReactElement, state: DehydratedState, client: QueryClient) {
	return render(
		<QueryClientProvider client={client}>
			<StreamedHydrationBoundary state={state}>{ui}</StreamedHydrationBoundary>
		</QueryClientProvider>,
	);
}

/** Starts the plan-history read on the server with `void`, answered by `answer`, and dehydrates at once. */
function streamPlanHistory(answer: () => Promise<PlanHistoryEntry[]>): DehydratedState {
	const server = serverClient();
	void server.prefetchQuery({ queryKey: fakeOrpc.billing.planHistory.queryKey(), queryFn: answer });
	return dehydrateStreamed(server);
}

const ENTRY: PlanHistoryEntry = {
	when: "2026-06-01T00:00:00.000Z",
	title: "Upgraded to Team",
	detail: "Billed monthly",
	current: true,
};

beforeEach(() => {
	resetReads();
	// TanStack logs the original error of a streamed rejection outside production before redacting it.
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("streamed billing sections (#7756)", () => {
	it("a streamed read that succeeds renders its section without a browser read", async () => {
		const state = streamPlanHistory(async () => [ENTRY]);
		renderStreamed(<PlanHistoryTimeline />, state, browserClient());

		expect(await screen.findByText("Upgraded to Team")).toBeInTheDocument();
		expect(reads.planHistory).not.toHaveBeenCalled();
	});

	it("a streamed refusal is re-read once in the browser and renders as the refusal, not an error", async () => {
		// The server's read is refused; what crosses the RSC boundary is TanStack's redacted error.
		const state = streamPlanHistory(() => Promise.reject(refused("FORBIDDEN")));
		reads.planHistory.mockRejectedValue(refused("FORBIDDEN"));
		renderStreamed(<PlanHistoryTimeline />, state, browserClient());

		expect(await screen.findByText("Billing admins only")).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load plan history")).not.toBeInTheDocument();
		expect(reads.planHistory).toHaveBeenCalledTimes(1);
	});

	it("under the console's real browser client, the refusal still costs exactly one browser read", async () => {
		const state = streamPlanHistory(() => Promise.reject(refused("FORBIDDEN")));
		reads.planHistory.mockRejectedValue(refused("FORBIDDEN"));
		renderStreamed(<PlanHistoryTimeline />, state, getQueryClient("streamed-sections-test"));

		expect(await screen.findByText("Billing admins only", undefined, { timeout: 4000 })).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load plan history")).not.toBeInTheDocument();
		expect(reads.planHistory).toHaveBeenCalledTimes(1);
	});

	it("the keyset form follows the rule: a streamed refusal of the ledger renders as the refusal", async () => {
		const server = serverClient();
		void server.prefetchInfiniteQuery(
			fakeOrpc.billing.transactions.infiniteOptions({
				input: (cursor: string | null) => (cursor === null ? {} : { cursor }),
				initialPageParam: null,
				getNextPageParam: () => null,
				queryFn: () => Promise.reject(refused("FORBIDDEN")),
			}),
		);
		reads.transactions.mockRejectedValue(refused("FORBIDDEN"));
		renderStreamed(<TransactionsTable />, dehydrateStreamed(server), browserClient());

		expect(await screen.findByText("Billing admins only")).toBeInTheDocument();
		expect(reads.transactions).toHaveBeenCalledTimes(1);
	});

	it("a browser read that fails again is final: the section's error, and no third read", async () => {
		const state = streamPlanHistory(() => Promise.reject(failed()));
		reads.planHistory.mockRejectedValue(new TypeError("Failed to fetch"));
		renderStreamed(<PlanHistoryTimeline />, state, browserClient());

		expect(await screen.findByText("Couldn't load plan history")).toBeInTheDocument();
		// The section's own `retry` (once, for a real failure) is the only further read.
		await waitFor(() => expect(reads.planHistory).toHaveBeenCalledTimes(2));
		expect(reads.planHistory).toHaveBeenCalledTimes(2);
	});
});
