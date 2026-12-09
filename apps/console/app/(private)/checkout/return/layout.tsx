// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import type React from "react";
import { AuthCard, AuthShell } from "@/components/auth/auth-shell";
import { pageMetadata } from "@/lib/seo/page-metadata";

/**
 * The route's title, in the interface language. The page is a client component (it reads the
 * PaymentIntent with Stripe.js), so the title lives here.
 */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("checkout.return");
	return pageMetadata({ title: t("title"), description: t("description") });
}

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
