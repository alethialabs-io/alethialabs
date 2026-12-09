"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The consumer's immediate-start checkbox (lib/billing/immediate-start.ts): an UNTICKED box beside the
// request and acknowledgement the Consumer rights page promises, in the consumer's language. Every
// purchase surface renders it for a consumer before the intent is created, and keeps its Continue
// disabled until it is ticked: the intent action refuses a consumer order without it.
//
// Presentational: the caller's form owns the value (react-hook-form `Controller`), so it is validated
// and submitted with the rest of that step.
//
// THE TEXT IS NOT A CATALOGUE MESSAGE. Both languages live in @repo/legal (`IMMEDIATE_START_REQUEST`,
// beside the order button's statutory label), worded as the Consumer rights page and the order
// confirmation quote them; only the moment of consent is recorded on the order, never the sentence.
// A buyer billed in Bulgaria always reads it in Bulgarian (ЗЗП); anyone else reads it in the
// interface language, so a Bulgarian interface never shows the one sentence that binds them in English.

import { type ConsumerLocale, consumerLocaleFor, immediateStartRequest, orderButtonLabel } from "@repo/legal/commerce";
import { Checkbox } from "@repo/ui/checkbox";
import { useLocale } from "next-intl";
import { useId } from "react";
import type { Locale } from "@/i18n/locales";

/** What a purchase surface needs to ask a consumer: the language and whether the purchase renews. */
export interface ImmediateStartAsk {
	/** The consumer's language — Bulgarian for a buyer billed in Bulgaria (`consumerLocaleFor`). */
	locale: ConsumerLocale;
	/** A subscription (`periodic`) or a one-time purchase such as an AI credit pack (`oneTime`). */
	purchase: "periodic" | "oneTime";
}

/**
 * The ask for a payer of `capacity` billed in `billingCountry`, or null when there is none to make —
 * an organization, which has no statutory withdrawal right.
 */
export function immediateStartAskFor(
	capacity: string | null | undefined,
	billingCountry: string | null | undefined,
	purchase: ImmediateStartAsk["purchase"],
): ImmediateStartAsk | null {
	if (capacity !== "consumer") return null;
	return { locale: consumerLocaleFor(billingCountry), purchase };
}

/**
 * The language a consumer's statutory texts are shown in: Bulgarian when they are billed in Bulgaria
 * (`ask.locale`) or the interface is in Bulgarian, English otherwise. Both texts are @repo/legal's.
 */
export function consentLocaleFor(ask: ImmediateStartAsk, uiLocale: Locale = "en"): ConsumerLocale {
	return ask.locale === "bg-BG" || uiLocale === "bg" ? "bg-BG" : "en";
}

/**
 * The order button's label for this payer: the CRD art. 8(2) / ЗЗП formulation for a consumer, in
 * their language (see {@link consentLocaleFor}; pass the interface locale as `uiLocale`), and the
 * surface's own verb (`organizationLabel`, already in the interface language) for an organization.
 */
export function orderLabelFor(
	ask: ImmediateStartAsk | null,
	organizationLabel: string,
	uiLocale: Locale = "en",
): string {
	return ask ? orderButtonLabel("consumer", consentLocaleFor(ask, uiLocale)) : organizationLabel;
}

/** The unticked checkbox and its sentence. */
export function ImmediateStartConsentField({
	ask,
	checked,
	onCheckedChange,
	disabled = false,
}: {
	ask: ImmediateStartAsk;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
}) {
	// The sentence IS the box's accessible name: named explicitly, not left to the wrapping label.
	const textId = useId();
	const locale = consentLocaleFor(ask, useLocale());
	return (
		<label className="flex items-start gap-2.5 rounded-lg border border-border px-4 py-3 text-ui-sm leading-relaxed text-text-secondary">
			<Checkbox
				className="mt-0.5"
				aria-labelledby={textId}
				checked={checked}
				disabled={disabled}
				onCheckedChange={(v) => onCheckedChange(v === true)}
			/>
			<span id={textId} lang={locale === "bg-BG" ? "bg" : "en"}>
				{immediateStartRequest(locale, ask.purchase)}
			</span>
		</label>
	);
}
