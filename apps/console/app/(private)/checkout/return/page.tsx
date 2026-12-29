// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The PaymentIntent parameters Stripe appends to a 3-D Secure return, and nothing else. */
const FORWARDED = ["payment_intent", "payment_intent_client_secret", "redirect_status"] as const;

/** The route's title, for the moment before the redirect lands (and for any crawler that reads it). */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("checkout.outcome");
	return pageMetadata({ title: t("title"), description: t("description") });
}

/**
 * `/checkout/return` — where a bank's 3-D Secure page sends a card payment back (the `return_url`
 * `lib/billing/checkout-return.ts` builds). It used to be a page of its own; since the first-run
 * redraw (2026-12-29) the outcome is a notice on Settings › Billing, so this only forwards there with
 * Stripe's parameters, and old links keep working. Only those three parameters are carried: the
 * `next` the purchase started from is not followed, so this cannot be used as an open redirect.
 */
export default async function CheckoutReturnPage({
	searchParams,
}: {
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const params = await searchParams;
	const forward = new URLSearchParams();
	for (const key of FORWARDED) {
		const value = params[key];
		if (typeof value === "string" && value.length > 0) forward.set(key, value);
	}
	const query = forward.toString();
	redirect(`/dashboard/settings/billing${query ? `?${query}` : ""}`);
}
