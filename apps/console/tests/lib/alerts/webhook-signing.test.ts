// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	generateSigningSecret,
	ROTATION_OVERLAP_MS,
	rotateKeys,
	signatureHeaders,
	withinOverlap,
} from "@/lib/alerts/webhook-signing";

const NOW = new Date("2026-12-26T12:00:00Z");
const TS = Math.floor(NOW.getTime() / 1000);

/**
 * An independent Standard Webhooks verifier — what a receiver's library computes: the HMAC key is the
 * base64-decoded secret after its prefix, over "<id>.<timestamp>.<body>".
 */
function expected(secret: string, id: string, ts: number, body: string): string {
	const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
	return `v1,${createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")}`;
}

describe("Standard Webhooks signing", () => {
	it("generates a prefixed secret of 32 random bytes", () => {
		const a = generateSigningSecret();
		expect(a.startsWith("whsec_")).toBe(true);
		expect(Buffer.from(a.slice(6), "base64")).toHaveLength(32);
		expect(generateSigningSecret()).not.toBe(a);
	});

	it("signs id, timestamp and body, and sends no legacy header for a generated secret", () => {
		const secret = generateSigningSecret();
		const h = signatureHeaders({ signingSecret: secret }, "d-1", '{"a":1}', NOW);
		expect(h["webhook-id"]).toBe("d-1");
		expect(h["webhook-timestamp"]).toBe(String(TS));
		expect(h["webhook-signature"]).toBe(expected(secret, "d-1", TS, '{"a":1}'));
		expect(h["X-Alethia-Signature"]).toBeUndefined();
	});

	it("keeps the legacy header, unchanged, for a destination with an owner-typed secret", () => {
		const h = signatureHeaders({ signingSecret: "typed-by-owner" }, "d-1", "{}", NOW);
		expect(h["X-Alethia-Signature"]).toBe(
			`sha256=${createHmac("sha256", "typed-by-owner").update("{}").digest("hex")}`,
		);
		expect(h["webhook-signature"]).toBeUndefined();
		expect(h["webhook-id"]).toBe("d-1");
	});

	it("sends only the id and timestamp when the destination has no secret", () => {
		const h = signatureHeaders({}, "d-1", "{}", NOW);
		expect(Object.keys(h).sort()).toEqual(["webhook-id", "webhook-timestamp"]);
	});

	it("signs with the previous secret beside the new one for the overlap, then stops", () => {
		const old = generateSigningSecret();
		const { keys, secret } = rotateKeys({ signingSecret: old }, NOW);
		const inside = signatureHeaders(keys, "d-2", "{}", new Date(NOW.getTime() + ROTATION_OVERLAP_MS - 1000));
		const ts = Number(inside["webhook-timestamp"]);
		expect(inside["webhook-signature"]?.split(" ")).toEqual([
			expected(secret, "d-2", ts, "{}"),
			expected(old, "d-2", ts, "{}"),
		]);
		const after = signatureHeaders(keys, "d-2", "{}", new Date(NOW.getTime() + ROTATION_OVERLAP_MS + 1000));
		expect(after["webhook-signature"]?.split(" ")).toHaveLength(1);
	});

	it("moves a legacy destination onto Standard Webhooks at rotation, keeping the legacy header for the overlap", () => {
		const { keys, secret } = rotateKeys({ signingSecret: "typed-by-owner" }, NOW);
		const inside = signatureHeaders(keys, "d-3", "{}", NOW);
		expect(inside["webhook-signature"]).toBe(expected(secret, "d-3", TS, "{}"));
		expect(inside["X-Alethia-Signature"]).toMatch(/^sha256=/);
		const after = signatureHeaders(keys, "d-3", "{}", new Date(NOW.getTime() + ROTATION_OVERLAP_MS + 1000));
		expect(after["X-Alethia-Signature"]).toBeUndefined();
	});
});

describe("the rotation window", () => {
	const rotatedAt = new Date("2026-12-26T12:00:00Z").toISOString();

	it("signs with both secrets until the recorded end of the chosen window, then with the new one alone", () => {
		const keys = {
			signingSecret: generateSigningSecret(),
			signingSecretPrev: generateSigningSecret(),
			signingSecretRotatedAt: rotatedAt,
			overlapUntil: "2026-12-26T13:00:00.000Z",
		};
		const inside = signatureHeaders(keys, "d", "{}", new Date("2026-12-26T12:59:59Z"));
		expect(inside["webhook-signature"]?.split(" ")).toHaveLength(2);
		const after = signatureHeaders(keys, "d", "{}", new Date("2026-12-26T13:00:00Z"));
		expect(after["webhook-signature"]?.split(" ")).toHaveLength(1);
	});

	it("a recorded end beats the 24-hour fallback, in both directions", () => {
		const base = { signingSecretRotatedAt: rotatedAt };
		const sixDaysOn = new Date(Date.parse(rotatedAt) + 6 * ROTATION_OVERLAP_MS);
		expect(withinOverlap({ ...base, overlapUntil: new Date(Date.parse(rotatedAt) + 7 * ROTATION_OVERLAP_MS).toISOString() }, sixDaysOn)).toBe(true);
		expect(withinOverlap(base, sixDaysOn)).toBe(false);
		expect(withinOverlap({ ...base, overlapUntil: "2026-12-26T12:30:00.000Z" }, new Date("2026-12-26T13:00:00Z"))).toBe(false);
	});

	it("falls back to 24 hours for a rotation that recorded no window, and is closed for an unreadable end", () => {
		expect(withinOverlap({ signingSecretRotatedAt: rotatedAt }, new Date("2026-12-27T11:59:59Z"))).toBe(true);
		expect(withinOverlap({ signingSecretRotatedAt: rotatedAt }, new Date("2026-12-27T12:00:00Z"))).toBe(false);
		expect(withinOverlap({ signingSecretRotatedAt: rotatedAt, overlapUntil: "not a date" }, new Date(rotatedAt))).toBe(false);
	});
});
