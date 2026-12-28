// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Rate limits on the email sign-in step: the request that starts it (app/server/actions/auth.ts
// `requestEmailCode`), the route that emails a code (`/email-otp/send-verification-otp`) and the
// route that checks one (`/sign-in/email-otp`). The step-up form uses the same two routes, so it is
// covered by the same buckets.
//
// Better Auth's own limiter (lib/config/auth.ts `getAuthRateLimit`) bounds the two routes per exact
// client address. These buckets add what it cannot express. Three shapes, chosen so that what
// happens on one network cannot keep a person on another network from signing in:
//
//   - address + client network: the tight everyday bound. Hits from other networks do not count.
//   - mailbox alone: a much higher ceiling that bounds how much mail one inbox can be sent, whoever
//     asks. A "mailbox" is the address with its `+tag` dropped (and, for Gmail, its dots) — used for
//     this count only, never to find an account. On the code route it counts only requests that
//     MINT a new code: while a code is live, a request re-sends that same code (Better Auth's
//     "reuse" strategy, lib/auth/index.ts) and is never refused by it, so requests from elsewhere
//     cannot use up the owner's.
//   - new codes per address per hour: one code allows three wrong guesses, so this bounds the
//     guesses on an address however many networks ask. Two budgets: networks that have completed
//     a sign-in to the address before (a keyed-hash mark kept 30–60 days in the same bucket store, see recordSignIn)
//     draw from their own, every other network from a shared one — so requests from unfamiliar
//     networks cannot use up the owner's. Known limit: a first sign-in, or the owner on a network
//     never used before, shares the unfamiliar budget and can be delayed while it is spent.
//   - client network alone: how much one network can ask for, across addresses.
//
// Code checks count only FAILED checks, per address + network, and a check is admitted only from a
// network that asked for a code for that address while the code could still be valid. So guesses
// from elsewhere never reach the code, and a correct code is never refused because of them.
//
// Counted in the shared Postgres bucket table (lib/rate-limit.ts), in fixed windows on the database
// clock. Fails closed: when the store cannot answer, the step is refused as if the bucket were full —
// every step needs the same database anyway. Keys carry a keyed hash of the subject, never the
// email address or the client address itself.
//
// `ALETHIA_AUTH_RATE_LIMIT=0` turns these off together with Better Auth's limiter: it is the one
// switch the end-to-end suites set. A hosted production deployment ignores it, and refuses to boot
// with it (lib/config/auth.ts `assertAuthRateLimitSetting`).

import "server-only";

import { createHmac } from "node:crypto";
import { networkOf } from "@/lib/auth/signup-guard/network";
import { getAuthConfig, getAuthRateLimit } from "@/lib/config/auth";
import { checkRateLimit, peekRateLimit } from "@/lib/rate-limit";

/**
 * How long a completed sign-in marks a network as one the address is used from. A mark is written
 * into the current 30-day window and the next one, and only the current window is read, so it
 * lasts 30 to 60 days and then expires with its bucket (the sweep deletes ended windows).
 */
export const SIGNED_IN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One counting window: 15 minutes — longer than a code's 10-minute life. */
export const EMAIL_STEP_WINDOW_MS = 15 * 60 * 1000;

/** The buckets of the email step. */
export type EmailStepBucket =
	/** Requests to start the email step, per address + client network. */
	| "request-address-network"
	/** Requests to start the email step, per mailbox, from any network. */
	| "request-mailbox"
	/** Requests to start the email step, per client network. */
	| "request-network"
	/** Codes emailed, per address + client network. Also says which networks may check a code. */
	| "send-address-network"
	/** NEW codes minted (not re-sends of a live code), per mailbox, from any network. */
	| "send-mailbox"
	/** NEW codes minted, per address, for networks that have never signed in to it. */
	| "new-code-address"
	/** NEW codes minted, per address, for networks that have signed in to it before. */
	| "new-code-address-known"
	/** Completed sign-ins, per address + network: marks a network the address is used from. */
	| "signed-in-address-network"
	/** Codes emailed, per client network. */
	| "send-network"
	/** Failed code checks, per address + client network. */
	| "verify-failed-address-network";

/** Hits per window ({@link EMAIL_STEP_WINDOWS_MS}) each bucket admits. */
export const EMAIL_STEP_LIMITS: Readonly<Record<EmailStepBucket, number>> = {
	"request-address-network": 5,
	"request-mailbox": 30,
	"request-network": 20,
	"send-address-network": 5,
	"send-mailbox": 30,
	"new-code-address": 10,
	"new-code-address-known": 10,
	// A marker, not a limit: never full in practice.
	"signed-in-address-network": 1_000_000,
	"send-network": 30,
	"verify-failed-address-network": 10,
};

/**
 * The window each bucket counts over. One code allows three wrong guesses, so the new-code
 * ceiling bounds the wrong guesses on an address at three times its limit per hour.
 */
export const EMAIL_STEP_WINDOWS_MS: Readonly<Record<EmailStepBucket, number>> = {
	"request-address-network": EMAIL_STEP_WINDOW_MS,
	"request-mailbox": EMAIL_STEP_WINDOW_MS,
	"request-network": EMAIL_STEP_WINDOW_MS,
	"send-address-network": EMAIL_STEP_WINDOW_MS,
	"send-mailbox": EMAIL_STEP_WINDOW_MS,
	"send-network": EMAIL_STEP_WINDOW_MS,
	"new-code-address": 60 * 60 * 1000,
	"new-code-address-known": 60 * 60 * 1000,
	"signed-in-address-network": SIGNED_IN_RETENTION_MS,
	"verify-failed-address-network": EMAIL_STEP_WINDOW_MS,
};

