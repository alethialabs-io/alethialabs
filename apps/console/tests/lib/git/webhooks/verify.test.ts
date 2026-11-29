// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G2: a GitHub delivery is verified over its RAW bytes before anything reads it, and the tenant
// key (the installation id) comes from inside the verified body only.

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyGitHubWebhook } from "@/lib/git/webhooks/verify";

const SECRET = "whsec-test";

/** The `X-Hub-Signature-256` value GitHub would send for `body` under `secret`. */
function sign(body: Uint8Array, secret = SECRET): string {
	return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** A delivery's input: the body bytes and its headers. */
function delivery(body: string, headers: Record<string, string | undefined>) {
	const rawBody = new TextEncoder().encode(body);
	const h = new Headers();
	for (const [k, v] of Object.entries(headers)) if (v !== undefined) h.set(k, v);
	return { rawBody, headers: h };
}

const BODY = JSON.stringify({ action: "opened", installation: { id: 42 }, repository: { id: 7 } });

/** A correctly signed delivery of `body`, with the delivery id and event headers. */
function signed(body = BODY, extra: Record<string, string | undefined> = {}) {
	return delivery(body, {
		"x-hub-signature-256": sign(new TextEncoder().encode(body)),
		"x-github-delivery": "d-1",
		"x-github-event": "pull_request",
		...extra,
	});
}

describe("verifyGitHubWebhook", () => {
	it("accepts a correctly signed delivery and reads the installation id from the body", () => {
		const result = verifyGitHubWebhook(signed(), SECRET);
		expect(result).toEqual({
			ok: true,
			delivery: {
				provider: "github",
				deliveryId: "d-1",
				event: "pull_request",
				action: "opened",
				installationId: "42",
				payload: { action: "opened", installation: { id: 42 }, repository: { id: 7 } },
			},
		});
	});

	it("refuses a delivery with no signature", () => {
		expect(verifyGitHubWebhook(signed(BODY, { "x-hub-signature-256": undefined }), SECRET)).toEqual({
			ok: false,
			reason: "missing_signature",
		});
	});

	it("refuses a signature made with another secret", () => {
		const body = new TextEncoder().encode(BODY);
		const input = signed(BODY, { "x-hub-signature-256": sign(body, "other") });
		expect(verifyGitHubWebhook(input, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
	});

	it("refuses a body changed after signing, even by one byte", () => {
		const input = signed();
		const tampered = { ...input, rawBody: new TextEncoder().encode(BODY.replace("42", "43")) };
		expect(verifyGitHubWebhook(tampered, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
	});

	it("refuses the SHA-1 header shape and a truncated digest", () => {
		const sig = sign(new TextEncoder().encode(BODY));
		expect(verifyGitHubWebhook(signed(BODY, { "x-hub-signature-256": `sha1=${sig.slice(7)}` }), SECRET).ok).toBe(false);
		expect(verifyGitHubWebhook(signed(BODY, { "x-hub-signature-256": sig.slice(0, -2) }), SECRET).ok).toBe(false);
	});

	it("verifies nothing under an empty secret", () => {
		const body = new TextEncoder().encode(BODY);
		const input = signed(BODY, { "x-hub-signature-256": sign(body, "") });
		expect(verifyGitHubWebhook(input, "")).toEqual({ ok: false, reason: "bad_signature" });
	});

	it("refuses a signed delivery with no delivery id or no event", () => {
		expect(verifyGitHubWebhook(signed(BODY, { "x-github-delivery": undefined }), SECRET)).toEqual({
			ok: false,
			reason: "missing_delivery_id",
		});
		expect(verifyGitHubWebhook(signed(BODY, { "x-github-event": undefined }), SECRET)).toEqual({
			ok: false,
			reason: "missing_event",
		});
	});

	it("refuses a signed body that is not a JSON object", () => {
		expect(verifyGitHubWebhook(signed("not json"), SECRET)).toEqual({ ok: false, reason: "malformed_payload" });
		expect(verifyGitHubWebhook(signed("[1,2]"), SECRET)).toEqual({ ok: false, reason: "malformed_payload" });
	});

	it("reads no installation id or action when the event carries none", () => {
		const result = verifyGitHubWebhook(signed(JSON.stringify({ zen: "hi", hook_id: 1 }), { "x-github-event": "ping" }), SECRET);
		expect(result).toMatchObject({ ok: true, delivery: { event: "ping", action: null, installationId: null } });
	});

	it("ignores an installation id that is not a positive integer", () => {
		const result = verifyGitHubWebhook(signed(JSON.stringify({ installation: { id: "42" } })), SECRET);
		expect(result).toMatchObject({ ok: true, delivery: { installationId: null } });
	});
});
