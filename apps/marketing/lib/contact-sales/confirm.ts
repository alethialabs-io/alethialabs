// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The confirmation page's side of `POST /api/enterprise/leads/confirm` (#8257). The emailed link opens
// `/contact/sales/confirm#token=…`: the token rides in the FRAGMENT, which no server sees, and the page
// sends it in a JSON body (apps/console/lib/enterprise-plan/lead-confirm.ts).
//
// What the route answers (apps/console/app/api/enterprise/leads/confirm/route.ts):
//   200 { ok: true, alreadyConfirmed, request: { email, company, message } }
//   404 { error: "not_found" }     the token names nothing (cut short, altered, or not hosted)
//   410 { error: "expired" }       the 7 days are over
//   429 { error: "rate_limited" }  this network tried too often in the last hour

import { z } from "zod";

/** The confirm route's path on the console. */
export const CONTACT_SALES_CONFIRM_PATH = "/api/enterprise/leads/confirm";

/** The marketing page the confirmation link opens; `ENTERPRISE_LEAD_CONFIRM_URL` names it on the console. */
export const CONTACT_SALES_CONFIRM_ROUTE = "/contact/sales/confirm";

/** What was sent, as the route repeats it. */
export interface ConfirmedRequest {
	email: string;
	company: string;
	message: string;
}

/** The success answer's shape. */
const confirmedAnswer = z.object({
	ok: z.literal(true),
	alreadyConfirmed: z.boolean().optional(),
	request: z.object({ email: z.string(), company: z.string(), message: z.string() }).optional(),
});

/** What confirming came to. `request` is absent only if an older console answered `{ ok: true }`. */
export type ConfirmOutcome =
	| { kind: "confirmed"; request: ConfirmedRequest | null }
	| { kind: "already_confirmed"; request: ConfirmedRequest | null }
	| { kind: "expired" }
	| { kind: "not_found" }
	| { kind: "rate_limited" }
	| { kind: "unavailable" };

/**
 * The token in a location hash (`#token=…`), or null when there is none. Tolerates a leading `#` or
 * not, other parameters beside it, and the percent-encoding the console applies.
 */
export function tokenFromHash(hash: string): string | null {
	const params = new URLSearchParams(hash.replace(/^#/, ""));
	const token = params.get("token")?.trim();
	return token ? token : null;
}

/** Reads the confirm route's answer into an outcome. */
export function confirmOutcome(status: number, body: unknown): ConfirmOutcome {
	if (status === 200) {
		const parsed = confirmedAnswer.safeParse(body);
		if (!parsed.success) return { kind: "unavailable" };
		const request = parsed.data.request ?? null;
		return parsed.data.alreadyConfirmed ? { kind: "already_confirmed", request } : { kind: "confirmed", request };
	}
	if (status === 410) return { kind: "expired" };
	if (status === 404) return { kind: "not_found" };
	if (status === 429) return { kind: "rate_limited" };
	return { kind: "unavailable" };
}

/** Sends `token` to the confirm route and says what came of it. A network failure is `unavailable`. */
export async function confirmContactSales(token: string, fetchImpl: typeof fetch = fetch): Promise<ConfirmOutcome> {
	let res: Response;
	try {
		res = await fetchImpl(CONTACT_SALES_CONFIRM_PATH, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token }),
		});
	} catch {
		return { kind: "unavailable" };
	}
	const answer: unknown = await res.json().catch(() => null);
	return confirmOutcome(res.status, answer);
}

/** The message, shortened for the summary the page repeats. */
export function messageExcerpt(message: string, max = 180): string {
	const flat = message.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	return `${flat.slice(0, max).trimEnd()}…`;
}

/** A way on from the confirmation page. */
export interface ConfirmAction {
	label: string;
	href: string;
	primary?: boolean;
}

/**
 * What the page says for an outcome. `text` is the sentence; when `replyTo` is set the page follows it
 * with that address in bold and a full stop. `summary` is what was sent, for a confirmed request.
 */
export interface ConfirmCopy {
	title: string;
	text: string;
	replyTo: string | null;
	confirmed: boolean;
	summary: { label: string; value: string }[];
	actions: ConfirmAction[];
}

/** The two ways on from a confirmed request. */
const CONFIRMED_ACTIONS: ConfirmAction[] = [
	{ label: "Read about Enterprise", href: "/docs/editions", primary: true },
	{ label: "Back to alethialabs.io", href: "/" },
];

/** Sending the form again, for a link that cannot be used. */
const SEND_AGAIN: ConfirmAction[] = [{ label: "Send the form again", href: "/contact/sales", primary: true }];

/** Home, for an answer with nothing else to offer. */
const HOME: ConfirmAction[] = [{ label: "Back to alethialabs.io", href: "/" }];

/** The summary rows of a confirmed request, without the empty ones. */
function summaryRows(request: ConfirmedRequest | null): ConfirmCopy["summary"] {
	if (!request) return [];
	return [
		{ label: "Company", value: request.company.trim() },
		{ label: "Message", value: messageExcerpt(request.message) },
	].filter((r) => r.value);
}

/** The plain-English copy for each outcome. */
export function confirmCopy(outcome: ConfirmOutcome): ConfirmCopy {
	const none = { replyTo: null, confirmed: false, summary: [] };
	switch (outcome.kind) {
		case "confirmed":
		case "already_confirmed": {
			const email = outcome.request?.email.trim();
			const lead =
				outcome.kind === "confirmed"
					? "Thanks, it's with our team now."
					: "You confirmed this request before, so it is already with our team.";
			return {
				title: outcome.kind === "confirmed" ? "Request confirmed" : "Already confirmed",
				text: email ? `${lead} We'll reply to` : `${lead} We'll reply to the address you gave.`,
				replyTo: email ? email : null,
				confirmed: true,
				summary: summaryRows(outcome.request),
				actions: CONFIRMED_ACTIONS,
			};
		}
		case "expired":
			return {
				...none,
				title: "This link has expired",
				text: "Confirmation links work for 7 days. Send the form again and we'll email you a new one.",
				actions: SEND_AGAIN,
			};
		case "not_found":
			return {
				...none,
				title: "This link doesn't work",
				text: "It may have been cut short when it was copied. Open the link from the email again, or send the form again.",
				actions: SEND_AGAIN,
			};
		case "rate_limited":
			return {
				...none,
				title: "Too many tries",
				text: "This link was tried too many times from your network. Wait an hour, then open it again.",
				actions: HOME,
			};
		case "unavailable":
			return {
				...none,
				title: "We couldn't confirm your request",
				text: "Something went wrong on our side. Open the link from the email again in a few minutes.",
				actions: HOME,
			};
	}
}
