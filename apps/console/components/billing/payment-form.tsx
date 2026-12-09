"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Payment Element on its own — for the two card surfaces that collect no address of their own:
//
//   mode="payment"  the credit-pack dialog. The invoice is already FINALISED, with its VAT computed
//                   from the address on the customer (`createCreditPackIntent` refuses a customer
//                   without one), so there is nothing to collect but the card. The caller's order
//                   summary is drawn above the card (`children`). A 3-D Secure redirect the issuer
//                   forces returns to /checkout/return (lib/billing/checkout-return.ts).
//   mode="setup"    saving a card in billing settings, which handles its own redirect return
//                   (payment-methods-card.tsx `readSetupReturn`), so its return URL is that page.
//
// Card only (lib/billing/card-checkout.ts); `redirect: "if_required"` keeps 3-D Secure inline. Render
// inside <StripeElementsProvider>.

import { PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { Button } from "@repo/ui/button";
import { useTranslations } from "next-intl";
import { type FormEvent, type ReactNode, useState } from "react";
import { CARD_NOT_CHARGED_MESSAGE, CARD_PAYMENT_ELEMENT_OPTIONS, confirmCardPayment } from "@/lib/billing/card-checkout";
import { currentCheckoutReturnUrl } from "@/lib/billing/checkout-return";

interface PaymentFormProps {
	mode: "payment" | "setup";
	/** Called after the intent is confirmed (the parent closes / refetches), with the confirmed
	 *  intent's id when Stripe returned one. */
	onSuccess: (intentId: string | null) => void;
	onError?: (message: string) => void;
	submitLabel?: string;
	/** The verb the button reads while the confirmation runs. */
	pendingLabel?: string;
	/** Drawn above the card — the order summary on a purchase. */
	children?: ReactNode;
}

/** The Payment Element (card only) with its own submit button; confirms a payment or a setup. */
export function PaymentForm({
	mode,
	onSuccess,
	onError,
	submitLabel,
	pendingLabel,
	children,
}: PaymentFormProps) {
	const t = useTranslations("checkout.payment");
	const tCard = useTranslations("checkout.card.errors");
	const stripe = useStripe();
	const elements = useElements();
	const [ready, setReady] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function handleSubmit(e: FormEvent) {
		e.preventDefault();
		if (!stripe || !elements) return;
		setSubmitting(true);
		setError(null);

		const outcome = mode === "payment" ? await confirmAsPayment() : await confirmAsSetup();

		if (outcome.error) {
			setError(outcome.error);
			onError?.(outcome.error);
			setSubmitting(false);
			return;
		}
		// Confirmed (no redirect needed). Leave submitting on — the parent closes/refetches.
		onSuccess(outcome.intentId);
	}

	/** Confirms the PaymentIntent; the confirmed intent's id, or the sentence to show. */
	async function confirmAsPayment(): Promise<{ error: string | null; intentId: string | null }> {
		if (!stripe || !elements) return { error: null, intentId: null };
		const result = await confirmCardPayment(stripe, elements, { returnUrl: currentCheckoutReturnUrl() });
		if (result.ok) return { error: null, intentId: result.paymentIntentId };
		// Stripe's own sentence is already in the Payment Element's language; ours is translated here.
		const error = result.message === CARD_NOT_CHARGED_MESSAGE ? tCard("cardNotCharged") : result.message;
		return { error, intentId: null };
	}

	/** Confirms the SetupIntent; the confirmed intent's id, or the sentence to show. */
	async function confirmAsSetup(): Promise<{ error: string | null; intentId: string | null }> {
		if (!stripe || !elements) return { error: null, intentId: null };
		const result = await stripe.confirmSetup({
			elements,
			confirmParams: { return_url: window.location.href },
			redirect: "if_required",
		});
		if (result.error) return { error: result.error.message ?? t("cardNotSaved"), intentId: null };
		return { error: null, intentId: result.setupIntent?.id ?? null };
	}

	return (
		<form onSubmit={handleSubmit} className="space-y-4">
			{children}
			<PaymentElement options={CARD_PAYMENT_ELEMENT_OPTIONS} onReady={() => setReady(true)} />
			{error && (
				<p role="alert" className="text-ui-sm text-destructive">
					{error}
				</p>
			)}
			<Button type="submit" pending={submitting} disabled={!stripe || !ready} className="w-full">
				{submitting ? (pendingLabel ?? t("processing")) : (submitLabel ?? t("pay"))}
			</Button>
		</form>
	);
}
