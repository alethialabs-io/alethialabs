// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createCheckoutSession } from "@/app/server/actions/billing";
import { getActiveOrgSlug } from "@/app/server/actions/resolve";
import { AuthShell } from "@/components/auth/auth-shell";
import { isStripeConfigured } from "@/lib/billing/config";
import { PaidConversionNotAllowedError } from "@/lib/billing/eligibility";
import { salesProvider } from "@/lib/billing/provider/select";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { getOwner } from "@/lib/auth/owner";
import { localizeForRequest } from "@/lib/i18n/request-sentences";
import { startTrialPath } from "@/lib/billing/shown-currency";
import { asSupportedCurrency } from "@repo/plan-catalog";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";

interface StartPageProps {
	searchParams: Promise<{ plan?: string; trial?: string; currency?: string }>;
}

/**
 * Intent carrier for the public "Start free trial" CTA. After sign-in the visitor lands
 * here with `?plan=team&trial=1`; we resolve their active org and drop them straight into
 * Stripe Checkout (Pro's one-month trial). When billing isn't hosted (dev / self-managed)
 * or the checkout can't be created, we fall back to the org's billing settings surface so
 * the link is never a dead end. Unauthenticated hits bounce back through sign-in.
 *
 * A REFUSAL BY THE PAID-CONVERSION GATE IS SHOWN, NOT SWALLOWED (#5412). This page used to catch
 * every error from `createCheckoutSession` and redirect to billing, so a visitor the eligibility
 * gate refused — terms not accepted, payer not declared, a market not yet open — clicked "Start
 * free trial" and landed on the billing page with no word about why. The gate's sentence is the
 * one thing that says whether the answer is theirs to change, so it is rendered here, with the way
 * on to billing beside it. Every OTHER failure keeps the old fallback: those are about the
 * deployment or the scope (no org yet, Stripe unconfigured), and billing is where they resolve.
 *
 * The heading and the gate's sentence are read together, so they must not disagree (#5443): the
 * `market_closed` sentence once said "the Pro trial is unaffected" directly under "We can't start
 * your trial checkout", with no way to that trial from here. The sentence no longer makes a claim
 * about a trial; `tests/app/start-page.test.tsx` renders the gate's REAL refusal to pin that.
 *
 * ONE REFUSAL IS NOT SHOWN, BECAUSE THE VISITOR CAN ANSWER IT HERE: `terms_not_accepted`. This route
 * sits outside `(private)`, so the clickwrap gate never ran on the way in, and a brand-new account
 * always met it — a dead end whose only button led to billing, which bounced through
 * `/accept-terms` and lost the trial. It now goes to the terms with this page as `next`, so
 * accepting them comes straight back here and on to Checkout.
 *
 * THE CURRENCY THE PRICING PAGE SHOWED RIDES ALONG (`?currency=`). Checkout charges it, after checking
 * it against the plan's live prices (lib/billing/shown-currency.ts), and every detour this page makes
 * (sign-in, the terms) comes back with it, so the buyer pays in the currency they read the price in.
 */
export default async function StartPage({ searchParams }: StartPageProps) {
	// Only Pro has a self-serve trial today; the param is reserved for future plans, so a link still carrying
	// the pre-#7989 `plan=team` lands here the same way.
	const { currency } = await searchParams;
	// Only a supported code is carried on through a detour; Checkout validates it against Stripe again.
	const shown = asSupportedCurrency(currency?.trim().toLowerCase() ?? "");
	const selfPath = startTrialPath(shown);

	const userId = await getOwner();
	if (!userId) {
		redirect(`/login?next=${encodeURIComponent(selfPath)}`);
	}

	const slug = await getActiveOrgSlug();
	const billingHref = `/${slug}/~/settings/billing`;

	// Try to start hosted Checkout for the trial. createCheckoutSession throws on a
	// personal scope / missing permission / unconfigured Stripe — fall back to billing.
	let checkoutUrl: string | null = null;
	let refusal: string | null = null;
	let termsPending = false;
	// A Paddle instance has no hosted Checkout URL to send the visitor to: its trial is the card-less
	// local grant offered in the console, so the billing page (the fallback below) is where it starts.
	if (isStripeConfigured() && salesProvider() !== "paddle") {
		try {
			// Server-started: this page shows no price of its own, and Stripe's page shows the Prices it charges.
			const opts: Parameters<typeof createCheckoutSession>[1] = shown
				? { priceQuote: SERVER_STARTED_SALE, shownCurrency: shown }
				: { priceQuote: SERVER_STARTED_SALE };
			checkoutUrl = (await createCheckoutSession("pro", opts)).url;
		} catch (err) {
			// Called in-process from a server component, so the class survives — no server-action
			// boundary sits between this page and the gate to erase it.
			if (err instanceof PaidConversionNotAllowedError) {
				if (err.reason === "terms_not_accepted") termsPending = true;
				else refusal = err.message;
			}
			checkoutUrl = null;
		}
	}

	// redirect() throws internally, so it must run outside the try above.
	if (termsPending) {
		redirect(`/accept-terms?next=${encodeURIComponent(selfPath)}`);
	}

	if (refusal) {
		// On the purchase path, so in the buyer's language (i18n/locales.ts, ACCEPT_LANGUAGE_ROUTES): the
		// heading and the button from the catalogue, the gate's sentence through the server sentences.
		const t = await getTranslations("auth.start");
		const sentence = await localizeForRequest(refusal);
		return (
			<AuthShell>
				<EmptyState
					level={1}
					title={t("title")}
					description={sentence}
					action={
						<Button nativeButton={false} role="link" render={<Link href={billingHref} />}>
							{t("goToBilling")}
						</Button>
					}
				/>
			</AuthShell>
		);
	}

	// redirect() throws internally, so it must run outside the try above.
	redirect(checkoutUrl ?? billingHref);
}
