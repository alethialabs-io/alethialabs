// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #7005 / #7006: the wake entries. A `turns` or `drafts` hint on the org's change stream goes through
// the REAL coalescer and the REAL `TOPIC_KEYS` into a real QueryClient, and reaches the reader that
// watches its wake entry — once per hint window, every time (the entry is re-armed), never for another
// topic, and never after the watch is released.

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { watchInvalidation } from "@/lib/query/invalidation-watch";
import { ELENCH_DRAFTS_WAKE_KEY, ELENCH_TURN_WAKE_KEY, TOPIC_KEYS } from "@/lib/query/topics";
import { createCoalescer, HINT_JITTER_MS, HINT_WINDOW_MS } from "@/lib/realtime/client/coalescer";

/** A window long enough for any jittered hint flush. */
const FLUSH_MS = HINT_WINDOW_MS + HINT_JITTER_MS;

/** A coalescer over `client`, as the change stream builds one. */
function stream(client: QueryClient, visible = true) {
	return createCoalescer({ queryClient: client, topicKeys: TOPIC_KEYS, isVisible: () => visible });
}

describe("watchInvalidation over the change stream", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("a `turns` hint wakes the turn wait, and every later hint wakes it again", async () => {
		const client = new QueryClient();
		const wake = vi.fn();
		const off = watchInvalidation(client, ELENCH_TURN_WAKE_KEY, wake);
		const co = stream(client);
		co.hint({ t: "turns", id: "77777777-7777-4777-8777-777777777777" });
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		expect(wake).toHaveBeenCalledTimes(1);
		co.hint({ t: "turns" });
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		expect(wake).toHaveBeenCalledTimes(2);
		off();
		co.dispose();
	});

	it("a `drafts` hint wakes the drafts store's watch, and only it", async () => {
		const client = new QueryClient();
		const drafts = vi.fn();
		const turns = vi.fn();
		const offDrafts = watchInvalidation(client, ELENCH_DRAFTS_WAKE_KEY, drafts);
		const offTurns = watchInvalidation(client, ELENCH_TURN_WAKE_KEY, turns);
		const co = stream(client);
		co.hint({ t: "drafts" });
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		expect(drafts).toHaveBeenCalledTimes(1);
		expect(turns).not.toHaveBeenCalled();
		co.hint({ t: "jobs" });
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		expect(drafts).toHaveBeenCalledTimes(1);
		offDrafts();
		offTurns();
		co.dispose();
	});

	it("a hidden tab is woken too (the coalescer marks stale there and refetches nothing)", async () => {
		const client = new QueryClient();
		const wake = vi.fn();
		const off = watchInvalidation(client, ELENCH_DRAFTS_WAKE_KEY, wake);
		const co = stream(client, false);
		co.hint({ t: "drafts" });
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		expect(wake).toHaveBeenCalledTimes(1);
		off();
		co.dispose();
	});

	it("a resync and the fallback poll's refresh wake it as well: a hint missed while the stream was down is not lost", async () => {
		const client = new QueryClient();
		const wake = vi.fn();
		const off = watchInvalidation(client, ELENCH_TURN_WAKE_KEY, wake);
		const co = stream(client);
		co.resync();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(wake).toHaveBeenCalledTimes(1);
		co.refreshAll();
		await vi.advanceTimersByTimeAsync(0);
		expect(wake).toHaveBeenCalledTimes(2);
		off();
		co.dispose();
	});

	it("keeps its entry alive past the cache's garbage collection, and lets it go when released", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { gcTime: 1_000 } } });
		const wake = vi.fn();
		const off = watchInvalidation(client, ELENCH_DRAFTS_WAKE_KEY, wake);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(client.getQueryCache().find({ queryKey: ELENCH_DRAFTS_WAKE_KEY })).toBeDefined();
		off();
		const co = stream(client);
		co.hint({ t: "drafts" });
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		expect(wake).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(client.getQueryCache().find({ queryKey: ELENCH_DRAFTS_WAKE_KEY })).toBeUndefined();
		co.dispose();
	});

	it("a wake entry has no fetcher: an invalidation reads nothing from the server", async () => {
		const client = new QueryClient();
		const off = watchInvalidation(client, ELENCH_TURN_WAKE_KEY, () => undefined);
		await client.invalidateQueries({ queryKey: [...ELENCH_TURN_WAKE_KEY], refetchType: "active" });
		expect(client.getQueryState(ELENCH_TURN_WAKE_KEY)?.fetchStatus).toBe("idle");
		off();
	});
});
