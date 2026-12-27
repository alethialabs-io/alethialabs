// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The email step's guard on Better Auth's two code routes (lib/auth/email-step-limits.ts holds the
// numbers and the reasoning). The sign-in form and the step-up form both use these routes.
//
//   - `/email-otp/send-verification-otp` serves only the `sign-in` code — the one type the console's
//     forms send — within the client network's, the address-on-network's and the mailbox's limits.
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
					if (!(await admitEmailStep("send-mailbox", mailboxOf(address)))) throw tooMany();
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
					// Only a check the route refused is counted; a correct code costs nothing.
					if (!(ctx.context.returned instanceof APIError)) return;
					const address = bodyAddress(ctx.body);
					if (address === null) return;
					await admitEmailStep(
						"verify-failed-address-network",
						addressOnNetwork(address, requestNetwork(ctx.headers)),
					);
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
