// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Verifying a GitHub App webhook delivery (spec git-app-pr-loop.md §4.6, GIT-G2).
//
// THE SIGNATURE COMES FIRST. GitHub signs the exact request body with the App's webhook secret
// (HMAC-SHA256, hex, in `X-Hub-Signature-256` as `sha256=<hex>`). It is checked over the RAW bytes
// before anything parses them, and compared in constant time. Only a body whose signature matched
// is parsed, and only then are the delivery id, the event and the installation id read. The
// installation id is read from INSIDE the verified body, never from a header, because it is what the
// tenant is resolved from.
//
// The result is the host-neutral `WebhookVerification` of the GitProvider contract
// (lib/git/provider/git-provider.ts), so the route and the dispatcher speak that vocabulary.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { VerifyWebhookInput, WebhookVerification } from "@/lib/git/provider/git-provider";

/** The header GitHub carries the HMAC-SHA256 signature in. */
export const SIGNATURE_HEADER = "x-hub-signature-256";
/** The header carrying GitHub's id for the delivery, the same on a redelivery. */
export const DELIVERY_HEADER = "x-github-delivery";
/** The header naming the event (`pull_request`, `push`, `installation`, …). */
export const EVENT_HEADER = "x-github-event";

/** `sha256=` followed by 64 lower-case hex digits: the only signature shape GitHub sends. */
const SIGNATURE_SHAPE = /^sha256=([0-9a-f]{64})$/;

/** The longest delivery id or event name accepted; GitHub's are a UUID and a short word. */
const MAX_HEADER_VALUE = 200;

/** A header value, trimmed, or null when absent, blank or implausibly long. */
function headerValue(input: VerifyWebhookInput, name: string): string | null {
	const value = input.headers.get(name)?.trim();
	if (!value || value.length > MAX_HEADER_VALUE) return null;
	return value;
}

/** Whether `signature` is the HMAC-SHA256 of `body` under `secret`, compared in constant time. */
function signatureMatches(body: Uint8Array, signatureHex: string, secret: string): boolean {
	const expected = createHmac("sha256", secret).update(body).digest();
	const given = Buffer.from(signatureHex, "hex");
	return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The installation id inside a verified payload, as text, or null when the event names none. */
function installationIdOf(payload: object): string | null {
	if (!("installation" in payload)) return null;
	const installation = payload.installation;
	if (typeof installation !== "object" || installation === null || !("id" in installation)) return null;
	const id = installation.id;
	if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return String(id);
	return null;
}

/** The `action` of a verified payload, or null when the event has none (`push` has none). */
function actionOf(payload: object): string | null {
	if (!("action" in payload)) return null;
	return typeof payload.action === "string" && payload.action.length > 0 ? payload.action : null;
}

/**
 * Verifies one GitHub delivery against the App's webhook secret. Refuses, in this order: no
 * signature header, a signature that does not match the raw body, no delivery id, no event, a body
 * that is not a JSON object. A refusal is a value; this never throws for a bad delivery.
 *
 * An empty secret verifies nothing: every delivery is refused as `bad_signature`, because an HMAC
 * under an empty key is one anybody can compute.
 */
export function verifyGitHubWebhook(input: VerifyWebhookInput, secret: string): WebhookVerification {
	const signature = input.headers.get(SIGNATURE_HEADER)?.trim();
	if (!signature) return { ok: false, reason: "missing_signature" };
	const shape = SIGNATURE_SHAPE.exec(signature);
	if (!secret || !shape?.[1] || !signatureMatches(input.rawBody, shape[1], secret)) {
		return { ok: false, reason: "bad_signature" };
	}

	const deliveryId = headerValue(input, DELIVERY_HEADER);
	if (!deliveryId) return { ok: false, reason: "missing_delivery_id" };
	const event = headerValue(input, EVENT_HEADER);
	if (!event) return { ok: false, reason: "missing_event" };

	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody));
	} catch {
		return { ok: false, reason: "malformed_payload" };
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		return { ok: false, reason: "malformed_payload" };
	}

	return {
		ok: true,
		delivery: {
			provider: "github",
			deliveryId,
			event,
			action: actionOf(payload),
			installationId: installationIdOf(payload),
			payload,
		},
	};
}
