// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The order summary an INLINE Paddle checkout shows beside Paddle's payment frame (CHECKOUT_UI
// prototype, lib/billing/checkout-ui.ts). The inline frame "doesn't include a breakdown of items or
// totals" (developer.paddle.com/build/checkout/build-branded-inline-checkout) — the page renders them
// from the `checkout.loaded` / `checkout.updated` events, whose `data` is read here.
//
// Paddle.js hands the event over as untyped data from a third-party script, so it is PARSED, never
// cast: a shape that does not match yields null, and the sheet keeps its last good summary (or its
// skeleton) rather than rendering a wrong figure. Amounts arrive as numbers in MAJOR units
// (`"total": 32.66` in Paddle's own event examples) and leave as `Money` in minor units, through
// @repo/format's `moneyFromMajor`, so a zero-decimal currency is not multiplied by 100.

import { type Money, moneyFromMajor } from "@repo/format";
import { z } from "zod";

const totalsSchema = z.object({
	subtotal: z.number(),
	tax: z.number(),
	total: z.number(),
	discount: z.number().optional(),
});

const itemSchema = z.object({
	price_name: z.string().nullable().optional(),
	quantity: z.number().int(),
	product: z.object({ name: z.string() }).optional(),
	billing_cycle: z.object({ interval: z.string(), frequency: z.number() }).nullable().optional(),
	trial_period: z.object({ interval: z.string(), frequency: z.number() }).nullable().optional(),
	totals: totalsSchema,
});

const checkoutDataSchema = z.object({
	currency_code: z.string().length(3),
	items: z.array(itemSchema),
	totals: totalsSchema,
	recurring_totals: totalsSchema.nullable().optional(),
});

/** One line of the summary: what, how many, and its subtotal before tax. */
export interface PaddleSummaryLine {
	name: string;
	quantity: number;
	subtotal: Money;
	/** "month", "year" — the billing interval, when the line recurs. */
	interval: string | null;
	/** A trial before the first charge, e.g. "14 days", when the line has one. */
	trial: string | null;
}

/** What the sheet shows: lines, then net, tax and the amount due today, and the recurring total. */
export interface PaddleOrderSummary {
	lines: PaddleSummaryLine[];
	subtotal: Money;
	discount: Money | null;
	tax: Money;
	/** Due today. Zero when a trial (or a gift's deferred start) defers the first charge. */
	total: Money;
	/** What each renewal charges, when anything recurs. */
	recurringTotal: Money | null;
}

/** A trial period as words: `{ interval: "day", frequency: 14 }` → "14 days". */
function trialWords(trial: { interval: string; frequency: number }): string {
	return `${trial.frequency} ${trial.interval}${trial.frequency === 1 ? "" : "s"}`;
}

/** Reads a Paddle.js checkout event's `data` into the summary, or null when it is not that shape. */
export function paddleOrderSummary(data: unknown): PaddleOrderSummary | null {
	const parsed = checkoutDataSchema.safeParse(data);
	if (!parsed.success) return null;
	const d = parsed.data;
	const cur = d.currency_code;
	return {
		lines: d.items.map((item) => ({
			name: item.product?.name ?? item.price_name ?? "Item",
			quantity: item.quantity,
			subtotal: moneyFromMajor(item.totals.subtotal, cur),
			interval: item.billing_cycle?.interval ?? null,
			trial: item.trial_period ? trialWords(item.trial_period) : null,
		})),
		subtotal: moneyFromMajor(d.totals.subtotal, cur),
		discount: d.totals.discount ? moneyFromMajor(d.totals.discount, cur) : null,
		tax: moneyFromMajor(d.totals.tax, cur),
		total: moneyFromMajor(d.totals.total, cur),
		recurringTotal: d.recurring_totals ? moneyFromMajor(d.recurring_totals.total, cur) : null,
	};
}
