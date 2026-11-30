// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The confirmation link of a contact-sales request from the public form (#8227). The token is
// `{lead id}.{mac}`, the MAC an HMAC-SHA256 under the deployment's auth secret over the lead id, the
// same construction as the activation link (./link.ts). Nothing secret is stored: the outbox row holds
// the lead id, and the sender rebuilds the link.
//
// THE LINK CARRIES THE TOKEN IN ITS FRAGMENT (`#token=…`), and confirming is a POST of the token in a
// JSON body (app/api/enterprise/leads/confirm/route.ts). A fragment never reaches a server, so the token
// is not written to any access log or Referer header, and a mail scanner that opens every link in an
// inbox cannot confirm a request: only the page's own POST does. The page belongs to the marketing site
// (the web repo), at `ENTERPRISE_LEAD_CONFIRM_URL`. There is no default: until that page exists and the
// setting names it, the public intake answers 503 rather than mail a link to a page that is not there.
//
// A link works for {@link LEAD_CONFIRM_DAYS} days from the request; confirming twice is harmless.

import { createHmac, timingSafeEqual } from "node:crypto";
import { DAY_MS } from "./constants";

/** How long a confirmation link works. */
export const LEAD_CONFIRM_DAYS = 7;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The dedupe key of a lead's confirmation email (its outbox row). */
export function leadConfirmDedupeKey(leadId: string): string {
	return `lead:${leadId}:confirm`;
}

/** The MAC for one lead, base64url. */
function confirmMac(leadId: string, secret: string): string {
	return createHmac("sha256", secret).update(`enterprise-lead-confirm|${leadId}`).digest("base64url");
}

/** The confirmation token for `leadId`. */
export function leadConfirmToken(leadId: string, secret: string): string {
	return `${leadId}.${confirmMac(leadId, secret)}`;
}

/** The lead a token names, if its MAC is right; null for anything else. Constant-time on the MAC. */
export function leadIdFromConfirmToken(token: string, secret: string): string | null {
	if (token.length > 200) return null;
	const dot = token.indexOf(".");
	if (dot <= 0) return null;
	const leadId = token.slice(0, dot).toLowerCase();
	const mac = token.slice(dot + 1);
	if (!UUID.test(leadId) || !/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
	const expected = Buffer.from(confirmMac(leadId, secret));
	const given = Buffer.from(mac);
	return expected.length === given.length && timingSafeEqual(expected, given) ? leadId : null;
}

/** Whether a request made at `createdAt` may still be confirmed at `now`. */
export function confirmLinkUsable(createdAt: Date, now: Date): boolean {
	return now.getTime() - createdAt.getTime() < LEAD_CONFIRM_DAYS * DAY_MS;
}

/** The marketing page the confirmation link opens, from `ENTERPRISE_LEAD_CONFIRM_URL`; null when unset or not https. */
export function leadConfirmPage(raw: string | undefined = process.env.ENTERPRISE_LEAD_CONFIRM_URL): string | null {
	const page = raw?.trim().split("#")[0];
	return page?.startsWith("https://") ? page : null;
}

/** The link the confirmation email carries: the marketing page, with the token in its fragment. */
export function leadConfirmUrl(token: string, page: string): string {
	return `${page}#token=${encodeURIComponent(token)}`;
}
