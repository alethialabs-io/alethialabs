"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The outcome of a purchase, shown in place on Settings › Billing (first-run design 2026-12-29). It
// replaces the separate `/checkout/return` page. Three arrivals:
//  - `?checkout=success` — Stripe Checkout's `success_url`. Checkout finished, but the plan is applied
//    by the webhook, so this says it starts once Stripe confirms, never that it is on.
//  - `?checkout=trial` — the "Start Pro" modal's card-less trial, which the server started before
//    sending the browser here, so it is on.
//  - a 3-D Secure redirect (through `/checkout/return`), with the PaymentIntent's client secret, which
//    Stripe.js is asked about. That path serves every card purchase (a plan, an AI tier, credits, a new
//    organization), so its wording names no product.
// Nothing is written here; the webhook applies the purchase.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Notice } from "@repo/ui/notice";
import { type PaymentOutcome, paymentOutcomeOf, readPaymentReturn } from "@/lib/billing/checkout-return";
import { getStripePromise } from "@/lib/billing/stripe-client";
import { useActiveWorkspaceOrg } from "@/lib/stores/use-workspace-store";

/** What is shown: a Checkout or trial arrival, or a 3-D Secure payment's outcome. */
type Shown = "checkoutComplete" | "trialStarted" | PaymentOutcome;

/** What the address says happened, before any PaymentIntent is read. */
function shownFromSearch(search: URLSearchParams): Shown | "lookup" | null {
	const checkout = search.get("checkout");
	if (checkout === "success") return "checkoutComplete";
	if (checkout === "trial") return "trialStarted";
	return search.get("payment_intent_client_secret") ? "lookup" : null;
}

/** The notice's tone for what is shown: confirmed or started is info, waiting is a condition, failed a problem. */
function toneOf(shown: Shown): "info" | "condition" | "problem" {
	if (shown === "failed") return "problem";
	if (shown === "processing") return "condition";
	return "info";
}

/** The notice above the billing panel, while the address carries a purchase's outcome. */
export function CheckoutOutcomeNotice() {
	const t = useTranslations("checkout.outcome");
	const search = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const org = useActiveWorkspaceOrg();
	const initial = shownFromSearch(search);
	const [shown, setShown] = useState<Shown | null>(initial === "lookup" ? null : initial);
	const returned = readPaymentReturn(search.toString());
	const clientSecret = initial === "lookup" && returned.kind === "returned" ? returned.clientSecret : null;

	useEffect(() => {
		if (!clientSecret) return;
		let alive = true;
		getStripePromise()
			.then((stripe) => (stripe ? stripe.retrievePaymentIntent(clientSecret) : null))
			.then((result) => {
				if (alive) setShown(paymentOutcomeOf(result?.paymentIntent?.status));
			})
			.catch(() => {
				if (alive) setShown("failed");
			});
		return () => {
			alive = false;
		};
	}, [clientSecret]);

	if (shown === null) return null;
	return (
		<Notice tone={toneOf(shown)} onDismiss={() => router.replace(pathname)} className="mb-4">
			<span data-outcome={shown}>{t(shown, { org: org?.name ?? "" })}</span>
			{returned.back ? (
				<>
					{" "}
					<a href={returned.back} className="underline underline-offset-4">
						{t("back")}
					</a>
				</>
			) : null}
		</Notice>
	);
}
