// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The email step's guard on Better Auth's two code routes (lib/auth/email-step-limits.ts holds the
// numbers and the reasoning). The sign-in form and the step-up form both use these routes.
//
//   - `/email-otp/send-verification-otp` serves only the `sign-in` code — the one type the console's
//     forms send — within the client network's and the address-on-network's limits. A NEW code is
//     charged where Better Auth creates it (markNewCode / chargeNewCode, wired in lib/auth/index.ts)
//     to the mailbox's ceiling and the address's new-code budget — its own for networks that have
//     signed in to the address before, a shared one for every other network.
//   - `/sign-in/email-otp` is answered only for a network that asked for a code for that address
//     recently, and only while that address-on-network has failed fewer than the limit. Only a FAILED
//     check is counted, after the route answers.
//
// Every answer is the same whether or not the address has an account: the guard runs before the
// route reads the user table, and never reads it itself.

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import {
	addressOnNetwork,
	admitEmailStep,
	admitNewCode,
	codeRequestedFrom,
	EMAIL_STEP_RATE_LIMITED,
	emailStepFull,
	mailboxOf,
	networkSubject,
	normalizeAddress,
	recordSignIn,
	signedInBefore,
} from "@/lib/auth/email-step-limits";
import { trustedClientIp } from "@/lib/auth/trusted-ip";

/** The route that emails a code. */
export const SEND_CODE_PATH = "/email-otp/send-verification-otp";
/** The route that signs in with a code. */
export const VERIFY_CODE_PATH = "/sign-in/email-otp";

/** A string member of an unknown request body, or null. */
function bodyString(body: unknown, key: string): string | null {
	if (typeof body !== "object" || body === null) return null;
	const value: unknown = Reflect.get(body, key);
	return typeof value === "string" ? value : null;
}

/** The address in a request body, or null when there is none to count (the route refuses it). */
function bodyAddress(body: unknown): string | null {
	const email = bodyString(body, "email");
	return email === null || email.trim() === "" ? null : email;
}

/** The client network of a request, from the deployment's trusted client-address header. */
function requestNetwork(headers: Headers | undefined): string | null {
	return headers === undefined ? null : networkSubject(trustedClientIp(headers));
}

/** Wrong guesses one code allows — Better Auth's emailOTP `allowedAttempts`, set to this in lib/auth/index.ts. */
export const SIGN_IN_CODE_ATTEMPTS = 3;

/**
 * Requests in which Better Auth minted a NEW sign-in code (it calls `generateOTP` only then, never
 * when it re-sends a live code), keyed on the request's own AuthContext — the per-request copy
 * dispatch hands to the handler, its callbacks and the after-hooks. A WeakSet, so nothing outlives
 * its request.
 */
const mintedCodes = new WeakSet<object>();

/** Requests whose newly minted code was over budget: voided, not sent, answered 429. */
const refusedNewCodes = new WeakSet<object>();

/**
 * Better Auth's `generateOTP` for the sign-in code: records that this request is minting one and
 * returns undefined, so Better Auth's own generator makes the code. It must stay synchronous —
 * Better Auth does not await it — which is why the budget is charged in {@link chargeNewCode}.
 */
export function markNewCode(type: string, ctx: { context: object } | undefined): undefined {
	if (type === "sign-in" && ctx !== undefined) mintedCodes.add(ctx.context);
	return undefined;
}

/** The slice of Better Auth's endpoint context the new-code charge reads. */
interface NewCodeContext {
	context: {
		internalAdapter: { deleteVerificationByIdentifier(identifier: string): Promise<unknown> };
	};
	headers?: Headers;
}

/**
 * Charges a newly minted sign-in code to the mailbox's ceiling and the address's new-code budget,
 * where the code is actually created (from the emailOTP sender, before anything is emailed). Answers
 * whether the code may be sent. When it may not, the code is deleted at once and the request is
 * marked so the after-hook answers 429 — Better Auth swallows a sender's throw. A re-sent live code
 * was never marked as minted and is never charged.
 */
export async function chargeNewCode(email: string, ctx: NewCodeContext | undefined): Promise<boolean> {
	if (ctx === undefined || !mintedCodes.has(ctx.context)) return true;
	const network = requestNetwork(ctx.headers);
	const budget = (await signedInBefore(email, network)) ? "new-code-address-known" : "new-code-address";
	const admitted =
		(await admitEmailStep("send-mailbox", mailboxOf(email))) &&
		(await admitNewCode(budget, normalizeAddress(email)));
	if (admitted) return true;
	await ctx.context.internalAdapter.deleteVerificationByIdentifier(`sign-in-otp-${email.toLowerCase()}`);
	refusedNewCodes.add(ctx.context);
	return false;
}

/** Whether a sign-in check's result is a completed sign-in: no API error, and a session token. */
function isCompletedSignIn(returned: unknown): boolean {
	if (returned === null || typeof returned !== "object" || isAPIError(returned)) return false;
	const token: unknown = Reflect.get(returned, "token");
	return typeof token === "string" && token !== "";
}

/** The 429 a refused step answers with. */
function tooMany(): APIError {
	return new APIError("TOO_MANY_REQUESTS", {
		code: EMAIL_STEP_RATE_LIMITED,
		message: "Too many attempts. Try again later.",
	});
}

/**
 * The answer to a check from a network that asked for no code for the address: the shape Better
 * Auth gives a wrong code, so it says nothing a wrong code would not.
 */
function notRequestedHere(): APIError {
	return new APIError("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid OTP" });
}

/** The Better Auth plugin that applies the email step's limits and type allowlist. */
export const emailStepGuard = {
	id: "email-step-guard",
	hooks: {
		before: [
			{
				matcher: (ctx: { path?: string }) => ctx.path === SEND_CODE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					if (bodyString(ctx.body, "type") !== "sign-in") {
						throw new APIError("BAD_REQUEST", { message: "Invalid OTP type" });
					}
					const address = bodyAddress(ctx.body);
					if (address === null) return;
					const network = requestNetwork(ctx.headers);
					if (network !== null && !(await admitEmailStep("send-network", network))) throw tooMany();
					if (!(await admitEmailStep("send-address-network", addressOnNetwork(address, network)))) {
						throw tooMany();
					}
					// The mailbox and new-code ceilings are charged only when a code is minted
					// (chargeNewCode, from the sender); a re-sent live code is never charged.
				}),
			},
			{
				matcher: (ctx: { path?: string }) => ctx.path === VERIFY_CODE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					const address = bodyAddress(ctx.body);
					if (address === null) return;
					const network = requestNetwork(ctx.headers);
					const subject = addressOnNetwork(address, network);
					if (await emailStepFull("verify-failed-address-network", subject)) throw tooMany();
					if (!(await codeRequestedFrom(address, network))) throw notRequestedHere();
				}),
			},
		],
		after: [
			{
				matcher: (ctx: { path?: string }) => ctx.path === SEND_CODE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					if (refusedNewCodes.has(ctx.context)) throw tooMany();
				}),
			},
			{
				matcher: (ctx: { path?: string }) => ctx.path === VERIFY_CODE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					const address = bodyAddress(ctx.body);
					if (address === null) return;
					const network = requestNetwork(ctx.headers);
					// A completed sign-in costs nothing and marks the network as one the address signs in
					// from. Anything else — a wrong code, a malformed body — is a failed check.
					if (isCompletedSignIn(ctx.context.returned)) {
						await recordSignIn(address, network);
						return;
					}
					await admitEmailStep("verify-failed-address-network", addressOnNetwork(address, network));
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
