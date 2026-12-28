// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Webhook signing, per Standard Webhooks (https://www.standardwebhooks.com/). Each delivery carries
//   webhook-id         the delivery's id — the same on every retry, so a receiver can drop repeats
//   webhook-timestamp  integer seconds since the epoch, when this attempt was signed
//   webhook-signature  `v1,<base64 HMAC-SHA256 over "<id>.<timestamp>.<body>">`, space-separated
// The secret is `whsec_<base64 of 32 random bytes>`; the HMAC key is the decoded bytes. A receiver
// verifies the signature and refuses a timestamp outside its tolerance (the libraries default to
// five minutes), so a captured request cannot be replayed later.
//
// ALETHIA GENERATES THE SECRET. It is shown once, when the destination is created or its secret is
// rotated, and is never returned again. After a rotation the previous secret keeps signing beside the
// new one (two `v1,` entries) for the window the person chose (ROTATION_WINDOWS: 1 hour, 24 hours or
// 7 days), so a receiver can switch without a gap. The window's end is kept on the destination's
// config (`signing_overlap_until`, not a secret) so the console can say when the old secret stops and
// end the overlap early; a rotation from before windows existed falls back to 24 hours.
//
// TRANSITION. Webhooks created before this kept a secret their owner typed (no `whsec_` prefix) and
// were signed with `X-Alethia-Signature: sha256=<hex HMAC over the body>`. Such a destination keeps
// getting that header, unchanged, until its owner rotates its secret (and for the overlap after); it
// gets the Standard Webhooks id and timestamp headers too, and the signature once it has a `whsec_`
// secret. The legacy header is
// deprecated and documented as such (apps/docs/content/docs/guides/alerts.mdx).

import { createHmac, randomBytes } from "node:crypto";

/** The prefix of a secret Alethia generated. */
export const SIGNING_SECRET_PREFIX = "whsec_";

/** How long the previous secret keeps signing after a rotation that recorded no window. */
export const ROTATION_OVERLAP_MS = 24 * 3_600_000;

/** The windows a person can choose for both secrets to sign after a rotation. */
export const ROTATION_WINDOWS = { "1h": 3_600_000, "24h": ROTATION_OVERLAP_MS, "7d": 7 * ROTATION_OVERLAP_MS } as const;

/** One of {@link ROTATION_WINDOWS}. */
export type RotationWindow = keyof typeof ROTATION_WINDOWS;

/** The signing material of a webhook destination, as kept in its encrypted secret. */
export interface WebhookSigningKeys {
	/** The current secret: `whsec_…`, or a legacy owner-typed secret (no prefix). */
	signingSecret?: string;
	/** The secret before the last rotation; signs beside the current one until the overlap ends. */
	signingSecretPrev?: string;
	/** When the last rotation happened (ISO 8601). */
	signingSecretRotatedAt?: string;
	/** When the previous secret stops signing (ISO 8601); absent → 24 hours after the rotation. */
	overlapUntil?: string;
}

/** Generates a new signing secret: `whsec_` + base64 of 32 random bytes. */
export function generateSigningSecret(): string {
	return `${SIGNING_SECRET_PREFIX}${randomBytes(32).toString("base64")}`;
}

/** Whether `secret` is one Alethia generated (Standard Webhooks format). */
export function isStandardSecret(secret: string | undefined): secret is string {
	return typeof secret === "string" && secret.startsWith(SIGNING_SECRET_PREFIX);
}

/** The `v1,<base64>` signature of one message under one `whsec_` secret. */
export function signStandard(secret: string, msgId: string, timestamp: number, body: string): string {
	const key = Buffer.from(secret.slice(SIGNING_SECRET_PREFIX.length), "base64");
	const mac = createHmac("sha256", key).update(`${msgId}.${timestamp}.${body}`).digest("base64");
	return `v1,${mac}`;
}

/** The legacy `sha256=<hex>` body signature, kept for destinations created before Standard Webhooks. */
export function signLegacy(secret: string, body: string): string {
	return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * The signature headers of one delivery attempt. Always the id and timestamp; `webhook-signature`
 * when the destination holds a `whsec_` secret (with the previous one too, inside the overlap); and
 * the legacy `X-Alethia-Signature` while the current secret is a legacy one.
 */
export function signatureHeaders(
	keys: WebhookSigningKeys,
	msgId: string,
	body: string,
	now: Date = new Date(),
): Record<string, string> {
	const timestamp = Math.floor(now.getTime() / 1000);
	const headers: Record<string, string> = {
		"webhook-id": msgId,
		"webhook-timestamp": String(timestamp),
	};
	const signatures: string[] = [];
	if (isStandardSecret(keys.signingSecret)) {
		signatures.push(signStandard(keys.signingSecret, msgId, timestamp, body));
	}
	const overlapping = withinOverlap(keys, now);
	if (overlapping && isStandardSecret(keys.signingSecretPrev)) {
		signatures.push(signStandard(keys.signingSecretPrev, msgId, timestamp, body));
	}
	if (signatures.length > 0) headers["webhook-signature"] = signatures.join(" ");
	// The legacy header: from a legacy current secret, or from a legacy previous one inside the
	// overlap, so a receiver that still checks it keeps verifying for a day after the rotation.
	const legacy = !isStandardSecret(keys.signingSecret)
		? keys.signingSecret
		: overlapping && !isStandardSecret(keys.signingSecretPrev)
			? keys.signingSecretPrev
			: undefined;
	if (legacy) headers["X-Alethia-Signature"] = signLegacy(legacy, body);
	return headers;
}

/**
 * Whether the previous secret still signs at `now`: before the recorded end of the window, or —
 * for a rotation that recorded none — within 24 hours of it.
 */
export function withinOverlap(keys: WebhookSigningKeys, now: Date): boolean {
	if (keys.overlapUntil) {
		const until = Date.parse(keys.overlapUntil);
		return Number.isFinite(until) && now.getTime() < until;
	}
	if (!keys.signingSecretRotatedAt) return false;
	const at = Date.parse(keys.signingSecretRotatedAt);
	return Number.isFinite(at) && now.getTime() - at < ROTATION_OVERLAP_MS;
}

/**
 * The signing keys after a rotation at `now`: a fresh `whsec_` secret becomes current and the old
 * one, if any, becomes the previous secret for the overlap — a `whsec_` one signs a second `v1,`
 * entry, a legacy one keeps signing `X-Alethia-Signature`.
 */
export function rotateKeys(keys: WebhookSigningKeys, now: Date = new Date()): {
	keys: WebhookSigningKeys;
	secret: string;
} {
	const secret = generateSigningSecret();
	const prev = keys.signingSecret;
	return {
		secret,
		keys: {
			signingSecret: secret,
			...(prev ? { signingSecretPrev: prev, signingSecretRotatedAt: now.toISOString() } : {}),
		},
	};
}