/** The machine-readable code a refused step answers with on the Better Auth routes. */
export const EMAIL_STEP_RATE_LIMITED = "EMAIL_STEP_RATE_LIMITED";

/** An email address as the step compares it: trimmed and lower-cased, as Better Auth stores it. */
export function normalizeAddress(email: string): string {
	return email.trim().toLowerCase();
}

/** Domains whose mailboxes ignore dots in the local part. */
const DOTLESS_DOMAINS: Readonly<Record<string, string>> = {
	"gmail.com": "gmail.com",
	"googlemail.com": "gmail.com",
};

/**
 * The inbox an address delivers to, for counting mail only: normalised, `+tag` dropped, and for
 * Gmail the dots dropped and googlemail.com read as gmail.com. Never used to find an account.
 */
export function mailboxOf(email: string): string {
	const address = normalizeAddress(email);
	const at = address.lastIndexOf("@");
	if (at <= 0) return address;
	const domainPart = address.slice(at + 1);
	let local = address.slice(0, at);
	const plus = local.indexOf("+");
	if (plus > 0) local = local.slice(0, plus);
	const dotless = DOTLESS_DOMAINS[domainPart];
	if (dotless !== undefined) return `${local.replaceAll(".", "")}@${dotless}`;
	return `${local}@${domainPart}`;
}

/**
 * The subject a client address is counted under: its network (an IPv6 /64, or the IPv4 address),
 * or null when it is not an IP address.
 */
export function networkSubject(ip: string | null): string | null {
	return ip === null ? null : networkOf(ip);
}

/** The subject for an address on a client network; an unknown network is one shared network. */
export function addressOnNetwork(address: string, network: string | null): string {
	return `${normalizeAddress(address)}|${network ?? "unknown-network"}`;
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
		EMAIL_STEP_WINDOWS_MS[bucket],
	);
	return result.ok;
}

/**
 * Whether `bucket` is already full for `subject`, without counting a hit. True when the store
 * cannot answer (fail closed). Always false when the limits are switched off.
 */
export async function emailStepFull(bucket: EmailStepBucket, subject: string): Promise<boolean> {
	if (!emailStepLimitsEnabled()) return false;
	const hits = await peekRateLimit(emailStepKey(bucket, subject), EMAIL_STEP_WINDOWS_MS[bucket]);
	return hits === null || hits >= EMAIL_STEP_LIMITS[bucket];
}

/**
 * Whether a code was emailed to `address` at the request of `network` recently enough to still be
 * valid: a send counted in this window or the one before (a window outlasts a code). True when the
 * limits are switched off; false when the store cannot answer (fail closed).
 */
export async function codeRequestedFrom(address: string, network: string | null): Promise<boolean> {
	if (!emailStepLimitsEnabled()) return true;
	const key = emailStepKey("send-address-network", addressOnNetwork(address, network));
	for (const windowsBack of [0, 1]) {
		const hits = await peekRateLimit(key, EMAIL_STEP_WINDOW_MS, { windowsBack });
		if (hits === null) return false;
		if (hits > 0) return true;
	}
	return false;
}

/** Marks `network` as one `address` has completed a sign-in from, for 30 to 60 days. */
export async function recordSignIn(address: string, network: string | null): Promise<void> {
	if (!emailStepLimitsEnabled()) return;
	const key = emailStepKey("signed-in-address-network", addressOnNetwork(address, network));
	const limit = EMAIL_STEP_LIMITS["signed-in-address-network"];
	await checkRateLimit(key, limit, SIGNED_IN_RETENTION_MS);
	await checkRateLimit(key, limit, SIGNED_IN_RETENTION_MS, {
		now: new Date(Date.now() + SIGNED_IN_RETENTION_MS),
	});
}

/**
 * Whether `address` has completed a sign-in from `network` within the retention. False when the
 * store cannot answer: the request then draws from the shared budget.
 */
export async function signedInBefore(address: string, network: string | null): Promise<boolean> {
	const key = emailStepKey("signed-in-address-network", addressOnNetwork(address, network));
	const hits = await peekRateLimit(key, SIGNED_IN_RETENTION_MS);
	return hits !== null && hits > 0;
}

/**
 * Counts one new code for `subject` in a new-code budget, as a SLIDING hour: the previous fixed
 * window's codes still count, weighted by how much of it the trailing hour overlaps. Without that,
 * a full budget spent at the end of one window and another at the start of the next would be twice
 * the budget within an hour. One extra read. Always true when the limits are switched off.
 */
export async function admitNewCode(
	bucket: "new-code-address" | "new-code-address-known",
	subject: string,
): Promise<boolean> {
	if (!emailStepLimitsEnabled()) return true;
	const windowMs = EMAIL_STEP_WINDOWS_MS[bucket];
	const key = emailStepKey(bucket, subject);
	const previous = await peekRateLimit(key, windowMs, { windowsBack: 1 });
	if (previous === null) return false;
	const elapsed = (Date.now() % windowMs) / windowMs;
	const carried = Math.ceil(previous * (1 - elapsed));
	const limit = EMAIL_STEP_LIMITS[bucket] - carried;
	if (limit <= 0) return false;
	const result = await checkRateLimit(key, limit, windowMs);
	return result.ok;
}
