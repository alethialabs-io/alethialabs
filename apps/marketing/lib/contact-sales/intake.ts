// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The contact-sales form's side of the console's public intake (#8257, built in #8246):
// `POST /api/enterprise/leads` with `{ email, company, message, name?, turnstileToken }`. On
// alethialabs.io the console answers `/api/*` on the same host (deploy/prod/Caddyfile.tunnel), so the
// path is relative and the browser's Origin is the marketing origin the intake allows.
//
// What the intake answers (apps/console/app/api/enterprise/leads/route.ts):
//   202 { ok: true }                     recorded, confirmation email sent
//   400 { error: "challenge_failed" }    the Turnstile token was missing, wrong, reused or expired
//   400 { error: "<message>" }           the input failed validation; the message is plain English
//   403 { error: "origin_not_allowed" }  posted from a site that is not ours
//   404 { error: "not_found" }           not the hosted deployment
//   429 { error: "rate_limited" }        this network or this address asked too often today
//   503 { error: "unavailable" }         the challenge or the confirmation page is not configured
//   503 { error: "challenge_failed" }    Turnstile could not be asked
// Each is turned into an outcome here, so the form only decides how to show it.

import { z } from "zod";

/** The intake's path on the console. */
export const CONTACT_SALES_INTAKE_PATH = "/api/enterprise/leads";

/** The Turnstile `action` the intake requires tokens to be minted for. */
export const CONTACT_SALES_CHALLENGE_ACTION = "contact-sales";

/** The sales inbox the form points people at when it cannot take their request. */
export const CONTACT_SALES_MAIL = "sales@alethialabs.io";

/** The longest message the intake accepts (ENTERPRISE_NEED_MAX in the console's schema). */
export const CONTACT_SALES_MESSAGE_MAX = 2000;

/** The longest one-line field the intake accepts. */
const LINE_MAX = 200;

/**
 * The form's fields, checked in the browser with the same limits the intake applies, so a person sees
 * the problem next to the field rather than after a round trip. The intake checks again.
 */
export const contactSalesSchema = z.object({
	email: z.string().trim().min(1, "Enter your work email.").max(320, "That address is too long.").pipe(z.email("Enter a valid email address.")),
	company: z.string().trim().min(1, "Enter your company's name.").max(LINE_MAX, `At most ${LINE_MAX} characters.`),
	message: z
		.string()
		.trim()
		.min(1, "Tell us what you need.")
		.max(CONTACT_SALES_MESSAGE_MAX, "At most 2,000 characters."),
	name: z.string().trim().max(LINE_MAX, `At most ${LINE_MAX} characters.`).optional(),
});

/** What the form holds. */
export type ContactSalesInput = z.infer<typeof contactSalesSchema>;

/** What sending the form came to. */
export type IntakeOutcome =
	| { kind: "sent" }
	| { kind: "challenge_failed" }
	| { kind: "invalid"; message: string }
	| { kind: "rate_limited" }
	| { kind: "unavailable" }
	| { kind: "network" };

/** The `error` string of an answer body, when it has one. */
function errorOf(body: unknown): string | null {
	if (typeof body !== "object" || body === null || !("error" in body)) return null;
	return typeof body.error === "string" ? body.error : null;
}

/** Reads the intake's answer into an outcome. */
export function intakeOutcome(status: number, body: unknown): IntakeOutcome {
	if (status >= 200 && status < 300) return { kind: "sent" };
	const error = errorOf(body);
	if (status === 429) return { kind: "rate_limited" };
	if (error === "challenge_failed") return status === 400 ? { kind: "challenge_failed" } : { kind: "unavailable" };
	if (status === 400 && error) return { kind: "invalid", message: error };
	// 503 (not configured), 404 (not the hosted deployment), 403 (another origin), and anything else
	// unexpected: the form cannot take this request, so the person is pointed at the inbox.
	return { kind: "unavailable" };
}

/** The plain-English line the form shows for an outcome that is not `sent`. */
export function intakeErrorMessage(outcome: Exclude<IntakeOutcome, { kind: "sent" }>): string {
	switch (outcome.kind) {
		case "challenge_failed":
			return "The bot check did not go through. Try sending again.";
		case "invalid":
			return outcome.message;
		case "rate_limited":
			return `You have sent this form several times today. Wait a few hours and try again, or email ${CONTACT_SALES_MAIL}.`;
		case "unavailable":
			return `The form is not taking requests right now. Email ${CONTACT_SALES_MAIL} and a person will reply.`;
		case "network":
			return `We could not reach our server. Check your connection and try again, or email ${CONTACT_SALES_MAIL}.`;
	}
}

/** Sends the form with `turnstileToken` and says what came of it. */
export async function submitContactSales(
	input: ContactSalesInput,
	turnstileToken: string,
	fetchImpl: typeof fetch = fetch,
): Promise<IntakeOutcome> {
	const name = input.name?.trim();
	const body = {
		email: input.email,
		company: input.company,
		message: input.message,
		...(name ? { name } : {}),
		turnstileToken,
	};
	let res: Response;
	try {
		res = await fetchImpl(CONTACT_SALES_INTAKE_PATH, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	} catch {
		return { kind: "network" };
	}
	const answer: unknown = await res.json().catch(() => null);
	return intakeOutcome(res.status, answer);
}

/**
 * The Turnstile site key the form renders its widget with: the marketing widget's own
 * `CONTACT_SALES_TURNSTILE_SITE_KEY`, else the sign-in widget's `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (one
 * widget may list both hostnames). The console's secret falls back the same way
 * (apps/console/lib/enterprise-plan/turnstile.ts). Null when neither is set: the form then says it is
 * not taking requests, because the intake would answer 503.
 *
 * Read on the server at request time and passed down as a prop. It takes the environment as a
 * parameter because Next inlines a literal `process.env.NEXT_PUBLIC_*` at BUILD time, and the image is
 * built without it.
 */
export function contactSalesSiteKey(env: Readonly<Record<string, string | undefined>>): string | null {
	const own = env.CONTACT_SALES_TURNSTILE_SITE_KEY?.trim();
	if (own) return own;
	const shared = env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim();
	return shared ? shared : null;
}
