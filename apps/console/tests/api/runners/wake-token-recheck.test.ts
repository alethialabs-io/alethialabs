// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The wake stream re-checks the runner's token on every heartbeat (app/api/runners/wake/route.ts).
// Mocked boundary: the token checks, the presence calls and the fan-outs. What it pins: while the
// token is still the runner's, a heartbeat pings and refreshes presence; once it is not, the stream
// closes at that heartbeat, refreshes nothing, and does NOT mark the runner lost (the runner may be
// connected again with its new token).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	executed: [] as string[],
	held: [] as boolean[],
	asked: [] as { runnerId: string; tokenHash: string }[],
}));

vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: async () => ({ runnerId: "runner-1", tokenHash: "hash-at-connect", operator: "self", error: null }),
	runnerTokenStillHeld: async (runnerId: string, tokenHash: string) => {
		h.asked.push({ runnerId, tokenHash });
		return h.held.shift() ?? true;
	},
}));
vi.mock("@/lib/realtime", () => ({
	getWakeTransport: () => ({ subscribe: () => () => {} }),
	getCancelTransport: () => ({ subscribe: () => () => {} }),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		execute: async (q: { queryChunks?: unknown[] }) => {
			h.executed.push(JSON.stringify(q.queryChunks ?? q));
			return [];
		},
	}),
}));

import { GET } from "@/app/api/runners/wake/route";

/** How many presence refreshes and lost marks the stream has issued. */
function calls(): { present: number; lost: number } {
	return {
		present: h.executed.filter((q) => q.includes("runner_present")).length,
		lost: h.executed.filter((q) => q.includes("runner_lost")).length,
	};
}

/** Lets the heartbeat's re-check (a resolved promise) and its follow-up run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
	h.executed = [];
	h.held = [];
	h.asked = [];
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("the wake stream re-checks the runner's token on every heartbeat", () => {
	it("keeps the stream while the token is held, and closes it — without marking the runner lost — once it is not", async () => {
		const res = await GET(new Request("https://example.test/api/runners/wake"));
		const body = res.body;
		if (!body) throw new Error("no stream");
		const reader = body.getReader();
		const decoder = new TextDecoder();

		// Connect: the backlog wake, and one presence refresh.
		expect(decoder.decode((await reader.read()).value)).toContain('"type":"wake"');
		expect(calls()).toEqual({ present: 1, lost: 0 });

		// Heartbeat 1: still held — a ping and a refresh, asked with the hash the stream opened with.
		h.held.push(true);
		await vi.advanceTimersByTimeAsync(10_000);
		await flush();
		expect(h.asked).toEqual([{ runnerId: "runner-1", tokenHash: "hash-at-connect" }]);
		expect(decoder.decode((await reader.read()).value)).toBe(":\n\n");
		expect(calls()).toEqual({ present: 2, lost: 0 });

		// Heartbeat 2: the token was rotated — the stream ends, nothing refreshed, nobody marked lost.
		h.held.push(false);
		await vi.advanceTimersByTimeAsync(10_000);
		await flush();
		expect((await reader.read()).done).toBe(true);
		expect(calls()).toEqual({ present: 2, lost: 0 });

		// And it asks no more: the heartbeat is gone with the stream.
		await vi.advanceTimersByTimeAsync(30_000);
		await flush();
		expect(h.asked).toHaveLength(2);
	});
});
