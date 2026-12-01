// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";
import { pageMetadata } from "@/lib/seo/page-metadata";

// The page is a client component (it reads the PaymentIntent with Stripe.js), so the route's title
// lives here.
export const metadata = pageMetadata({
	title: "Payment",
	description: "Where your bank sends you back after confirming a card payment.",
});

/**
 * The frame for `/checkout/return`: the same card the sign-in and CLI hand-off screens use. A bank's
 * 3-D Secure page sends the browser here with nothing else on screen, so the purchase sheet's shell
 * is not around it.
 */
export default function CheckoutReturnLayout({ children }: { children: React.ReactNode }) {
	return (
		<AuthShell>
			<AuthCard>{children}</AuthCard>
		</AuthShell>
	);
}
