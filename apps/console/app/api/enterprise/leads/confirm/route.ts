// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// PUBLIC (#8227): confirm a contact-sales request. The emailed link opens the marketing site's page with
// the token in its fragment; that page POSTs `{ token }` here (lib/enterprise-plan/lead-confirm.ts says
// why the token never travels in a URL the server sees). A token whose MAC is right confirms its lead,
// which then enters the staff queue and the sales inbox is told, once. Answers `{ ok: true,
// alreadyConfirmed, request: { email, company, message } }` (also for a request confirmed before, with
// `alreadyConfirmed: true`), 404 for a token that names nothing, 410 once the 7 days are over. The
// `request` echo is what the link's holder typed; the marketing page repeats it (design c3).

import { z } from "zod";
import { trustedClientIp } from "@/lib/auth/trusted-ip";
import { deploymentMode } from "@/lib/billing/config";
import { getAuthConfig } from "@/lib/config/auth";
import { confirmLinkUsable, leadIdFromConfirmToken } from "@/lib/enterprise-plan/lead-confirm";
import { confirmMarketingLead } from "@/lib/enterprise-plan/leads";
import { checkRateLimit } from "@/lib/rate-limit";
import { allowedOrigin, intakeAnswer, intakePreflight } from "../shared";

export const dynamic = "force-dynamic";

/** The body. */
const confirmInput = z.object({ token: z.string().min(1).max(200) });

/** Confirmation attempts one client network may make in an hour. */
const PER_NETWORK_PER_HOUR = 30;

/** The CORS preflight. */
export function OPTIONS(req: Request): Response {
	return intakePreflight(req);
}

/** Confirms the request the token names. */
export async function POST(req: Request): Promise<Response> {
	if (deploymentMode() !== "hosted") return intakeAnswer({ error: "not_found" }, 404, undefined);
	const origin = allowedOrigin(req);
	if (origin === null) return intakeAnswer({ error: "origin_not_allowed" }, 403, undefined);
	const ip = trustedClientIp(req.headers);
	const limit = await checkRateLimit(`enterprise-lead-confirm:network:${ip ?? "unknown"}`, PER_NETWORK_PER_HOUR, 60 * 60_000);
	if (!limit.ok) return intakeAnswer({ error: "rate_limited" }, 429, origin);
	const parsed = confirmInput.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return intakeAnswer({ error: "not_found" }, 404, origin);
	const leadId = leadIdFromConfirmToken(parsed.data.token, getAuthConfig().secret);
	if (!leadId) return intakeAnswer({ error: "not_found" }, 404, origin);
	const result = await confirmMarketingLead(leadId, confirmLinkUsable);
	if (!result.ok) return intakeAnswer({ error: result.reason }, result.reason === "expired" ? 410 : 404, origin);
	return intakeAnswer({ ok: true, alreadyConfirmed: result.alreadyConfirmed, request: result.request }, 200, origin);
}
