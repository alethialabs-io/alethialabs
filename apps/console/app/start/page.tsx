// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getActiveOrgSlug } from "@/app/server/actions/resolve";
import { readStartPro, startProFor } from "@/app/server/actions/start-pro";
import { getOwner } from "@/lib/auth/owner";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { isStripeConfigured } from "@/lib/billing/config";
import { salesProvider } from "@/lib/billing/provider/select";
import { startTrialPath } from "@/lib/billing/shown-currency";
import { asSupportedCurrency } from "@repo/plan-catalog";

interface StartPageProps {
	searchParams: Promise<{ plan?: string; trial?: string; currency?: string }>;
}

/**
 * The plan hand-off (first-run design 2026-12-29, option 1): someone chose Pro on alethialabs.io and
 * was sent here after signing in. THIS IS NOT A PAGE ANY MORE. It goes one of three ways:
 *
 *  - straight to Stripe Checkout, when there is exactly one organization the person can buy for and
 *    nothing is left to ask (payer facts and billing address on file, terms accepted) — the commonest
 *    case has no screen at all;
 *  - to the terms, when they are not accepted yet, with this address as `next`, so accepting them
 *    comes straight back (this route sits outside `(private)`, so the clickwrap gate never ran);
 *  - otherwise into the console: that organization's Overview with the "Start Pro" modal open
 *    (`/{slug}?start=pro`), which asks which organization, the payer facts once, and the address, and
 *    shows any refusal of the purchase gate in place (#5412: a refusal is shown, never swallowed).
 *
 * ONLY A NAVIGATION THE PERSON MADE goes straight to Checkout, because that path changes things (the
 * active organization, a Checkout session): a link from another site (`Sec-Fetch-Site: cross-site`)
 * or a router prefetch is sent to the modal instead, where nothing happens until a button is pressed.
 * The pricing page is same-site, and the sign-in hop back here is same-origin.
 *
 * Checkout carries Pro's free first month. The account's card-less trial, while it still holds one,
 * is offered only in the modal: `/start` goes to Checkout whenever nothing is left to ask.
 *
 * THE CURRENCY THE PRICING PAGE SHOWED RIDES ALONG (`?currency=`), through every detour, and Checkout
 * checks it against the plan's live prices (lib/billing/shown-currency.ts).
 */
export default async function StartPage({ searchParams }: StartPageProps) {
	// Only Pro is sold self-serve; `plan` is kept for links that still carry the pre-#7989 `plan=team`.
	const { currency } = await searchParams;
	const shown = asSupportedCurrency(currency?.trim().toLowerCase() ?? "");
	const selfPath = startTrialPath(shown);

	const userId = await getOwner();
	if (!userId) {
		redirect(`/login?next=${encodeURIComponent(selfPath)}`);
	}

	const view = await readStartPro().catch(() => null);
	const eligible = view?.orgs.filter((org) => org.blocked === null) ?? [];
	const target = eligible[0] ?? view?.orgs[0] ?? null;
	if (!view || !target) {
		// No organization to show the modal on (or the list could not be read): billing resolves it.
		redirect(`/${await getActiveOrgSlug()}/~/settings/billing`);
	}

	const modal = `/${target.slug}?start=pro${shown ? `&currency=${shown}` : ""}`;
	// A Paddle instance has no hosted Checkout URL: its purchase starts in the console.
	const direct =
		eligible.length === 1 &&
		view.cardCheckoutRefusal === null &&
		isStripeConfigured() &&
		salesProvider() !== "paddle" &&
		madeByThePerson(await headers());
	if (!direct) redirect(modal);

	// Server-started: this page shows no price, and Stripe's page shows the Prices it charges.
	const result = await startProFor({
		orgId: target.id,
		via: "checkout",
		priceQuote: SERVER_STARTED_SALE,
		...(shown ? { shownCurrency: shown } : {}),
	});
	if (result.ok && result.data.kind === "checkout") redirect(result.data.url);
	if (result.ok && result.data.kind === "terms") {
		redirect(`/accept-terms?next=${encodeURIComponent(selfPath)}`);
	}
	// Anything to ask or to say — payer facts, the address, a refusal, a failure — is the modal's.
	redirect(modal);
}

/**
 * Whether this request is a navigation the person made here or from our own site: not a link from
 * another site and not a prefetch. A browser too old to send `Sec-Fetch-Site` counts as one.
 */
function madeByThePerson(request: Headers): boolean {
	if (request.has("next-router-prefetch") || request.get("purpose") === "prefetch") return false;
	if (request.get("sec-purpose")?.includes("prefetch")) return false;
	return request.get("sec-fetch-site") !== "cross-site";
}
