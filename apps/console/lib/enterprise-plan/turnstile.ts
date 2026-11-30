// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Turnstile check on the public contact-sales form (#8227). The same provider and the same rules as
// the sign-in challenge (lib/auth/signup-guard/index.ts, which uses Better Auth's captcha plugin): the
// token is verified server-side at Cloudflare's siteverify endpoint with a timeout, it must have been
// minted for this form's own `action`, and a provider outage FAILS CLOSED (the request is refused).
//
// THE SECRET. `CONTACT_SALES_TURNSTILE_SECRET_KEY` when the marketing site's widget has its own key,
// else the sign-in widget's `TURNSTILE_SECRET_KEY` (one widget may list both hostnames). With neither,
// the endpoint refuses every request (503): unlike sign-in, this form has no account behind it, so it
// is never open without the challenge.

import { z } from "zod";

/** The Turnstile `action` the marketing form mints its token for; any other is refused. */
export const CONTACT_SALES_CHALLENGE_ACTION = "contact-sales";

/** Cloudflare's verification endpoint. */
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** How long the provider is given to answer. */
const VERIFY_TIMEOUT_MS = 5_000;

/** The part of siteverify's answer that is read. */
const siteverifyAnswer = z.looseObject({ success: z.boolean(), action: z.string().optional() });

/** The secret the form's tokens are verified with; null when none is configured. */
export function contactSalesChallengeSecret(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
	const own = env.CONTACT_SALES_TURNSTILE_SECRET_KEY?.trim();
	if (own) return own;
	const shared = env.TURNSTILE_SECRET_KEY?.trim();
	return shared ? shared : null;
}

/** What verifying a token came to. */
export type ChallengeVerdict = "passed" | "failed" | "unavailable";

/**
 * Verifies `token` for `remoteIp` (when known). `failed` for a missing, wrong, reused or wrong-action
 * token; `unavailable` when the provider could not be asked or answered nonsense — which the caller
 * refuses as well.
 */
export async function verifyContactSalesChallenge(
	token: string | null | undefined,
	secret: string,
	remoteIp: string | null,
	fetchImpl: typeof fetch = fetch,
): Promise<ChallengeVerdict> {
	const response = token?.trim();
	if (!response || response.length > 2048) return "failed";
	const form = new URLSearchParams({ secret, response });
	if (remoteIp) form.set("remoteip", remoteIp);
	try {
		const res = await fetchImpl(SITEVERIFY_URL, {
			method: "POST",
			body: form,
			signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
		});
		if (!res.ok) return "unavailable";
		const parsed = siteverifyAnswer.safeParse(await res.json());
		if (!parsed.success) return "unavailable";
		return parsed.data.success && parsed.data.action === CONTACT_SALES_CHALLENGE_ACTION ? "passed" : "failed";
	} catch {
		return "unavailable";
	}
}
