// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A streamed billing section HYDRATES WITHOUT A MISMATCH (#7756).
//
// The billing page starts each section's read with `void` and dehydrates it while still pending. The
// server renders the section while that read is pending — its skeleton. By the time the browser
// hydrates that HTML the read has usually resolved: TanStack's `hydrate` reads an already-resolved
// streamed promise synchronously (`tryResolveSync`), and a shell fetch can fill the same key first
// (#5786). Either way the browser's cache holds the data in the render that hydrates the skeleton.
// The release gate's qa leg failed deterministically on `/settings/billing` with React #418
// (`args[]=HTML`) from exactly this: the hydrating render drew the data where the server drew the
// skeleton.
//
// This renders the REAL section on the "server" with the read pending, then hydrates that HTML with
// a browser cache that already holds the answer, and asserts that React reported no recoverable
// (hydration) error and that the answer is on screen once hydration is done.
//
// Mutation check (done when this was written): making `useAwaitingBrowserAnswer` return only the
// re-read condition (dropping `!hydrated`) fails every case below with "Hydration failed".

import {
	dehydrate,
	HydrationBoundary,
	QueryClient,
	QueryClientProvider,
	type DehydratedState,
	type QueryKey,
} from "@tanstack/react-query";
import { act, type ReactElement, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanHistoryEntry } from "@/lib/rpc/procedures/billing";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
	usePathname: () => "/acme/~/settings/billing",
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("../billing-rpc-fake")).fakeOrpc }));

import { PlanHistoryTimeline } from "@/components/settings/billing/plan-history-timeline";
import { TransactionsTable } from "@/components/settings/billing/transactions-table";
import { fakeOrpc, resetReads } from "../billing-rpc-fake";

const ENTRY: PlanHistoryEntry = {
	when: "2026-06-01T00:00:00.000Z",
	title: "Upgraded to Team",
	detail: "Billed monthly",
	current: true,
};

/** The ledger's infinite key, as the page prefetches it and `useKeysetList` reads it. */
const TRANSACTIONS_OPTIONS = fakeOrpc.billing.transactions.infiniteOptions({
	input: (cursor: string | null) => (cursor === null ? {} : { cursor }),
	initialPageParam: null,
	getNextPageParam: () => null,
});

/** One streamed section: the section, its read's key, and the answer the browser already holds. */
interface Case {
	name: string;
	ui: ReactElement;
	key: QueryKey;
	answer: unknown;
	shows: string;
}

const CASES: Case[] = [
	{
		name: "Plan history",
		ui: <PlanHistoryTimeline />,
		key: fakeOrpc.billing.planHistory.queryKey(),
		answer: [ENTRY],
		shows: "Upgraded to Team",
	},
	{
		name: "Transaction history (keyset)",
		ui: <TransactionsTable />,
		key: TRANSACTIONS_OPTIONS.queryKey,
		answer: { pages: [{ rows: [], nextCursor: null, facets: null, universeEmpty: true }], pageParams: [null] },
		shows: "No transactions yet.",
	},
];

/** The server's streamed state: the section's read started with `void`, dehydrated while pending. */
function streamedPending(key: QueryKey): DehydratedState {
	const server = new QueryClient({
		defaultOptions: { dehydrate: { shouldDehydrateQuery: (query) => query.state.status === "pending" } },
	});
	void server.prefetchQuery({ queryKey: key, queryFn: () => new Promise<never>(() => {}) });
	return dehydrate(server);
}

/** `ui` under `client`, hydrated from the server's streamed `state`. */
function tree(ui: ReactElement, state: DehydratedState, client: QueryClient): ReactNode {
	return (
		<QueryClientProvider client={client}>
			<HydrationBoundary state={state}>{ui}</HydrationBoundary>
		</QueryClientProvider>
	);
}

/** A client that never asks again on its own, so the only data is what a test puts there. */
function quietClient(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
	resetReads();
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
});

describe("a streamed billing section hydrates the server's skeleton without a mismatch (#7756)", () => {
	it.each(CASES)("$name: the read resolved before hydration — no #418, then the answer", ({ ui, key, answer, shows }) => {
		const state = streamedPending(key);
		const serverHtml = renderToString(tree(ui, state, quietClient()));
		// The fixture is doing its job only if the server drew the section WITHOUT its answer.
		expect(serverHtml).not.toContain(shows);

		// The browser's cache already holds the answer when this section hydrates.
		const browser = quietClient();
		browser.setQueryData(key, answer);

		const host = document.createElement("div");
		container = host;
		host.innerHTML = serverHtml;
		document.body.appendChild(host);
		const recoverable: unknown[] = [];
		act(() => {
			root = hydrateRoot(host, tree(ui, state, browser), {
				onRecoverableError: (error) => recoverable.push(error),
			});
		});

		expect(recoverable.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
		// Past hydration the section shows its answer, a commit later.
		expect(host.textContent).toContain(shows);
	});
});
