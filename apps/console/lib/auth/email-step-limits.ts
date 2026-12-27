// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Rate limits on the email sign-in step: the request that starts it (app/server/actions/auth.ts
// `requestEmailCode`), the route that emails a code (`/email-otp/send-verification-otp`) and the
// route that checks one (`/sign-in/email-otp`).
//
// Better Auth's own limiter (lib/config/auth.ts `getAuthRateLimit`) already bounds the two routes per
// client address. These buckets add the per-ADDRESS bound it cannot express (its keys are client
// address + path), and a per-network bound on the server action, which never passes through it.
//
// Counted in the shared Postgres bucket table (lib/rate-limit.ts), in fixed windows on the database
// clock. Fails closed: when the store cannot answer, the step is refused as if the bucket were full —
// every step needs the same database anyway.
//
// Keys carry a keyed hash of the subject, never the email address or the client address itself.
//
// `ALETHIA_AUTH_RATE_LIMIT=0` turns these off together with Better Auth's limiter: it is the one
// switch the end-to-end suites set, and two switches for one surface would drift.

import "server-only";

import { createHmac } from "node:crypto";
import { networkOf } from "@/lib/auth/signup-guard/network";
import { getAuthConfig, getAuthRateLimit } from "@/lib/config/auth";
import { checkRateLimit } from "@/lib/rate-limit";

/** One counting window: 15 minutes. */
export const EMAIL_STEP_WINDOW_MS = 15 * 60 * 1000;

/** The buckets of the email step. */
export type EmailStepBucket =
	/** Requests to start the email step for one address. */
	| "request-address"
	/** Requests to start the email step from one client network. */
	| "request-network"
	/** Sign-in codes emailed to one address. */
	| "send-address"
	/** Sign-in code checks for one address. */
	| "verify-address";

/** Hits per {@link EMAIL_STEP_WINDOW_MS} each bucket admits. */
export const EMAIL_STEP_LIMITS: Readonly<Record<EmailStepBucket, number>> = {
	"request-address": 5,
	"request-network": 20,
	"send-address": 5,
	"verify-address": 10,
};

/** The machine-readable code a refused step answers with on the Better Auth routes. */
export const EMAIL_STEP_RATE_LIMITED = "EMAIL_STEP_RATE_LIMITED";

/** An email address as the step compares it: trimmed and lower-cased. */
export function normalizeAddress(email: string): string {
	return email.trim().toLowerCase();
}

/**
 * The subject a client address is counted under: its network (an IPv6 /64, or the IPv4 address),
 * or null when it is not an IP address.
 */
export function networkSubject(ip: string | null): string | null {
	return ip === null ? null : networkOf(ip);
}

/** The bucket key for `subject` in `bucket`: a prefix plus a keyed hash, so no address is stored. */
export function emailStepKey(bucket: EmailStepBucket, subject: string): string {
	const digest = createHmac("sha256", getAuthConfig().secret)
		.update(`email-step|${bucket}|${subject}`)
		.digest("hex");
	return `email-step:${bucket}:${digest.slice(0, 32)}`;
}

/** Whether the email-step limits are on — the same switch as Better Auth's limiter. */
export function emailStepLimitsEnabled(): boolean {
	return getAuthRateLimit().enabled !== false;
}

/**
 * Counts one hit for `subject` in `bucket` and answers whether it is within the bucket's limit.
 * Always true when the limits are switched off.
 */
export async function admitEmailStep(bucket: EmailStepBucket, subject: string): Promise<boolean> {
	if (!emailStepLimitsEnabled()) return true;
	const result = await checkRateLimit(
		emailStepKey(bucket, subject),
		EMAIL_STEP_LIMITS[bucket],
		EMAIL_STEP_WINDOW_MS,
	);
	return result.ok;
}
