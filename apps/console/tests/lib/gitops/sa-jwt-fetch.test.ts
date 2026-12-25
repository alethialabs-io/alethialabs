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

import { readCappedText, readIssuerJwks } from "@/lib/gitops/sa-jwt";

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

describe("readIssuerJwks limits", () => {
	it("asks safeFetch to refuse redirects on both requests and returns the keys", async () => {
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(json(KEYS));
		const read = await readIssuerJwks(ISSUER);
		expect(read).toMatchObject({ ok: true, jwks: { keys: [{ kid: "k1" }] } });
		expect(h.safeFetch).toHaveBeenCalledTimes(2);
		for (const call of h.safeFetch.mock.calls) {
			expect(call[2]).toMatchObject({ refuseRedirects: true });
		}
	});

	it("refuses when the fetch refuses (a redirect, a private host)", async () => {
		h.safeFetch.mockRejectedValueOnce(new Error("Refusing to follow a redirect."));
		await expect(readIssuerJwks(ISSUER)).resolves.toMatchObject({ ok: false });
	});

	it("refuses a key set larger than the cap, without reading it all", async () => {
		const body = chunkedBody(16 * 1024, 64); // 1 MiB on offer
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(new Response(body.stream));
		await expect(readIssuerJwks(ISSUER)).resolves.toMatchObject({ ok: false });
		expect(body.pulled()).toBeLessThan(10);
	});

	it("refuses when the key set stalls past the deadline", async () => {
		vi.useFakeTimers();
		const stalled = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode('{"keys":['));
			},
		});
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(new Response(stalled));
		const pending = readIssuerJwks(ISSUER);
		await vi.advanceTimersByTimeAsync(10_000);
		await expect(pending).resolves.toMatchObject({ ok: false, reason: "keys_unreadable" });
	});

	it("never fetches for an issuer outside the managed-cloud allowlist", async () => {
		await expect(readIssuerJwks("https://evil.example/issuer")).resolves.toEqual({ ok: false, reason: "not_managed" });
		expect(h.safeFetch).not.toHaveBeenCalled();
	});
});

// A failed re-read used to come back as a bare null, so a refresher refused for hours left no trace of
// which step failed (#10045). Each step now names itself.
describe("readIssuerJwks", () => {
	it("returns the keys", async () => {
		h.safeFetch
			.mockResolvedValueOnce(json({ jwks_uri: `${ISSUER}/keys` }))
			.mockResolvedValueOnce(json(KEYS));
		await expect(readIssuerJwks(ISSUER)).resolves.toMatchObject({ ok: true, jwks: { keys: [{ kid: "k1" }] } });
	});

	it.each([
		["the issuer is not a managed cloud's", "https://evil.example/issuer", [], { reason: "not_managed" }],
		["discovery is unreachable", ISSUER, [new Error("ECONNREFUSED")], { reason: "discovery_unreachable" }],
		["discovery answers 403", ISSUER, [new Response("no", { status: 403 })], { reason: "discovery_http", status: 403 }],
		["discovery is not JSON", ISSUER, [new Response("<html>")], { reason: "discovery_not_json" }],
		["discovery names no jwks_uri", ISSUER, [json({ issuer: ISSUER })], { reason: "discovery_invalid" }],
		["jwks_uri leaves the issuer's host", ISSUER, [json({ jwks_uri: "https://evil.example/keys" })], { reason: "jwks_uri_off_host" }],
		["the key set answers 500", ISSUER, [json({ jwks_uri: `${ISSUER}/keys` }), new Response("", { status: 500 })], { reason: "keys_http", status: 500 }],
		["the key set has a private member", ISSUER, [json({ jwks_uri: `${ISSUER}/keys` }), json({ keys: [{ ...KEYS.keys[0], d: "x" }] })], { reason: "keys_invalid" }],
	])("names the step when %s", async (_label, issuer, answers, expected) => {
		for (const a of answers) {
			if (a instanceof Error) h.safeFetch.mockRejectedValueOnce(a);
			else h.safeFetch.mockResolvedValueOnce(a);
		}
		await expect(readIssuerJwks(issuer)).resolves.toEqual({ ok: false, ...expected });
	});
});
