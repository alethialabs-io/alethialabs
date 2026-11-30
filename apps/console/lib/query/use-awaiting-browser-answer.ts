"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A streamed server error is never a section's final answer (#7756). See README.md, "Streaming page
// sections".
//
// A page that streams its sections starts their prefetches with `void` and dehydrates them while
// they are still pending. When such a prefetch fails, its error crosses the RSC boundary and loses
// its class on the way: in production TanStack replaces it with `Error("redacted")`, and even in
// development it arrives as a plain `Error`, never as the read router's typed `ORPCError`. The
// section cannot tell a refusal from a failure by that error, so it must not render it. It asks
// once more from the browser instead, where oRPC's client error path keeps the typed refusal, and
// renders that answer.

import { useEffect } from "react";
import { isReadRouterAnswer } from "@/lib/rpc/refusal";

/**
 * The slice of a TanStack query result the rule reads. `useQuery` and `useInfiniteQuery` results
 * satisfy it as they are; `useKeysetList` exposes it on `list.query`.
 */
export interface SectionRead {
	isError: boolean;
	isFetching: boolean;
	data?: unknown;
	error: unknown;
	/** How many times the query has settled in `error` — the rule asks again only after the first. */
	errorUpdateCount: number;
	refetch: () => unknown;
}

/**
 * Whether `read` holds an error that is not yet an answer: the query has never held data and its
 * first error did not come from the read router (a streamed server error, or a transport failure).
 * Such an error is asked once more; while that read is pending, or about to start, this is true.
 */
function awaitsBrowserAnswer(read: SectionRead): boolean {
	return (
		read.isError &&
		read.data === undefined &&
		read.errorUpdateCount <= 1 &&
		!isReadRouterAnswer(read.error)
	);
}

/**
 * Applies the console's rule for streamed sections to one read, and returns `true` while the
 * section must keep showing its skeleton rather than its error. The re-read happens at most once per
 * query: the second error is the final one, typed or not, so a browser that is offline still ends
 * on the section's error with a retry rather than asking forever. A typed answer (a refusal, a 500
 * from the router) is final the first time and is never asked again here.
 */
export function useAwaitingBrowserAnswer(read: SectionRead): boolean {
	const awaiting = awaitsBrowserAnswer(read);
	const { isFetching, refetch } = read;
	useEffect(() => {
		if (awaiting && !isFetching) void refetch();
	}, [awaiting, isFetching, refetch]);
	return awaiting;
}
