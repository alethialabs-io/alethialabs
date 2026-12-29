"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The outcome of a purchase, shown in place on Settings › Billing (first-run design 2026-12-29). It
// replaces the separate `/checkout/return` page: Stripe Checkout comes back here with
// `?checkout=success`, the "Start Pro" modal's trial with `?checkout=trial`, and a 3-D Secure
// redirect (through `/checkout/return`, which now only forwards) with the PaymentIntent's client
// secret, which Stripe.js is asked about. Nothing is written here; the webhook applies the plan.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Notice } from "@repo/ui/notice";
import { type PaymentOutcome, paymentOutcomeOf, readPaymentReturn } from "@/lib/billing/checkout-return";
import { getStripePromise } from "@/lib/billing/stripe-client";
import { useActiveWorkspaceOrg } from "@/lib/stores/use-workspace-store";

/** What the address says happened, before any PaymentIntent is read. */
function outcomeFromSearch(search: URLSearchParams): PaymentOutcome | "lookup" | null {
	const checkout = search.get("checkout");
	if (checkout === "success" || checkout === "trial") return "succeeded";
	return search.get("payment_intent_client_secret") ? "lookup" : null;
}

/** The notice above the billing panel, while the address carries a purchase's outcome. */
export function CheckoutOutcomeNotice() {
	const t = useTranslations("checkout.outcome");
	const search = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const org = useActiveWorkspaceOrg();
	const initial = outcomeFromSearch(search);
	const [outcome, setOutcome] = useState<PaymentOutcome | null>(initial === "lookup" ? null : initial);
	const returned = readPaymentReturn(search.toString());
	const clientSecret = initial === "lookup" && returned.kind === "returned" ? returned.clientSecret : null;

	useEffect(() => {
		if (!clientSecret) return;
		let alive = true;
		getStripePromise()
			.then((stripe) => (stripe ? stripe.retrievePaymentIntent(clientSecret) : null))
			.then((result) => {
				if (alive) setOutcome(paymentOutcomeOf(result?.paymentIntent?.status));
			})
			.catch(() => {
				if (alive) setOutcome("failed");
			});
		return () => {
			alive = false;
		};
	}, [clientSecret]);

	if (outcome === null) return null;
	const name = org?.name ?? "";
	const tone = outcome === "succeeded" ? "info" : outcome === "processing" ? "condition" : "problem";
	return (
		<Notice tone={tone} onDismiss={() => router.replace(pathname)} className="mb-4">
			<span data-outcome={outcome}>{t(outcome, { org: name })}</span>
		</Notice>
	);
}
