// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/connectors/pair` (lib/connectors/pairing-redeem.ts): the unauthenticated redeem a setup
// script calls. The database half (single use, expiry, org and cloud binding, RLS) is
// tests/integration/connector-pairings.test.ts; this pins the transport: the flag, the limits, the
// one generic refusal, and that the code never reaches a log line or a rate-limit key.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REDEEMED = { pairingId: "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10", orgId: "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b", userId: "1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d" };
type Redeemed = typeof REDEEMED | null;
const redeemPairing = vi.fn(async (_submission: unknown): Promise<Redeemed> => REDEEMED);
const recordPairingRedeemed = vi.fn((..._args: unknown[]) => undefined);
const checkRateLimit = vi.fn(async (_key: string, _limit: number, _windowMs: number) => ({ ok: true, remaining: 1 }));
const logged: unknown[] = [];

vi.mock("@/lib/connectors/pairing-server", async () => {
	const { createHash } = await import("node:crypto");
	return {
		isConnectorPairingEnabled: () => process.env.ALETHIA_CONNECTOR_PAIRING_ENABLED === "true",
		hashPairingCode: (code: string) => createHash("sha256").update(code).digest("hex"),
		redeemPairing: (submission: unknown) => redeemPairing(submission),
	};
});
vi.mock("@/lib/connectors/pairing-audit", () => ({
	recordPairingRedeemed: (...args: unknown[]) => recordPairingRedeemed(...args),
}));
vi.mock("@/lib/rate-limit", () => ({
	checkRateLimit: (key: string, limit: number, windowMs: number) => checkRateLimit(key, limit, windowMs),
}));
vi.mock("@/lib/auth/trusted-ip", () => ({
	trustedClientIp: (headers: Headers) => headers.get("x-test-ip"),
}));
vi.mock("@/lib/observability/log", () => {
	const record = (...args: unknown[]) => {
		logged.push(args);
	};
	const child = { info: record, warn: record, error: record };
	return { log: { child: () => child } };
});

const { handlePairingRedeem, pairingSourceKey, PAIR_REFUSED_MESSAGE, PAIR_MAX_BODY_BYTES } = await import("@/lib/connectors/pairing-redeem");

const CODE = `alethia_pair_${"Q".repeat(32)}`;
const ORG = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const BODY = { code: CODE, org: ORG, values: { cloud: "aws", roleArn: "arn:aws:iam::123456789012:role/AlethiaProvisionerRole" } };

