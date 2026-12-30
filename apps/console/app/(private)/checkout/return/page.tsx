// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getViewer } from "@/lib/auth/owner";
import { orgSlugOfNext, safeNextPath } from "@/lib/billing/checkout-return";
import { getServiceDb } from "@/lib/db";
import { member, organization } from "@/lib/db/schema";
import { pageMetadata } from "@/lib/seo/page-metadata";

/** The route's title, for the moment before the redirect lands (and for any crawler that reads it). */
export async function generateMetadata(): Promise<Metadata> {
	const t = await getTranslations("checkout.outcome");
	return pageMetadata({ title: t("title"), description: t("description") });
}

/** The PaymentIntent parameters Stripe appends to a 3-D Secure return. */
const FORWARDED = ["payment_intent", "payment_intent_client_secret", "redirect_status"] as const;

/** Whether the signed-in person is an active member of the organization with this slug. */
async function isMemberOf(slug: string): Promise<boolean> {
	const viewer = await getViewer();
	if (!viewer) return false;
	const [row] = await getServiceDb()
		.select({ id: organization.id })
		.from(member)
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.where(and(eq(member.userId, viewer.id), eq(member.status, "active"), eq(organization.slug, slug)))
		.limit(1);
	return Boolean(row);
}

/**
 * `/checkout/return` — where a bank's 3-D Secure page sends a card payment back (the `return_url`
 * `lib/billing/checkout-return.ts` builds). The outcome is a notice on Settings › Billing, so this
 * forwards there: to the billing page of the organization the purchase was made on (the first segment
 * of `next`, when the person is a member of it), else the active organization's. It carries Stripe's
 * three parameters and `back`, the same-origin page the purchase started on, so a purchase whose sheet
 * resumes where it was opened (a new organization's setup) keeps its way back.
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
	const rawNext = typeof params.next === "string" ? params.next : null;
	const next = safeNextPath(rawNext);
	const slug = orgSlugOfNext(rawNext);
	const target = slug && (await isMemberOf(slug)) ? `/${slug}/~/settings/billing` : "/dashboard/settings/billing";
	if (next !== "/" && next.split("?")[0] !== target) forward.set("back", next);
	const query = forward.toString();
	redirect(`${target}${query ? `?${query}` : ""}`);
}
