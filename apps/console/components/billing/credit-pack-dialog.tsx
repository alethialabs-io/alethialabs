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
import { type DateLocale, formatMoney, money } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { useRouter } from "next/navigation";
import { notify } from "@repo/ui/notify";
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
import { AI_CREDIT_PACKS, type CreditPack, packAmountMinor } from "@/lib/billing/ai-credits";
import { rpcClient } from "@/lib/rpc/client";
import type { SupportedCurrency } from "@repo/plan-catalog";
import type { CheckoutQuote } from "@/lib/billing/checkout-quote";
import { IMMEDIATE_START_CONSENT, type ImmediateStartConsent } from "@/lib/billing/immediate-start";
import {
	billingIntentErrorMessage,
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
import { useFormatLocale } from "@/components/i18n/primitive-words";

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
 * A pack's price in `currency` — the organization's billing currency, which the server decides (EUR
 * in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere) and invoices the pack in (`createCreditPackIntent`).
 *
 * `formatMoney` rather than a hand-rolled figure: that form dropped a trailing zero, so a 12.50 pack
 * read `12.5` here and `12.50` on the invoice for the same purchase. `locale` is the interface
 * language's (`useFormatLocale`), so a Bulgarian screen reads `17,00 €`.
 */
function packPrice(pack: CreditPack, currency: SupportedCurrency, locale: DateLocale): string {
	return formatMoney(money(packAmountMinor(pack, currency), currency), locale);
}

/** The pack with the lowest price per credit (the "Best value" badge) — the same in every currency. */
const BEST_VALUE_PACK_ID = AI_CREDIT_PACKS.reduce((best, p) =>
	p.amount.usd / p.credits < best.amount.usd / best.credits ? p : best,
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
	const t = useTranslations("billing.creditPack");
	const tIntent = useTranslations("checkout.intentError");
	const formatLocale = useFormatLocale();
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
	// The organization's billing currency (`billing.salesOpen`, decided on the server): the packs are
	// priced and invoiced in it. Null until answered; asked with the plain RPC client because the chat's
	// budget card mounts this dialog outside any QueryClientProvider.
	const [currency, setCurrency] = useState<SupportedCurrency | null>(null);

	useEffect(() => {
		if (!open) return;
		let alive = true;
		getAiUsageSummary()
			.then((s) => alive && setSummary(s))
			.catch(() => {
				/* best-effort — the list just shows skeletons */
			});
		rpcClient.billing
			.salesOpen()
			.then((answer) => alive && setCurrency(answer.currency))
			.catch(() => {
				// Unknown: the invoice is still raised in the server's currency, and the order summary shows
				// the invoice's own figures; the list prices in USD meanwhile.
				if (alive) setCurrency("usd");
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
				setError(checkoutErrorMessage(started.error, tIntent("fallback")));
				return;
			}
			if (started.data.provider === "paddle") {
				await openPaddleCheckout({
					...started.data,
					onCompleted: () => handleSuccess(next),
					onClosed: () => setError(tIntent("checkoutClosed")),
				});
				return;
			}
			const intent = await createCreditPackIntent(
				next.id,
				immediateStart ? { immediateStart } : undefined,
			);
			// A refusal the server put in words (the currency could not be confirmed): shown as it is.
			if ("error" in intent) {
				setError(intent.error);
				return;
			}
			setQuote(intent.quote);
			setClientSecret(intent.clientSecret);
		} catch (e) {
			setError(billingIntentErrorMessage(e, tIntent("fallback")));
		}
	}

	/**
	 * Invoice paid — the webhook grants the credits; refresh the balance and close. `paid` names the
	 * pack when the caller holds it directly (Paddle's callback outlives the render that chose it).
	 */
	function handleSuccess(paid: CreditPack | null = pack) {
		onPurchased?.();
		router.refresh();
		notify.done(paid ? t("toastAdded", { credits: paid.credits }) : t("toastAddedGeneric"), { subject: "credits:purchase" });
		handleOpenChange(false);
	}

	const paidTiersEnabled = summary?.paidTiersEnabled ?? false;
	// Packs top up a PAID plan — a free org gets pointed at the upgrade instead.
	const freeTier = summary !== null && summary.tier === "ai_free";

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{pack ? t("titleConfirm") : t("titleBuy")}</DialogTitle>
					<DialogDescription>
						{pack
							? t("descriptionPack", { credits: pack.credits, price: packPrice(pack, currency ?? "usd", formatLocale) })
							: freeTier
								? t("descriptionFree")
								: t("descriptionList")}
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
						currency={currency ?? "usd"}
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
						summary={ask === undefined || currency === null ? null : summary}
						currency={currency ?? "usd"}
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
	const t = useTranslations("billing.creditPack");
	return (
		<div className="space-y-3">
			<p className="rounded-lg border border-border bg-surface-sunken px-4 py-3 text-ui-sm leading-relaxed text-text-secondary">
				{t("upgradeFirst")}
			</p>
			<Button type="button" className="w-full" onClick={onUpgrade}>
				{t("upgradeAiPlan")}
			</Button>
		</div>
	);
}

/** The pack picker — a row per pack, gated behind `paidTiersEnabled` ("Coming soon"). */
function PackList({
	summary,
	currency,
	paidTiersEnabled,
	onChoose,
}: {
	summary: AiUsageSummary | null;
	/** The organization's billing currency, which the packs are priced in. */
	currency: SupportedCurrency;
	paidTiersEnabled: boolean;
	onChoose: (pack: CreditPack) => void;
}) {
	const t = useTranslations("billing.creditPack");
	const formatLocale = useFormatLocale();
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
									{t("credits", { credits: p.credits })}
								</span>
								<span className="font-mono text-ui-2xs text-text-tertiary">
									{t("oneTimeTopUp")}
								</span>
							</span>
							{p.id === BEST_VALUE_PACK_ID && paidTiersEnabled && (
								<Badge variant="secondary" className="font-mono text-ui-3xs uppercase">
									{t("bestValue")}
								</Badge>
							)}
						</span>
						<span className="flex items-center gap-2">
							{!paidTiersEnabled && (
								<Badge variant="outline" className="font-mono text-ui-3xs uppercase">
									{t("comingSoon")}
								</Badge>
							)}
							<span className="font-mono text-ui-md text-text-secondary">
								{packPrice(p, currency, formatLocale)}
							</span>
						</span>
					</button>
				))}
			</div>
			<div className="flex items-center justify-between border-t border-border pt-3 text-ui-sm text-text-tertiary">
				<span>{t("currentBalance")}</span>
				<span className="font-mono text-text-secondary">
					{t("credits", { credits: summary.purchasedBalance })}
				</span>
			</div>
			<p className="text-ui-xs leading-relaxed text-text-tertiary">
				{t("pricesNote")}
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
	const t = useTranslations("billing.creditPack");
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
				{t("continueToPayment")}
			</Button>
			<button
				type="button"
				onClick={onBack}
				className="w-full text-center text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
			>
				{t("chooseDifferentPack")}
			</button>
		</form>
	);
}