/** A redeem request with `body` as JSON. */
function post(body: unknown, ip = "203.0.113.7"): Request {
	return new Request("https://console.test/api/connectors/pair", {
		method: "POST",
		headers: { "content-type": "application/json", "x-test-ip": ip },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

beforeEach(() => {
	process.env.ALETHIA_CONNECTOR_PAIRING_ENABLED = "true";
	redeemPairing.mockClear();
	redeemPairing.mockResolvedValue(REDEEMED);
	recordPairingRedeemed.mockClear();
	checkRateLimit.mockClear();
	checkRateLimit.mockResolvedValue({ ok: true, remaining: 1 });
	logged.length = 0;
});

afterEach(() => {
	delete process.env.ALETHIA_CONNECTOR_PAIRING_ENABLED;
});

describe("POST /api/connectors/pair", () => {
	it("is not there while pairing is off", async () => {
		delete process.env.ALETHIA_CONNECTOR_PAIRING_ENABLED;
		const res = await handlePairingRedeem(post(BODY));
		expect(res.status).toBe(404);
		expect(redeemPairing).not.toHaveBeenCalled();
		expect(checkRateLimit).not.toHaveBeenCalled();
	});

	it("hands a well-formed submission to the redeem and answers ok", async () => {
		const res = await handlePairingRedeem(post(BODY));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(redeemPairing).toHaveBeenCalledWith(BODY);
		// The Activity record names the minter, the pairing, the delivered ids and the client address
		// (the audit module keeps only its class) — and is handed nothing that carries the code.
		expect(recordPairingRedeemed).toHaveBeenCalledWith(
			{ userId: REDEEMED.userId, orgId: REDEEMED.orgId },
			REDEEMED.pairingId,
			BODY.values,
			"203.0.113.7",
		);
		expect(JSON.stringify(recordPairingRedeemed.mock.calls)).not.toContain(CODE);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	it("gives every refused code the same answer, whatever the reason", async () => {
		redeemPairing.mockResolvedValue(null);
		const unknown = await handlePairingRedeem(post(BODY));
		const malformed = await handlePairingRedeem(post({ ...BODY, code: "alethia_pair_short" }));
		const badIds = await handlePairingRedeem(post({ ...BODY, values: { cloud: "aws", roleArn: "nope" } }));
		const notJson = await handlePairingRedeem(post("{"));
		for (const res of [unknown, malformed, badIds, notJson]) {
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: PAIR_REFUSED_MESSAGE });
		}
		// A refused code records nothing: there is no pairing to name.
		expect(recordPairingRedeemed).not.toHaveBeenCalled();
	});

	it("stops one source at its limit before reading the body", async () => {
		checkRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0 });
		const res = await handlePairingRedeem(post(BODY));
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).toBe("600");
		expect(redeemPairing).not.toHaveBeenCalled();
		expect(checkRateLimit.mock.calls[0]?.[0]).toBe("connector-pair:ip:v4:203.0.113.7");
	});

	it("stops one code at its limit, keyed on the code's hash", async () => {
		checkRateLimit.mockResolvedValueOnce({ ok: true, remaining: 1 }).mockResolvedValueOnce({ ok: false, remaining: 0 });
		const res = await handlePairingRedeem(post(BODY));
		expect(res.status).toBe(429);
		expect(redeemPairing).not.toHaveBeenCalled();
		const codeKey = checkRateLimit.mock.calls[1]?.[0] ?? "";
		expect(codeKey).toMatch(/^connector-pair:code:[0-9a-f]{64}$/);
		expect(codeKey).not.toContain(CODE);
	});

	it("refuses an oversized body", async () => {
		const res = await handlePairingRedeem(post({ ...BODY, pad: "x".repeat(PAIR_MAX_BODY_BYTES) }));
		expect(res.status).toBe(413);
		expect(redeemPairing).not.toHaveBeenCalled();
	});

	it("refuses an oversized streamed body, reading no further than the cap", async () => {
		let pulled = 0;
		const chunk = new TextEncoder().encode("x".repeat(1024));
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				if (pulled > 1000) controller.close();
				else controller.enqueue(chunk);
			},
		});
		// Node needs `duplex` for a streamed request body; the DOM's RequestInit does not name it.
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: { "content-type": "application/json", "x-test-ip": "203.0.113.7" },
			body: stream,
			duplex: "half",
		};
		const res = await handlePairingRedeem(new Request("https://console.test/api/connectors/pair", init));
		expect(res.status).toBe(413);
		expect(redeemPairing).not.toHaveBeenCalled();
		// It stopped at the cap (4 KiB = a handful of 1 KiB chunks), not at the 1 MB the sender offered.
		expect(pulled).toBeLessThan(20);
	});

	it("counts an IPv6 source per /64 and an IPv4 source per address", () => {
		expect(pairingSourceKey("2001:db8:1:2::a")).toBe(pairingSourceKey("2001:db8:1:2:ffff:1:2:3"));
		expect(pairingSourceKey("2001:db8:1:2::a")).not.toBe(pairingSourceKey("2001:db8:1:3::a"));
		expect(pairingSourceKey("::ffff:203.0.113.7")).toBe("connector-pair:ip:v4:203.0.113.7");
		expect(pairingSourceKey(null)).toBe("connector-pair:ip:unknown");
	});

	it("never logs the code, whatever happens", async () => {
		await handlePairingRedeem(post(BODY));
		redeemPairing.mockResolvedValue(null);
		await handlePairingRedeem(post(BODY));
		redeemPairing.mockRejectedValue(new Error(`boom ${CODE}`));
		const failed = await handlePairingRedeem(post(BODY));
		expect(failed.status).toBe(500);
		expect(JSON.stringify(logged)).not.toContain(CODE);
		expect(JSON.stringify(logged)).not.toContain(CODE.slice(13));
	});

	it("shares one larger bucket when the proxy gives no client IP", async () => {
		const res = await handlePairingRedeem(
			new Request("https://console.test/api/connectors/pair", { method: "POST", body: JSON.stringify(BODY) }),
		);
		expect(res.status).toBe(200);
		expect(checkRateLimit.mock.calls[0]?.[0]).toBe("connector-pair:ip:unknown");
	});
});
