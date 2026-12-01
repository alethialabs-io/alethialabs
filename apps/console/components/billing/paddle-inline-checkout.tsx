"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Paddle's checkout INLINE in our purchase sheet (CHECKOUT_UI=paddle-inline, lib/billing/checkout-ui.ts).
// The sheet keeps its own chrome — plan strip, heading, back link, our order summary — and Paddle's
// frame takes only what a merchant of record must own: the buyer's email/address confirmation, the
// payment method and the pay button. The summary is Paddle's own arithmetic (items, net, tax, total)
// read from `checkout.loaded` / `checkout.updated` (lib/billing/paddle-checkout-summary.ts), so the
// figures beside the frame are the figures the frame will charge — never a catalog price of ours.
//
// The frame's colours, corners and sizes come from the ACCOUNT's checkout style
// (scripts/paddle-checkout-style.ts applies PADDLE_CHECKOUT_STYLE); this component picks only the mode
// (light/dark, from next-themes at the moment the frame opens).

import { formatMoney } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Skeleton } from "@repo/ui/skeleton";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";
import type { PaddleOrderSummary } from "@/lib/billing/paddle-checkout-summary";
import { dismissPaddleCheckout, openPaddleInlineCheckout } from "@/lib/billing/paddle-js";

/** The class Paddle.js renders its iframe into (`settings.frameTarget` takes a class name, no dot). */
const FRAME_TARGET = "alethia-paddle-inline-frame";

/** What the server's `startCheckout` answered on the Paddle rail. */
export interface PaddleInlineStart {
	transactionId: string;
	clientToken: string;
	environment: "sandbox" | "live";
}

interface PaddleInlineCheckoutProps {
	start: PaddleInlineStart;
	/** Paddle reported `checkout.completed`. The webhook activates the purchase. */
	onCompleted: () => void;
	/** The buyer left the frame without paying (our Back link, or Paddle closed it). */
	onBack: () => void;
	/** The label of our Back link. */
	backLabel?: string;
}

/** Our order summary (from Paddle's figures) above Paddle's inline payment frame. */
export function PaddleInlineCheckout({ start, onCompleted, onBack, backLabel = "← Back" }: PaddleInlineCheckoutProps) {
	const { resolvedTheme } = useTheme();
	const [summary, setSummary] = useState<PaddleOrderSummary | null>(null);
	const [failed, setFailed] = useState(false);
	const theme = resolvedTheme === "dark" ? "dark" : "light";

	// Opened once per transaction (and mode); torn down silently when the sheet moves on, so leaving
	// is not reported as a closed checkout.
	useEffect(() => {
		let active = true;
		openPaddleInlineCheckout({
			...start,
			frameTarget: FRAME_TARGET,
			theme,
			onSummary: (next) => active && setSummary(next),
			onCompleted,
			onClosed: onBack,
		}).catch(() => active && setFailed(true));
		return () => {
			active = false;
			dismissPaddleCheckout();
		};
		// The callbacks are the sheet's and may change identity every render; the frame must not reopen.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [start.transactionId, start.clientToken, start.environment, theme]);

	if (failed) {
		return (
			<div className="space-y-3">
				<p className="border border-border bg-surface-sunken px-4 py-3 text-ui-sm text-text-secondary">
					The payment form couldn&apos;t load. Check that nothing in your browser is blocking
					cdn.paddle.com, then try again.
				</p>
				<Button variant="outline" className="w-full" onClick={onBack}>
					Back
				</Button>
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1">
			<button
				type="button"
				onClick={onBack}
				className="shrink-0 text-left text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
			>
				{backLabel}
			</button>
			<OrderSummary summary={summary} />
			{/* Paddle renders its iframe here. Its footer ("Paddle is the merchant of record …") must stay
			    visible, so the container is never clipped. */}
			<div className={`${FRAME_TARGET} min-h-[450px] shrink-0`} />
		</div>
	);
}

/** Paddle's figures as our summary table: lines, net, tax, due today, and what each renewal charges. */
function OrderSummary({ summary }: { summary: PaddleOrderSummary | null }) {
	if (!summary) {
		return (
			<div role="status" aria-busy="true" className="space-y-2">
				<span className="sr-only">Loading the order summary</span>
				<Skeleton className="h-10 w-full" />
				<Skeleton className="h-24 w-full" />
			</div>
		);
	}
	const recurringLine = summary.lines.find((line) => line.interval !== null);
	return (
		<div className="shrink-0 border border-border">
			<div className="flex items-center justify-between border-b border-border px-4 py-2.5 font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
				<span>Product</span>
				<span>Cost</span>
			</div>
			{summary.lines.map((line) => (
				<div key={line.name} className="flex items-center justify-between px-4 py-3 text-ui-sm">
					<span className="flex flex-col">
						<span className="font-medium text-text-primary">{line.name}</span>
						<span className="text-ui-xs text-text-tertiary">
							{line.quantity === 1 ? "1 seat" : `${line.quantity} seats`}
							{line.trial ? ` · first charge after ${line.trial}` : ""}
						</span>
					</span>
					<span className="font-mono text-ui-sm text-text-secondary">{formatMoney(line.subtotal)}</span>
				</div>
			))}
			<div className="space-y-1.5 border-t border-border px-4 py-3 text-ui-sm">
				<SummaryRow label="Subtotal" value={formatMoney(summary.subtotal)} />
				{summary.discount ? <SummaryRow label="Discount" value={`−${formatMoney(summary.discount)}`} /> : null}
				<SummaryRow label="Tax" value={formatMoney(summary.tax)} />
			</div>
			<div className="flex items-baseline justify-between gap-3 border-t border-border px-4 py-3">
				<span className="text-ui-md font-medium text-text-primary">Due today</span>
				<span className="font-display text-ui-xl font-semibold text-text-primary">{formatMoney(summary.total)}</span>
			</div>
			{summary.recurringTotal && recurringLine ? (
				<p className="border-t border-border px-4 py-2.5 text-ui-xs text-text-tertiary">
					Then {formatMoney(summary.recurringTotal)} per {recurringLine.interval}, tax included, until you cancel.
				</p>
			) : null}
		</div>
	);
}

/** One label/amount row of the summary's totals block. */
function SummaryRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex items-center justify-between">
			<span className="text-text-secondary">{label}</span>
			<span className="font-mono text-text-secondary">{value}</span>
		</div>
	);
}
