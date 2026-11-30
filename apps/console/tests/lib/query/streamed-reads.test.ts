// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// A streamed read that fails on the server must not reach the RSC payload as a rejected promise
// (#8281). React's Flight server reports every promise in the payload that rejects to the request's
// `onError` — handled or not — and Next logs it through `onRequestError` as `uncaught request
// error`. So what is locked here is the property Flight reads: no promise in the state
// `dehydrateStreamed` produces ever rejects, and nothing on the way leaves an unhandled rejection.
// The control case shows TanStack's own `dehydrate` does hand over a rejecting promise, so the
// assertions can tell the two apart.
//
// The browser half is locked too: `restoreStreamedState` turns the failure back into a rejection,
// so `hydrate` settles the query in `error` with an error that is not the read router's — which is
// what makes the section ask once more from the browser (`useAwaitingBrowserAnswer`).

import { ORPCError } from "@orpc/client";
import { QueryClient, dehydrate, hydrate, type DehydratedState } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isReadRouterAnswer } from "@/lib/rpc/refusal";
import {
	STREAMED_READ_FAILED,
	dehydrateStreamed,
	isStreamedReadFailure,
	restoreStreamedState,
} from "@/lib/query/streamed-reads";

/** The server's request-scoped client: no retry, pending queries dehydrate (as `lib/query/client.ts`). */
function serverClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			dehydrate: { shouldDehydrateQuery: (query) => query.state.status === "pending" },
		},
	});
}

/** Starts one read with `void` that the server refuses, and one that succeeds, as the billing page does. */
function startReads(client: QueryClient): void {
	void client.prefetchQuery({
		queryKey: ["billing", "planHistory"],
		queryFn: () => Promise.reject(new ORPCError("FORBIDDEN")),
	});
	void client.prefetchInfiniteQuery({
		queryKey: ["billing", "transactions"],
		queryFn: () => Promise.reject(new Error("stripe customer not found")),
		initialPageParam: null,
		getNextPageParam: () => null,
	});
	void client.prefetchQuery({ queryKey: ["billing", "invoices"], queryFn: async () => ["inv_1"] });
}

/** How each promise in `state` settled, in the order of its queries. */
async function settlements(state: DehydratedState): Promise<PromiseSettledResult<unknown>[]> {
	return Promise.allSettled(state.queries.map((query) => query.promise ?? Promise.resolve(undefined)));
}

/** Lets every pending promise callback and timer of the current turn run. */
async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
	await new Promise((resolve) => setTimeout(resolve, 0));
}

const unhandled: unknown[] = [];
/** Records a rejection Node reports as unhandled. */
function onUnhandled(reason: unknown): void {
	unhandled.push(reason);
}

beforeEach(() => {
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
	// TanStack logs the original error of a streamed rejection outside production before redacting it.
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	process.off("unhandledRejection", onUnhandled);
	vi.restoreAllMocks();
});

describe("dehydrateStreamed (#8281)", () => {
	it("control: TanStack's own dehydrate hands over a promise that rejects for a failed streamed read", async () => {
		const client = serverClient();
		startReads(client);
		const results = await settlements(dehydrate(client));
		expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
	});

	it("no promise it hands over rejects: a failure resolves to the marker, data to the data", async () => {
		const client = serverClient();
		startReads(client);
		const state = dehydrateStreamed(client);
		expect(state.queries).toHaveLength(3);

		const results = await settlements(state);
		expect(results.every((r) => r.status === "fulfilled")).toBe(true);
		const values = results.map((r) => (r.status === "fulfilled" ? r.value : "rejected"));
		expect(values[0]).toEqual(STREAMED_READ_FAILED);
		expect(values[1]).toEqual(STREAMED_READ_FAILED);
		expect(values[2]).toEqual(["inv_1"]);

		await flush();
		expect(unhandled).toEqual([]);
	});

	it("leaves a query that is not pending as dehydrate leaves it", async () => {
		const client = new QueryClient();
		await client.prefetchQuery({ queryKey: ["billing", "summary"], queryFn: async () => ({ hosted: true }) });
		expect(dehydrateStreamed(client).queries).toEqual(
			dehydrate(client).queries.map((q) => ({ ...q, dehydratedAt: expect.any(Number) })),
		);
	});

	it("the marker survives a JSON round trip, as it crosses the RSC boundary", () => {
		expect(isStreamedReadFailure(JSON.parse(JSON.stringify(STREAMED_READ_FAILED)))).toBe(true);
		expect(isStreamedReadFailure({ hosted: true })).toBe(false);
		expect(isStreamedReadFailure(null)).toBe(false);
		expect(isStreamedReadFailure([])).toBe(false);
	});
});

describe("restoreStreamedState (#8281)", () => {
	it("a failed streamed read hydrates in error, with an error that is not the read router's", async () => {
		const server = serverClient();
		startReads(server);
		const state = dehydrateStreamed(server);

		const browser = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		hydrate(browser, restoreStreamedState(state));
		await flush();

		const planHistory = browser.getQueryState(["billing", "planHistory"]);
		expect(planHistory?.status).toBe("error");
		expect(planHistory?.data).toBeUndefined();
		expect(isReadRouterAnswer(planHistory?.error)).toBe(false);
		expect(browser.getQueryState(["billing", "transactions"])?.status).toBe("error");
		expect(browser.getQueryState(["billing", "invoices"])).toMatchObject({
			status: "success",
			data: ["inv_1"],
		});
		expect(unhandled).toEqual([]);
	});

	it("a promise already resolved with data is handed to hydrate as it is, so hydrate reads it synchronously", () => {
		const data = ["inv_1"];
		// A thenable that answers synchronously, as React's client does for a resolved streamed chunk.
		const resolved: Promise<unknown> = Object.assign(Promise.resolve(data), {
			then(onFulfilled?: (value: unknown) => unknown) {
				onFulfilled?.(data);
				return Promise.resolve(data);
			},
		});
		const server = serverClient();
		void server.prefetchQuery({ queryKey: ["billing", "invoices"], queryFn: async () => data });
		const streamed = dehydrateStreamed(server);
		const state: DehydratedState = {
			...streamed,
			queries: streamed.queries.map((query) => ({ ...query, promise: resolved })),
		};
		expect(restoreStreamedState(state).queries[0]?.promise).toBe(resolved);
	});

	it("a state without streamed reads comes back unchanged", () => {
		const state: DehydratedState = { mutations: [], queries: [] };
		expect(restoreStreamedState(state)).toBe(state);
	});
});
