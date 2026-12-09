"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a card payment comes back when the issuer's 3-D Secure step needed a full-page redirect
// (lib/billing/checkout-return.ts says why it is rare and why nothing is written here). It asks Stripe
// what the PaymentIntent says and offers the way back to the page the purchase started on.

import { MarkLoader } from "@repo/brand/loader";
import { Button } from "@repo/ui/button";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { getStripePromise } from "@/lib/billing/stripe-client";
import { type PaymentOutcome, paymentOutcomeOf, readPaymentReturn } from "@/lib/billing/checkout-return";

/** Reads the returned PaymentIntent and says how the payment ended. */
function CheckoutReturnContent() {
	const t = useTranslations("checkout.return");
	const search = useSearchParams().toString();
	const returned = readPaymentReturn(search);
	const clientSecret = returned.kind === "returned" ? returned.clientSecret : null;
	// No client secret on the URL means nothing to look up: say so as a failure rather than guess.
	const [outcome, setOutcome] = useState<PaymentOutcome | null>(clientSecret ? null : "failed");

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

	if (outcome === null) return <MarkLoader size="region" label={t("checking")} />;
	return (
		<div className="space-y-4" data-outcome={outcome}>
			<p className="text-ui-md leading-relaxed text-text-secondary" role="status">
				{t(`${outcome}.message`)}
			</p>
			<Button className="w-full" render={<Link href={returned.next} />}>
				{t(`${outcome}.action`)}
			</Button>
		</div>
	);
}

/** `/checkout/return` — the 3-D Secure redirect's landing page. */
export default function CheckoutReturnPage() {
	const t = useTranslations("checkout.return");
	return (
		<>
			<p className="vx-eyebrow mb-4">{t("eyebrow")}</p>
			{/* `useSearchParams` forces a client bailout; the fallback is the same loader the content
			    shows while it asks Stripe, so the screen does not change shape twice. */}
			<Suspense fallback={<MarkLoader size="region" label={t("checking")} />}>
				<CheckoutReturnContent />
			</Suspense>
		</>
	);
}
