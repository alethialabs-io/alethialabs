"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The AI credit-pack top-up dialog. Credit packs are ONE-TIME top-ups that stack on a PAID
// AI plan and never expire (independent of the subscription); a free org sees an
// upgrade-first panel instead — packs are priced above the plans' included rate, so the
// plan is always the better first dollar (mirrors the server guard on
// createCreditPackIntent). Pick a pack → raise a one-time invoice (createCreditPackIntent
// → the ad-hoc-invoice path) → confirm inline through the SHARED embedded <PaymentForm>
// (mode="payment": the Payment Element, card only, under our own order summary — the finalised
// invoice's net, VAT and total) → refresh the purchased balance. Owner-gated server-side. Gated behind
// the same `paidTiersEnabled` switch as the tier chooser: until the deployment mints its
// Stripe AI prices the packs render disabled ("Coming soon").
//
// A CONSUMER is asked first (lib/billing/immediate-start.ts): picking a pack opens a step with the
// unticked immediate-start box, and the invoice is raised only once it is ticked — the intent action
// refuses a consumer without it. The org's declared capacity is read when the dialog opens
// (`getDeclaredPayer`); the order button then reads "Order with an obligation to pay".

import { zodResolver } from "@hookform/resolvers/zod";
import { formatMoney, money } from "@repo/format";
import { useEffect, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
	type AiUsageSummary,
	createCreditPackIntent,
	getAiUsageSummary,
} from "@/app/server/actions/billing";
import { startCheckout } from "@/app/server/actions/checkout";
import { getDeclaredPayer } from "@/app/server/actions/legal";
import { CheckoutOrderSummary, SummaryProductRow } from "@/components/billing/checkout-order-summary";
import {
	type ImmediateStartAsk,
	ImmediateStartConsentField,
	immediateStartAskFor,
	orderLabelFor,
} from "@/components/billing/immediate-start-consent";
import { PaymentForm } from "@/components/billing/payment-form";
import { StripeElementsProvider } from "@/components/billing/stripe-elements";
import { track } from "@/lib/analytics/track";
import { AI_CREDIT_PACKS, type CreditPack } from "@/lib/billing/ai-credits";
import type { CheckoutQuote } from "@/lib/billing/checkout-quote";
import { IMMEDIATE_START_CONSENT, type ImmediateStartConsent } from "@/lib/billing/immediate-start";
import {
	billingIntentErrorMessage,
	CHECKOUT_CLOSED_MESSAGE,
	checkoutErrorMessage,
} from "@/lib/billing/intent-error";
import { openPaddleCheckout } from "@/lib/billing/paddle-js";
import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";

interface CreditPackDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Called after a confirmed purchase so the caller can refetch its AI summary. */
	onPurchased?: () => void;
	/**
	 * Called when a free-tier org picks "Upgrade AI plan" from the upgrade-first panel
	 * (after this dialog closes) — callers wire it to their mounted UpgradeAiSheet.
	 */
	onUpgradeInstead?: () => void;
}

/**
 * Format a USD-cent amount as a plain dollar figure (packs are billed in USD).
 *
 * `formatMoney` rather than a local `$${cents / 100}`: the hand-rolled form dropped a trailing
 * zero, so a $12.50 pack read `$12.5` here and `$12.50` on the invoice for the same purchase.
 *
 * USD because the pack's invoice is raised in USD: `createCreditPackIntent` pins `currency: "usd"`
 * on both the draft invoice and its line (`app/server/actions/billing.ts`).
 */
function usd(cents: number): string {
	return formatMoney(cents, "USD");
}

/** The pack with the lowest $/credit (the "Best value" badge). */
const BEST_VALUE_PACK_ID = AI_CREDIT_PACKS.reduce((best, p) =>
	p.amountCents / p.credits < best.amountCents / best.credits ? p : best,
).id;

/**
 * The credit-pack top-up dialog. Self-fetches the AI summary on open for the current purchased
 * balance + the `paidTiersEnabled` gate, lists the packs, and runs the chosen pack through the
 * shared embedded PaymentForm. No subscription — a single invoice per purchase.
 */
