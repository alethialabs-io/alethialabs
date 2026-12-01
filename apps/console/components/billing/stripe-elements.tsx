"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Stripe <Elements> provider for the Payment Element, themed from the design tokens
// (lib/billing/checkout-theme.ts: packages/brand/src/tokens.css mapped onto Stripe's Appearance API —
// grayscale, squared, Geist loaded into Stripe's iframe). Light/dark follows next-themes. Wrap a
// <BillingCheckoutForm> or <PaymentForm> in this with the intent's clientSecret.

import { Elements } from "@stripe/react-stripe-js";
import type { StripeElementsOptions } from "@stripe/stripe-js";
import { useTheme } from "next-themes";
import type { ReactNode } from "react";
import { STRIPE_TOKEN_FONTS, stripeTokenAppearance } from "@/lib/billing/checkout-theme";
import { getStripePromise } from "@/lib/billing/stripe-client";

/** The Elements options for an intent: the token appearance for the current theme, and Geist. */
function elementsOptions(clientSecret: string, dark: boolean): StripeElementsOptions {
	return { clientSecret, appearance: stripeTokenAppearance(dark), fonts: STRIPE_TOKEN_FONTS };
}

/**
 * The Elements provider every card surface renders inside. A light/dark switch changes `appearance`,
 * which react-stripe-js passes on to the mounted Elements (`elements.update`); the clientSecret is
 * fixed for the provider's life.
 */
export function StripeElementsProvider({
	clientSecret,
	children,
}: {
	clientSecret: string;
	children: ReactNode;
}) {
	const { resolvedTheme } = useTheme();
	const dark = resolvedTheme === "dark";
	return (
		<Elements stripe={getStripePromise()} options={elementsOptions(clientSecret, dark)}>
			{children}
		</Elements>
	);
}
