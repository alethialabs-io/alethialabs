// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE order summary of every Stripe purchase surface — the create-a-team sheet, the upgrade-to-Pro
// sheet, the AI tier sheet and the credit-pack dialog. The caller draws its own product rows (a plan,
// a seat row, a pack); this component draws the part that must read the same everywhere: the net, the
// VAT on its own line, the total charged now, and what each month charges after it.
//
// Prices are VAT-EXCLUSIVE (founder ruling 2026-12-01). The figures are the finalised invoice's
// (lib/billing/checkout-quote.ts) — the amounts the card is charged, to the cent. Before the invoice
// exists, or when Stripe's answer carried no totals, the net comes from the caller's `fallbackNet`
// and the VAT is said, not guessed.

import { formatMoney, type Money } from "@repo/format";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { type CheckoutQuote, vatPercent } from "@/lib/billing/checkout-quote";
import { useFormatLocale } from "@/components/i18n/primitive-words";

interface CheckoutOrderSummaryProps {
	/** The invoice's figures; null until (or unless) Stripe has computed them. */
	quote: CheckoutQuote | null;
	/** The net to show while there is no quote — the catalog's price, before VAT. */
	fallbackNet: Money;
	/** The product rows, drawn above the totals. */
	children: ReactNode;
}

/** The order summary: the caller's product rows, then net, VAT, total and the renewal line. */
export function CheckoutOrderSummary({ quote, fallbackNet, children }: CheckoutOrderSummaryProps) {
	const t = useTranslations("checkout.summary");
	const formatLocale = useFormatLocale();
	const percent = quote ? vatPercent(quote) : null;
	return (
		<div className="border border-border" data-testid="checkout-order-summary">
			<div className="flex items-center justify-between border-b border-border px-4 py-2.5 font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
				<span>{t("product")}</span>
				<span>{t("cost")}</span>
			</div>
			{children}
			<dl className="space-y-1.5 border-t border-border px-4 py-3 text-ui-sm">
				<SummaryRow label={t("subtotal")} value={formatMoney(quote?.net ?? fallbackNet, formatLocale)} />
				<SummaryRow
					label={percent !== null && percent > 0 ? t("vatPercent", { percent }) : t("vat")}
					value={quote ? formatMoney(quote.tax, formatLocale) : t("vatAtPayment")}
				/>
			</dl>
			<div className="flex items-baseline justify-between gap-3 border-t border-border px-4 py-3">
				<span className="text-ui-md font-medium text-text-primary">{t("dueToday")}</span>
				<span className="font-display text-ui-xl font-semibold text-text-primary" data-testid="checkout-total">
					{quote ? formatMoney(quote.total, formatLocale) : t("netPlusVat", { amount: formatMoney(fallbackNet, formatLocale) })}
				</span>
			</div>
			{quote?.renews ? (
				<p className="border-t border-border px-4 py-2.5 text-ui-xs text-text-tertiary">
					{t("renewsMonthly", { total: formatMoney(quote.total, formatLocale) })}
				</p>
			) : null}
		</div>
	);
}

/** One product row of the summary: a name (with an optional detail under it) and its net amount. */
export function SummaryProductRow({ label, detail, amount }: { label: ReactNode; detail?: ReactNode; amount: Money }) {
	const formatLocale = useFormatLocale();
	return (
		<div className="flex items-center justify-between gap-3 px-4 py-3 text-ui-sm">
			<span className="flex flex-col">
				<span className="font-medium text-text-primary">{label}</span>
				{detail ? <span className="text-ui-xs text-text-tertiary">{detail}</span> : null}
			</span>
			<span className="font-mono text-ui-sm text-text-secondary">{formatMoney(amount, formatLocale)}</span>
		</div>
	);
}

/** One label/amount line of the totals block. */
function SummaryRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex items-center justify-between">
			<dt className="text-text-secondary">{label}</dt>
			<dd className="font-mono text-text-secondary">{value}</dd>
		</div>
	);
}