/** The confirm step — our order summary and the shared embedded PaymentForm for the raised invoice. */
function PurchaseStep({
	pack,
	currency,
	ask,
	clientSecret,
	quote,
	error,
	onSuccess,
	onError,
	onBack,
}: {
	pack: CreditPack;
	/** The currency the pack is invoiced in, until the invoice's own figures arrive. */
	currency: SupportedCurrency;
	/** A consumer's ask: the order button then carries the payment-obligation label. */
	ask: ImmediateStartAsk | null;
	clientSecret: string | null;
	quote: CheckoutQuote | null;
	error: string | null;
	onSuccess: () => void;
	onError: (message: string) => void;
	onBack: () => void;
}) {
	const t = useTranslations("billing.creditPack");
	const locale = useLocale();
	const formatLocale = useFormatLocale();
	if (error) {
		return (
			<div className="space-y-3">
				<p className="rounded-lg border border-border bg-surface-sunken px-4 py-3 text-ui-sm text-text-secondary">
					{error}
				</p>
				<Button variant="outline" className="w-full" onClick={onBack}>
					{t("back")}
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
					submitLabel={orderLabelFor(ask, quote ? t("payAmount", { amount: formatMoney(quote.total, formatLocale) }) : t("pay"), locale)}
					onSuccess={onSuccess}
					onError={onError}
				>
					{/* The invoice's own figures once raised; the decided currency's list amount until then. */}
					<CheckoutOrderSummary quote={quote} fallbackNet={money(packAmountMinor(pack, currency), currency)}>
						<SummaryProductRow
							label={t("summaryLabel", { credits: pack.credits })}
							detail={t("summaryDetail")}
							amount={quote?.net ?? money(packAmountMinor(pack, currency), currency)}
						/>
					</CheckoutOrderSummary>
				</PaymentForm>
			</StripeElementsProvider>
			<button
				type="button"
				onClick={onBack}
				className="w-full text-center text-ui-sm text-text-tertiary transition-colors hover:text-text-primary"
			>
				{t("chooseDifferentPack")}
			</button>
		</div>
	);
}
