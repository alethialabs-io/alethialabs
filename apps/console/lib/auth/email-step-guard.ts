// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The email step's guard on Better Auth's two code routes (lib/auth/email-step-limits.ts holds the
// numbers and the reasoning). The sign-in form and the step-up form both use these routes.
//
//   - `/email-otp/send-verification-otp` serves only the `sign-in` code — the one type the console's
//     forms send — within the client network's and the address-on-network's limits, and, when it
//     would mint a NEW code, the mailbox's ceiling and the address's new-code budget — its own for
//     networks that have signed in to the address before, a shared one for every other network.
//   - `/sign-in/email-otp` is answered only for a network that asked for a code for that address
//     recently, and only while that address-on-network has failed fewer than the limit. Only a FAILED
//     check is counted, after the route answers.
//
// Every answer is the same whether or not the address has an account: the guard runs before the
// route reads the user table, and never reads it itself.

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
	addressOnNetwork,
	admitEmailStep,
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

/** The one read the guard needs from Better Auth's verification store. */
interface VerificationReader {
	findVerificationValue(identifier: string): Promise<{ value: string; expiresAt: Date } | null>;
}

/**
 * Whether `address` holds a sign-in code that a request would re-send rather than replace: one
 * that has not expired and has wrong guesses left. Mirrors Better Auth's "reuse" rule (its
 * identifier is `sign-in-otp-<address lower-cased>`; the value ends `:<wrong guesses>`).
 */
async function liveCodeExists(store: VerificationReader, address: string): Promise<boolean> {
	const row = await store.findVerificationValue(`sign-in-otp-${address.toLowerCase()}`);
	if (row === null || row.expiresAt < new Date()) return false;
	const used = Number.parseInt(row.value.slice(row.value.lastIndexOf(":") + 1) || "0", 10);
	return Number.isFinite(used) && used < SIGN_IN_CODE_ATTEMPTS;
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
					// A live code is re-sent, not replaced: nothing new is minted, so the mailbox and
					// new-code ceilings do not apply and the owner always gets their code again.
					if (await liveCodeExists(ctx.context.internalAdapter, address)) return;
					if (!(await admitEmailStep("send-mailbox", mailboxOf(address)))) throw tooMany();
					const budget = (await signedInBefore(address, network)) ? "new-code-address-known" : "new-code-address";
					if (!(await admitEmailStep(budget, normalizeAddress(address)))) throw tooMany();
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
				matcher: (ctx: { path?: string }) => ctx.path === VERIFY_CODE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					const address = bodyAddress(ctx.body);
					if (address === null) return;
					const network = requestNetwork(ctx.headers);
					// A correct code costs nothing; it marks the network as one the address signs in from.
					if (!(ctx.context.returned instanceof APIError)) {
						await recordSignIn(address, network);
						return;
					}
					// Only a check the route refused is counted.
					await admitEmailStep("verify-failed-address-network", addressOnNetwork(address, network));
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