export function CreditPackDialog({
	open,
	onOpenChange,
	onPurchased,
	onUpgradeInstead,
}: CreditPackDialogProps) {
	const router = useRouter();
	const [summary, setSummary] = useState<AiUsageSummary | null>(null);
	const [pack, setPack] = useState<CreditPack | null>(null);
	const [clientSecret, setClientSecret] = useState<string | null>(null);
	// The pack invoice's net, VAT and total, for the summary above the card.
	const [quote, setQuote] = useState<CheckoutQuote | null>(null);
	const [error, setError] = useState<string | null>(null);
	// A consumer's immediate-start ask, from the org's declared capacity; null for an organization.
	// `undefined` until the declaration has been read.
	const [ask, setAsk] = useState<ImmediateStartAsk | null | undefined>(undefined);
	// The consumer chose a pack and is on the consent step: no invoice exists yet.
	const [awaitingConsent, setAwaitingConsent] = useState(false);

	useEffect(() => {
		if (!open) return;
		let alive = true;
		getAiUsageSummary()
			.then((s) => alive && setSummary(s))
			.catch(() => {
				/* best-effort — the list just shows skeletons */
			});
		getDeclaredPayer()
			.then((p) => alive && setAsk(immediateStartAskFor(p.capacity, p.billingCountry, "oneTime")))
			.catch(() => {
				// Unknown: no box is shown, and the intent action — which reads the declaration itself —
				// refuses a consumer without the consent. A refusal, never a consumer order without it.
				if (alive) setAsk(null);
			});
		return () => {
			alive = false;
		};
	}, [open]);

	/** Reset transient state (called on close). */
	function reset() {
		setPack(null);
		setClientSecret(null);
		setQuote(null);
		setError(null);
		setAwaitingConsent(false);
	}

	function handleOpenChange(next: boolean) {
		if (!next) reset();
		onOpenChange(next);
	}

	/**
	 * A pack was picked: a consumer goes to the consent step first; anyone else straight on to the
	 * invoice and the embedded payment form.
	 */
	function choose(next: CreditPack) {
		setPack(next);
		setClientSecret(null);
		setQuote(null);
		setError(null);
		track("upgrade_started", { plan: `credits_${next.id}`, context: "credit_pack_dialog" });
		if (ask) {
			setAwaitingConsent(true);
			return;
		}
		void purchase(next, null);
	}

	/** Raise the one-time invoice for `next` — carrying a consumer's consent — and reveal the payment form. */
	async function purchase(next: CreditPack, immediateStart: ImmediateStartConsent | null) {
		setAwaitingConsent(false);
		try {
			// `startCheckout` routes by provider: Paddle opens its overlay on a server-created one-time
			// transaction (O6); Stripe answers "stripe" and the invoice + card form continue as before.
			const started = await startCheckout({ item: { kind: "credit_pack", packId: next.id } });
			if (!started.ok) {
				setError(checkoutErrorMessage(started.error));
				return;
			}
			if (started.data.provider === "paddle") {
				await openPaddleCheckout({
					...started.data,
					onCompleted: () => handleSuccess(next),
					onClosed: () => setError(CHECKOUT_CLOSED_MESSAGE),
				});
				return;
			}
			const intent = await createCreditPackIntent(
				next.id,
				immediateStart ? { immediateStart } : undefined,
			);
			setQuote(intent.quote);
			setClientSecret(intent.clientSecret);
		} catch (e) {
			setError(billingIntentErrorMessage(e));
		}
	}

	/**
	 * Invoice paid — the webhook grants the credits; refresh the balance and close. `paid` names the
	 * pack when the caller holds it directly (Paddle's callback outlives the render that chose it).
	 */
	function handleSuccess(paid: CreditPack | null = pack) {
		onPurchased?.();
		router.refresh();
		toast.success(
			paid ? `Added ${paid.credits.toLocaleString("en-US")} AI credits.` : "Credits added.",
		);
		handleOpenChange(false);
	}

	const paidTiersEnabled = summary?.paidTiersEnabled ?? false;
	// Packs top up a PAID plan — a free org gets pointed at the upgrade instead.
	const freeTier = summary !== null && summary.tier === "ai_free";

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{pack ? "Confirm your purchase" : "Buy AI credits"}</DialogTitle>
					<DialogDescription>
						{pack
							? `${pack.credits.toLocaleString("en-US")} credits for ${usd(pack.amountCents)} excl. VAT. One-time — they stack on your plan and never expire.`
							: freeTier
								? "Credit packs top up a paid AI plan."
								: "A one-time purchase. Credits never expire and stack on top of your plan's included usage."}
					</DialogDescription>
				</DialogHeader>

				{pack && awaitingConsent && ask ? (
					<ConsentStep
						ask={ask}
						onContinue={(consent) => void purchase(pack, consent)}
						onBack={() => {
							setPack(null);
							setAwaitingConsent(false);
						}}
					/>
				) : pack ? (
					<PurchaseStep
						pack={pack}
						ask={ask ?? null}
						clientSecret={clientSecret}
						quote={quote}
						error={error}
						onSuccess={() => handleSuccess()}
						onError={setError}
						onBack={() => {
							setPack(null);
							setClientSecret(null);
							setQuote(null);
							setError(null);
						}}
					/>
				) : freeTier ? (
					<UpgradeFirst
						onUpgrade={() => {
							handleOpenChange(false);
							onUpgradeInstead?.();
						}}
					/>
				) : (
					<PackList
						summary={ask === undefined ? null : summary}
						paidTiersEnabled={paidTiersEnabled}
						onChoose={choose}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}

/** The free-tier panel: packs need a paid plan first (plans include far more usage per
 *  dollar than packs, so the upgrade is always the better first step). */
function UpgradeFirst({ onUpgrade }: { onUpgrade: () => void }) {
	return (
		<div className="space-y-3">
			<p className="rounded-lg border border-border bg-surface-sunken px-4 py-3 text-ui-sm leading-relaxed text-text-secondary">
				Top-up credits are available on AI Plus and AI Max. A paid plan includes far
				more usage per dollar than a pack — upgrade first, then top up if you still
				run out.
			</p>
			<Button type="button" className="w-full" onClick={onUpgrade}>
				Upgrade AI plan
			</Button>
		</div>
	);
}

/** The pack picker — a row per pack, gated behind `paidTiersEnabled` ("Coming soon"). */
function PackList({
	summary,
	paidTiersEnabled,
	onChoose,
}: {
	summary: AiUsageSummary | null;
	paidTiersEnabled: boolean;
	onChoose: (pack: CreditPack) => void;
}) {
	if (!summary) {
		return (
			<div className="space-y-2">
				{AI_CREDIT_PACKS.map((p) => (
					<Skeleton key={p.id} className="h-14 w-full" />
				))}
			</div>
		);
	}
	return (
		<div className="space-y-3">
			<div className="space-y-2">
				{AI_CREDIT_PACKS.map((p) => (
					<button
						key={p.id}
						type="button"
						disabled={!paidTiersEnabled}
						onClick={() => onChoose(p)}
						className={cn(
							"flex w-full items-center justify-between rounded-lg border border-border bg-surface px-4 py-3 text-left transition-colors",
							paidTiersEnabled
								? "hover:border-border-strong"
								: "cursor-not-allowed opacity-60",
						)}
					>
						<span className="flex items-center gap-2">
							<span className="flex flex-col">
								<span className="text-ui-md font-medium text-text-primary">
									{p.credits.toLocaleString("en-US")} credits
								</span>
								<span className="font-mono text-ui-2xs text-text-tertiary">
									One-time top-up
								</span>
							</span>
							{p.id === BEST_VALUE_PACK_ID && paidTiersEnabled && (
								<Badge variant="secondary" className="font-mono text-ui-3xs uppercase">
									Best value
								</Badge>
							)}
						</span>
						<span className="flex items-center gap-2">
							{!paidTiersEnabled && (
								<Badge variant="outline" className="font-mono text-ui-3xs uppercase">
									Coming soon
								</Badge>
							)}
							<span className="font-mono text-ui-md text-text-secondary">
								{usd(p.amountCents)}
							</span>
						</span>
					</button>
				))}
			</div>
			<div className="flex items-center justify-between border-t border-border pt-3 text-ui-sm text-text-tertiary">
				<span>Current balance</span>
				<span className="font-mono text-text-secondary">
					{summary.purchasedBalance.toLocaleString("en-US")} credits
				</span>
			</div>
			<p className="text-ui-xs leading-relaxed text-text-tertiary">
				Prices exclude VAT. Packs are priced above your plan&apos;s included rate — if
				you hit limits often, upgrading your AI plan is the better deal.
			</p>
		</div>
	);
}

const consentSchema = z.object({ startNow: z.boolean() });

/**
 * A consumer's step between the pack and its invoice: the unticked immediate-start box, and Continue
 * disabled until it is ticked. Nothing is raised before it — the intent carries the consent.
 */
function ConsentStep({
	ask,
	onContinue,
	onBack,
}: {
	ask: ImmediateStartAsk;
	onContinue: (consent: ImmediateStartConsent) => void;
	onBack: () => void;
}) {
	const form = useForm<z.infer<typeof consentSchema>>({
		resolver: zodResolver(consentSchema),
		defaultValues: { startNow: false },
	});
	const startNow = useWatch({ control: form.control, name: "startNow" });
	return (
		<form
			className="space-y-3"
			onSubmit={form.handleSubmit((values) => {
				if (values.startNow) onContinue(IMMEDIATE_START_CONSENT);
			})}
		>
			<Controller
				control={form.control}
				name="startNow"
				render={({ field }) => (
					<ImmediateStartConsentField ask={ask} checked={field.value} onCheckedChange={field.onChange} />
				)}
			/>
			<Button type="submit" className="w-full" disabled={!startNow}>
				Continue to payment
			</Button>
			<button
				type="button"
				onClick={onBack}
				className="w-full text-center text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
			>
				← Choose a different pack
			</button>
		</form>
	);
}

/** The confirm step — our order summary and the shared embedded PaymentForm for the raised invoice. */
function PurchaseStep({
	pack,
	ask,
	clientSecret,
	quote,
	error,
	onSuccess,
	onError,
	onBack,
}: {
	pack: CreditPack;
	/** A consumer's ask: the order button then carries the payment-obligation label. */
	ask: ImmediateStartAsk | null;
	clientSecret: string | null;
	quote: CheckoutQuote | null;
	error: string | null;
	onSuccess: () => void;
	onError: (message: string) => void;
	onBack: () => void;
}) {
	if (error) {
		return (
			<div className="space-y-3">
				<p className="rounded-lg border border-border bg-surface-sunken px-4 py-3 text-ui-sm text-text-secondary">
					{error}
				</p>
				<Button variant="outline" className="w-full" onClick={onBack}>
					Back
				</Button>
			</div>
		);
	}
	if (!clientSecret) {
		return (
			<div className="space-y-3">
				<Skeleton className="h-10 w-full" />
				<Skeleton className="h-24 w-full" />
			</div>
		);
	}
	return (
		<div className="space-y-3">
			<StripeElementsProvider clientSecret={clientSecret}>
				<PaymentForm
					mode="payment"
					submitLabel={orderLabelFor(ask, quote ? `Pay ${formatMoney(quote.total)}` : "Pay")}
					onSuccess={onSuccess}
					onError={onError}
				>
					{/* USD: the pack's invoice is raised in USD (createCreditPackIntent). */}
					<CheckoutOrderSummary quote={quote} fallbackNet={money(pack.amountCents, "usd")}>
						<SummaryProductRow
							label={`${pack.credits.toLocaleString("en-US")} AI credits`}
							detail="One-time · never expire"
							amount={quote?.net ?? money(pack.amountCents, "usd")}
						/>
					</CheckoutOrderSummary>
				</PaymentForm>
			</StripeElementsProvider>
			<button
				type="button"
				onClick={onBack}
				className="w-full text-center text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
			>
				← Choose a different pack
			</button>
		</div>
	);
}
