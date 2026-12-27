// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The email step's guard on Better Auth's two code routes (lib/auth/email-step-limits.ts holds the
// numbers and the reasoning):
//
//   - `/email-otp/send-verification-otp` serves only the `sign-in` code — the one type the console's
//     forms send — and at most EMAIL_STEP_LIMITS["send-address"] per address per window.
//   - `/sign-in/email-otp` checks at most EMAIL_STEP_LIMITS["verify-address"] codes per address per
//     window.
//
// Both answers are the same whether or not the address has an account: the guard runs before the
// route reads the user table, and never reads it itself.

import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
	admitEmailStep,
	EMAIL_STEP_RATE_LIMITED,
	type EmailStepBucket,
	normalizeAddress,
} from "@/lib/auth/email-step-limits";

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

/** Throws the 429 a refused step answers with, unless `bucket` admits one more hit for `email`. */
async function admitOrRefuse(bucket: EmailStepBucket, email: string | null): Promise<void> {
	// A body with no address is left to the route, which refuses it on its own schema.
	if (email === null || email.trim() === "") return;
	if (await admitEmailStep(bucket, normalizeAddress(email))) return;
	throw new APIError("TOO_MANY_REQUESTS", {
		code: EMAIL_STEP_RATE_LIMITED,
		message: "Too many attempts. Try again later.",
	});
}

/** The Better Auth plugin that applies the email step's per-address limits and type allowlist. */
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
					await admitOrRefuse("send-address", bodyString(ctx.body, "email"));
				}),
			},
			{
				matcher: (ctx: { path?: string }) => ctx.path === VERIFY_CODE_PATH,
				handler: createAuthMiddleware(async (ctx) => {
					await admitOrRefuse("verify-address", bodyString(ctx.body, "email"));
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
