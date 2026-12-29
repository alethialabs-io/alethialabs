"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The persistent "What's included" column of the purchase flow — a check + bold title +
// sub-label per plan inclusion, from the shared catalog (so it never drifts from
// pricing). Stays put while the right panel swaps name → payment.

import { Check, ExternalLink } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { env } from "next-runtime-env";
import { money } from "@repo/format";
import { consumerGrossPrice } from "@repo/legal/commerce";
import {
	checkoutFeaturesIn,
	localizePlan,
	type PlanCatalogEntry,
	RUNNER_MINUTE_OVERAGE_PER_1000,
	type SupportedCurrency,
} from "@repo/plan-catalog";
import { cn } from "@repo/ui/utils";

/**
 * The plan's "What's included" list. `currency` is the buyer's: a line that states an amount (the
 * extra-minute rate) states it in that currency, so the rail never quotes dollars beside a euro order.
 * `consumer` is true when the plan price beside it is shown with VAT for an EU consumer: the rate is
 * then stated on the same basis, its gross figure from the one consumer-VAT helper
 * (`consumerGrossPrice`, applied to the rate per 1000 minutes so no fraction of a cent is lost).
 */
export function PlanChecklist({
	meta,
	currency = "usd",
	consumer = false,
	className,
}: {
	meta: PlanCatalogEntry;
	currency?: SupportedCurrency;
	consumer?: boolean;
	className?: string;
}) {
	const t = useTranslations("billing.planChecklist");
	const locale = useLocale();
	const consumerGrossPer1000 = consumer
		? consumerGrossPrice(money(RUNNER_MINUTE_OVERAGE_PER_1000[currency], currency)).minor
		: null;
	const features = checkoutFeaturesIn(localizePlan(meta, locale), currency, { locale, consumerGrossPer1000 });
	const base = env("NEXT_PUBLIC_LEGAL_URL") ?? "https://alethialabs.io";
	const pricingUrl = `${base.replace(/\/+$/, "")}/pricing`;

	return (
		<div className={cn("flex flex-col", className)}>
			<span className="vx-eyebrow">{t("whatsIncluded")}</span>
			<ul className="mt-4 space-y-4">
				{features.map((f) => (
					<li key={f.title} className="flex gap-2.5">
						<Check
							size={15}
							strokeWidth={2.4}
							className="mt-0.5 shrink-0 text-text-tertiary"
						/>
						<div className="flex flex-col">
							<span className="text-ui-md font-medium text-text-primary">
								{f.title}
							</span>
							<span className="text-ui-xs leading-snug text-text-tertiary">
								{f.detail}
							</span>
						</div>
					</li>
				))}
			</ul>
			<a
				href={pricingUrl}
				target="_blank"
				rel="noreferrer"
				className="mt-5 inline-flex items-center gap-1.5 text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
			>
				{t("learnMore")}
				<ExternalLink size={12} />
			</a>
		</div>
	);
}
