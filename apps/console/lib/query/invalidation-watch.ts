// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// A WAKE ENTRY: how a reader that is not a query hears the org's change stream (lib/realtime/README.md,
// rules 1 and 3).
//
// A hint invalidates the query keys its topic lists in `TOPIC_KEYS` (lib/query/topics.ts). Some
// readers cannot be a query under such a key: the drafts store feeds `listDrafts` into a reducer, and
// the conversation's "Being answered" wait re-reads a thread and then loads it into `useChat`. Each
// gets a Query entry with NO fetcher under a key its topic lists, and this module turns "that entry
// was invalidated" into a callback. The one sanctioned fallback poll and a resync invalidate the same
// entry, so a reader still hears about changes while the stream is down or after it reconnects.
//
// Two things make the entry work, both handled here:
//   · it is KEPT: an observer holds it, so it is never garbage-collected while the watch lives (an
//     invalidation of a key with no entry in the cache reaches nothing);
//   · it is RE-ARMED before the callback runs. A query that is already invalidated is not invalidated
//     again, so without the write that clears the flag every hint after the first would be silent. The
//     write comes first, so a hint that lands while the reader is still reading is heard as another
//     callback, never lost.
//
// `components/clusters/kubeconfig-download/mint-wait.ts` is the same shape for a one-shot wait.

import { QueryObserver, type QueryClient, type QueryKey, hashKey, skipToken } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { useEffect, useEffectEvent } from "react";
import { getQueryClient } from "@/lib/query/client";
import { tenantSegment } from "@/lib/rpc/client";

/**
 * Watches the wake entry at `key` in `queryClient` and calls `onInvalidate` once per invalidation of
 * it. Returns the unsubscribe, which also releases the entry.
 */
export function watchInvalidation(queryClient: QueryClient, key: QueryKey, onInvalidate: () => void): () => void {
	const hash = hashKey(key);
	let armed = 0;
	const observer = new QueryObserver<number>(queryClient, { queryKey: key, queryFn: skipToken });
	const release = observer.subscribe(() => undefined);
	/** Clears the entry's invalidated flag, so the next invalidation is announced again. */
	const arm = (): void => {
		armed += 1;
		queryClient.setQueryData<number>(key, armed);
	};
	arm();
	let live = true;
	const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
		if (!live || event.type !== "updated" || event.action.type !== "invalidate") return;
		if (hashKey(event.query.queryKey) !== hash) return;
		arm();
		onInvalidate();
	});
	return () => {
		live = false;
		unsubscribe();
		release();
	};
}

/**
 * {@link watchInvalidation} for a component: watches `key` in the org's QueryClient — the one the
 * change stream invalidates (`components/shell/realtime-mount.tsx`, keyed on the same address
 * segment) — while `enabled`, and calls the LATEST `onInvalidate` on each invalidation. `key` is a
 * module constant (a new array each render would re-subscribe every render).
 */
export function useInvalidationWatch(key: QueryKey, onInvalidate: () => void, enabled: boolean): void {
	const tenant = tenantSegment(usePathname());
	const wake = useEffectEvent(onInvalidate);
	useEffect(() => {
		if (!enabled) return;
		return watchInvalidation(getQueryClient(tenant), key, () => wake());
	}, [enabled, tenant, key]);
}

/**
 * {@link useInvalidationWatch} for a widely shared component that does not otherwise read the router
 * (the repository picker, #8688): the org segment is read from `window.location` when the watch
 * starts rather than from `usePathname()`, so the component keeps rendering where no App Router
 * context exists. A component that stays mounted across a move to another org keeps watching the org
 * it started in until `enabled` changes; one that must follow such a move uses
 * {@link useInvalidationWatch}.
 */
export function useInvalidationWatchAtLocation(key: QueryKey, onInvalidate: () => void, enabled: boolean): void {
	const wake = useEffectEvent(onInvalidate);
	useEffect(() => {
		if (!enabled) return;
		return watchInvalidation(getQueryClient(tenantSegment(window.location.pathname)), key, () => wake());
	}, [enabled, key]);
}
