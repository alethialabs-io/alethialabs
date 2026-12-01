"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Keep Pro" before a gift or guest pass ends (#8019, gift-design SPEC §4): what keeping Pro costs and
// when the first charge falls, then the ordinary upgrade sheet, which declares the payer and opens
// Paddle's checkout. The deferral is the SERVER's: `startCheckout` sees that the organization's Pro is
// held by gifted time and sells Pro with its first charge at the gift's end (a Paddle trial that ends
// then, lib/billing/paddle/checkout.ts). Nothing here decides a price or a date the server does not.
//
// The first charge may land a few hours after the gift's last moment, on that day or the next — never
// before it, so the gift and the subscription never overlap. The copy names the gift's end day.

import { formatMoney, scaleMoney } from "@repo/format";
import { consumerPriceLabel } from "@repo/legal/commerce";
import { planMeta } from "@repo/plan-catalog";
import { Button } from "@repo/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@repo/ui/dialog";
import { noticeDay } from "@/components/gifts/banners/gift-notice-copy";
import { taxExcludedNote } from "@/lib/billing/subscription-price";
import { useLivePlanPrice } from "@/lib/billing/use-live-plan-price";

/** The words of the Keep Pro dialog (SPEC §4). */
export const KEEP_PRO = {
	title: "Keep Pro",
	body: (source: "gift" | "guest_pass") =>
		`Add a payment method now. You won't be charged until the ${source === "gift" ? "gift" : "guest pass"} ends.`,
	plan: "Plan",
	seats: "Seats",
	firstCharge: "First charge",
	vat: "VAT",
	then: "Then",
	everyMonth: "every month",
	firstChargeOn: (amount: string, date: string) => `${amount} on ${date}`,
	firstChargeDate: (date: string) => `On ${date}`,
	add: "Add payment and keep Pro",
	cancel: "Not now",
	fine: (date: string) => `Cancel any time before ${date} and nothing is charged.`,
} as const;

/** The dialog's props. */
interface KeepProDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** When the organization's gifted Pro ends (queued gifts included): the first charge's day. */
	until: string;
	/** What holds the plan now: a gift or a guest pass. */
	source: "gift" | "guest_pass";
	/** The seats the subscription would bill. */
	seats: number;
	/** Opens the purchase (the upgrade sheet). */
	onContinue: () => void;
}

/** "Keep Pro": the first charge and its date, then on to the purchase. */
export function KeepProDialog({ open, onOpenChange, until, source, seats, onContinue }: KeepProDialogProps) {
	const price = useLivePlanPrice("pro");
	const perSeat = planMeta("pro").perSeat;
	const total = price.unitAmount ? (perSeat ? scaleMoney(price.unitAmount, seats) : price.unitAmount) : null;
	const day = noticeDay(until);
	const rows: [string, string][] = [
		[KEEP_PRO.plan, "Pro"],
		[KEEP_PRO.seats, String(seats)],
		[KEEP_PRO.firstCharge, total ? KEEP_PRO.firstChargeOn(formatMoney(total), day) : KEEP_PRO.firstChargeDate(day)],
		// The first charge is net; beside it, the VAT-inclusive price an EU consumer pays (explainer #15).
		...(total ? [[KEEP_PRO.vat, `${taxExcludedNote(total.currency)} · ${consumerPriceLabel(total)}`] satisfies [string, string]] : []),
		[KEEP_PRO.then, KEEP_PRO.everyMonth],
	];
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{KEEP_PRO.title}</DialogTitle>
					<DialogDescription>{KEEP_PRO.body(source)}</DialogDescription>
				</DialogHeader>
				<dl className="overflow-hidden rounded-lg border border-border">
					{rows.map(([term, value]) => (
						<div key={term} className="flex items-baseline justify-between gap-4 border-b border-border px-3 py-2.5 last:border-b-0">
							<dt className="text-ui-sm text-text-tertiary">{term}</dt>
							<dd className="text-ui-md font-medium text-text-primary">{value}</dd>
						</div>
					))}
				</dl>
				<p className="text-ui-sm text-text-tertiary">{KEEP_PRO.fine(day)}</p>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{KEEP_PRO.cancel}
					</Button>
					<Button
						onClick={() => {
							onOpenChange(false);
							onContinue();
						}}
					>
						{KEEP_PRO.add}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
