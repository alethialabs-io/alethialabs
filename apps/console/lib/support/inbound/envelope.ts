// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The SNS-envelope checks of the inbound support-email route (MAIL-S2 #7249) that are not the
// signature itself: the body cap, the signature version, freshness, and the SubscribeURL host. The
// envelope is parsed with the SES events route's `snsMessageSchema` (lib/validations/ses-event.ts)
// and verified with `verifySnsSignature` (lib/email/sns-signature.ts) — reused, not copied. The
// route (MAIL-L4) runs them in the order the issue fixes: shape, topic, signature, freshness, type.

import type { SnsMessage } from "@/lib/validations/ses-event";

/** SNS's own maximum message size; a larger body is not an SNS delivery. */
export const MAX_SNS_BODY_BYTES = 256 * 1024;

/** The SES receiving maximum. A larger object is rejected (`too_large`) before it is parsed. */
export const MAX_INBOUND_OBJECT_BYTES = 40 * 1024 * 1024;

/** How old a notification may be. SNS retries finish well inside it; older mail is the sweep's. */
export const SNS_MAX_AGE_MS = 60 * 60 * 1000;

/** How far in the future a notification's Timestamp may be (clock skew). */
export const SNS_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** The only SignatureVersion this route accepts: the topic is pinned to RSA-SHA256. */
export const REQUIRED_SIGNATURE_VERSION = "2";

/** A genuine SNS endpoint host, as the signature verifier pins its certificate host. */
const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;

/** Whether the envelope declares the pinned signature version (checked IN ADDITION to the signature). */
export function hasRequiredSignatureVersion(msg: SnsMessage): boolean {
	return msg.SignatureVersion === REQUIRED_SIGNATURE_VERSION;
}

/**
 * Whether the envelope's Timestamp is within the last hour and at most five minutes ahead of `now`.
 * An unparseable Timestamp is not fresh. A stale message is refused rather than processed, because
 * a replayed POST is never the path for old mail — the reconcile sweep is.
 */
export function isFreshSnsTimestamp(timestamp: string, now: Date): boolean {
	const at = Date.parse(timestamp);
	if (Number.isNaN(at)) return false;
	const delta = now.getTime() - at;
	return delta <= SNS_MAX_AGE_MS && delta >= -SNS_MAX_FUTURE_SKEW_MS;
}

/**
 * Whether a SubscriptionConfirmation's SubscribeURL may be visited: `https:` on an SNS host. The
 * URL is inside the signed string, but the route GETs it, so its host is checked anyway.
 */
export function isSnsSubscribeUrl(subscribeUrl: string): boolean {
	let url: URL;
	try {
		url = new URL(subscribeUrl);
	} catch {
		return false;
	}
	return url.protocol === "https:" && SNS_HOST.test(url.hostname);
}
