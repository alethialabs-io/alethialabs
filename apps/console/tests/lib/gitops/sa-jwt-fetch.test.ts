// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The GitOps key-set fetch's limits: redirects are refused (asked of safeFetch), the body is capped
// WHILE it streams (an oversized answer is cut off, not buffered whole), and a body that stalls is cut
// off by the deadline.

import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	safeFetch: vi.fn<(url: string, init?: RequestInit, options?: { refuseRedirects?: boolean }) => Promise<Response>>(),
}));
vi.mock("@/lib/net/ssrf-guard", () => ({ safeFetch: h.safeFetch }));

import { fetchIssuerJwks, readCappedText } from "@/lib/gitops/sa-jwt";

const ISSUER = "https://oidc.eks.eu-west-1.amazonaws.com/id/ABC123";
const KEYS = { keys: [{ kty: "RSA", kid: "k1", n: "abc", e: "AQAB" }] };

/** A JSON response. */
function json(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** A body that yields `chunks` of `size` bytes each, counting how many were pulled. */
function chunkedBody(size: number, chunks: number): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
	let n = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (n >= chunks) {
				controller.close();
				return;
			}
			n++;
			controller.enqueue(new Uint8Array(size).fill(0x20));
		},
	});
	return { stream, pulled: () => n };
}

afterEach(() => {
	h.safeFetch.mockReset();
	vi.useRealTimers();
});

describe("readCappedText", () => {
	it("returns the body under the cap", async () => {
		const text = await readCappedText(new Response("hello"), 64, new AbortController().signal);
		expect(text).toBe("hello");
	});

	it("stops reading as soon as the cap is passed", async () => {
		const body = chunkedBody(1024, 1000);
		const text = await readCappedText(new Response(body.stream), 4 * 1024, new AbortController().signal);
		expect(text).toBeNull();
		// Five 1 KiB chunks pass a 4 KiB cap; the other 995 are never pulled.
		expect(body.pulled()).toBeLessThan(10);
	});

	it("gives up when the signal fires mid-body", async () => {
		const controller = new AbortController();
		const stalled = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode("{"));
			},
		});
		const pending = readCappedText(new Response(stalled), 1024, controller.signal);
		controller.abort();
		await expect(pending).resolves.toBeNull();
	});
});

describe("fetchIssuerJwks", () => {
	it("asks safeFetch to refuse redirects on both requests and returns the keys", async () => {
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(json(KEYS));
		const keys = await fetchIssuerJwks(ISSUER);
		expect(keys?.keys[0]?.kid).toBe("k1");
		expect(h.safeFetch).toHaveBeenCalledTimes(2);
		for (const call of h.safeFetch.mock.calls) {
			expect(call[2]).toMatchObject({ refuseRedirects: true });
		}
	});

	it("returns null when the fetch refuses (a redirect, a private host)", async () => {
		h.safeFetch.mockRejectedValueOnce(new Error("Refusing to follow a redirect."));
		await expect(fetchIssuerJwks(ISSUER)).resolves.toBeNull();
	});

	it("returns null for a key set larger than the cap, without reading it all", async () => {
		const body = chunkedBody(16 * 1024, 64); // 1 MiB on offer
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(new Response(body.stream));
		await expect(fetchIssuerJwks(ISSUER)).resolves.toBeNull();
		expect(body.pulled()).toBeLessThan(10);
	});

	it("returns null when the key set stalls past the deadline", async () => {
		vi.useFakeTimers();
		const stalled = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode('{"keys":['));
			},
		});
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(new Response(stalled));
		const pending = fetchIssuerJwks(ISSUER);
		await vi.advanceTimersByTimeAsync(10_000);
		await expect(pending).resolves.toBeNull();
	});

	it("never fetches for an issuer outside the managed-cloud allowlist", async () => {
		await expect(fetchIssuerJwks("https://evil.example/issuer")).resolves.toBeNull();
		expect(h.safeFetch).not.toHaveBeenCalled();
	});
});
