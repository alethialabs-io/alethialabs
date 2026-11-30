// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// PUBLIC (#8227): the marketing site's contact-sales form. Body: `{ email, company, message, name?,
// turnstileToken }`. In order, before anything is written: the hosted deployment only, an allowed
// origin (./shared.ts), the per-network rate limit, the Turnstile check (lib/enterprise-plan/
// turnstile.ts), the input, then the per-address limit (lib/enterprise-plan/leads.ts). The request is
// recorded UNCONFIRMED and a confirmation link is emailed to the address given; it reaches the sales
// queue only once that link is followed (./confirm/route.ts).
//
// The answer is the same 202 whether or not the address asked before, so the form cannot be used to
// learn who has.

import { trustedClientIp } from "@/lib/auth/trusted-ip";
import { deploymentMode } from "@/lib/billing/config";
import { leadConfirmPage } from "@/lib/enterprise-plan/lead-confirm";
import { createMarketingLead, marketingLeadInput } from "@/lib/enterprise-plan/leads";
import { sendLeadConfirmation } from "@/lib/enterprise-plan/notice-sender";
import { contactSalesChallengeSecret, verifyContactSalesChallenge } from "@/lib/enterprise-plan/turnstile";
import { checkRateLimit } from "@/lib/rate-limit";
import { allowedOrigin, intakeAnswer, intakePreflight } from "./shared";

export const dynamic = "force-dynamic";

/** Requests one client network may send in a day. */
const PER_NETWORK_PER_DAY = 10;

/** One day. */
const DAY_MS = 24 * 60 * 60_000;

/** The CORS preflight. */
export function OPTIONS(req: Request): Response {
	return intakePreflight(req);
}

/** Records a contact-sales request and emails its confirmation link. Answers 202 `{ ok: true }`, or `{ error }`. */
export async function POST(req: Request): Promise<Response> {
	if (deploymentMode() !== "hosted") return intakeAnswer({ error: "not_found" }, 404, undefined);
	const origin = allowedOrigin(req);
	if (origin === null) return intakeAnswer({ error: "origin_not_allowed" }, 403, undefined);
	// Both settings are needed: the challenge's secret, and the marketing page the confirmation link opens.
	const secret = contactSalesChallengeSecret();
	if (!secret || !leadConfirmPage()) return intakeAnswer({ error: "unavailable" }, 503, origin);

	const ip = trustedClientIp(req.headers);
	const network = await checkRateLimit(`enterprise-lead:network:${ip ?? "unknown"}`, PER_NETWORK_PER_DAY, DAY_MS);
	if (!network.ok) return intakeAnswer({ error: "rate_limited" }, 429, origin);

	const body: unknown = await req.json().catch(() => null);
	const token = typeof body === "object" && body !== null && "turnstileToken" in body ? body.turnstileToken : null;
	const verdict = await verifyContactSalesChallenge(typeof token === "string" ? token : null, secret, ip);
	if (verdict !== "passed") return intakeAnswer({ error: "challenge_failed" }, verdict === "failed" ? 400 : 503, origin);

	const parsed = marketingLeadInput.safeParse(body);
	if (!parsed.success) return intakeAnswer({ error: parsed.error.issues[0]?.message ?? "invalid request body" }, 400, origin);
	const created = await createMarketingLead(parsed.data);
	if (!created.ok) return intakeAnswer({ error: created.reason }, 429, origin);
	await sendLeadConfirmation(created.leadId);
	return intakeAnswer({ ok: true }, 202, origin);
}
