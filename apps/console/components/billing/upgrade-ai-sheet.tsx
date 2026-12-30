"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The standalone AI-plan upgrade sheet. AI is a SEPARATE metered product from the org plan
// (tiers ai_free → ai_plus → ai_max), so this is a lean chooser (no invite/seat step, unlike
// the org sheet): pick a paid tier → open its subscription intent (createAiSubscriptionIntent)
// → pay through the SHARED checkout stack (StripeElementsProvider + BillingCheckoutForm) → refresh
// the AI tier. Prices are in the currency the server decides for the organization (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City,
// USD elsewhere — lib/billing/sale-currency.ts); the buyer does not choose. Only the PAID tiers render — the free tier is where
// you already are, not an option to pick. Owner-gated server-side; a non-owner (or a personal
// workspace) surfaces a friendly inline error. When the deployment hasn't minted the Stripe AI
// prices yet (`paidTiersEnabled` false) the paid tiers render disabled with a "Coming soon"
// badge — the UI ships now and lights up automatically at go-live.
//
// AND THE LAUNCH STATE COMES FIRST (#6906, REL-L3). AI Plus and AI Max are sold behind the same
// gate as Pro, so when the server says nothing is on sale (`billing.salesOpen`, which honours the
// release gate's test-mode waiver) the paid tiers render disabled with the launch state's own
// sentence — "Paid plans available from 15 Feb 2027" or "Not on sale yet" — from the shared
// `salesClosedCopy`, not "Coming soon". A failed read falls through to the old behaviour: the
// eligibility gate behind the intent is still the authority.
//
// THE PAYER IS DECLARED BEFORE THE INTENT (#7324). Choosing a tier opens the same payer declaration
// the org upgrade sheet asks — capacity, country, the VAT-number question for an EU organization, a
// US state, and the billing address — and only then the intent, which carries the address to the
// Stripe customer before the first invoice exists. Nothing about the payer is saved after the charge.

import { Check } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { notify } from "@repo/ui/notify";
import {
	type AiUsageSummary,
	createAiSubscriptionIntent,
	getAiUsageSummary,
} from "@/app/server/actions/billing";
import { startCheckout } from "@/app/server/actions/checkout";
import { declarePayer, payerConversionStatus } from "@/app/server/actions/legal";
import {
	BillingCheckoutForm,
	type CheckoutPrefill,
} from "@/components/billing/billing-checkout-form";
import {
	type ImmediateStartAsk,
	immediateStartAskFor,
	orderLabelFor,
} from "@/components/billing/immediate-start-consent";
import {
	BillingAddressForm,
	declaredPayerFacts,
	PayerDeclarationForm,
	type PayerDeclaration,
	refusalActionFor,
} from "@/components/billing/payer-declaration-form";
import { sheetCurrency } from "@/lib/billing/sheet-currency";
import { salesClosedCopy } from "@/components/billing/launch-copy";
import { StripeElementsProvider } from "@/components/billing/stripe-elements";
import type { CheckoutQuote } from "@/lib/billing/checkout-quote";
import type { LiveAiPriceMap } from "@/lib/billing/pricing";
import { track } from "@/lib/analytics/track";
import type { PaidAiTier } from "@/lib/billing/config";
import {
	billingIntentErrorMessage,
	checkoutErrorMessage,
} from "@/lib/billing/intent-error";
import { openPaddleCheckout } from "@/lib/billing/paddle-js";
import { rpcClient } from "@/lib/rpc/client";
import {
	type AiPlanCatalogEntry,
	aiPlanMeta,
	formatPriceLabel,
	localizeAiPlan,
	PAID_AI_PLANS,
	type SupportedCurrency,
} from "@repo/plan-catalog";
import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@repo/ui/sheet";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";

type View = "choose" | "declare" | "address" | "pay";

interface UpgradeAiSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Called after a confirmed upgrade so the caller can refetch its AI summary. */
	onUpgraded?: () => void;
}

/** Narrow a catalog id to a paid AI tier (`ai_plus`/`ai_max`), or null for the free tier. */
function paidTierOf(entry: AiPlanCatalogEntry): PaidAiTier | null {
	if (entry.id === "ai_plus") return "ai_plus";
	if (entry.id === "ai_max") return "ai_max";
	return null;
}

/**
 * The AI upgrade sheet. Self-fetches the AI summary on open (current tier + the
 * `paidTiersEnabled` gate), lets the owner pick a paid tier, then drops into the shared
 * checkout for that tier's subscription. No seat/invite step — AI is a flat product.
 */
export function UpgradeAiSheet({ open, onOpenChange, onUpgraded }: UpgradeAiSheetProps) {
	const t = useTranslations("billing.upgradeAi");
	const locale = useLocale();
	const tPayer = useTranslations("checkout.payer");
	const tIntent = useTranslations("checkout.intentError");
	// The purchase-failure sentences, in the interface language — strings, so the purchase effect
	// below names them as dependencies without re-running on every render.
	const intentFallback = tIntent("fallback");
	const checkoutClosed = tIntent("checkoutClosed");
	const router = useRouter();
	const params = useParams();
	const orgSlug = typeof params?.org === "string" ? params.org : null;
	// The declared payer facts (#7324). Null until declared; the intent effect waits on them.
	const [declaration, setDeclaration] = useState<PayerDeclaration | null>(null);
	// The facts the gate accepted, waiting for the billing address (#7324).
	const [declared, setDeclared] = useState<PayerDeclaration | null>(null);
	const [declaring, setDeclaring] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);
	const [refusalAction, setRefusalAction] = useState<{ href: string; label: string } | null>(null);
	const clearRefusal = useCallback(() => {
		setRefusal(null);
		setRefusalAction(null);
	}, []);

	const [summary, setSummary] = useState<AiUsageSummary | null>(null);
	const [view, setView] = useState<View>("choose");
	const [tier, setTier] = useState<PaidAiTier | null>(null);
	const [clientSecret, setClientSecret] = useState<string | null>(null);
	// The first invoice's net, VAT and total for the order summary; read only beside `clientSecret`.
	const [quote, setQuote] = useState<CheckoutQuote | null>(null);
	// The currency the created intent was minted in (Stripe locks it; the server decided it — lib/billing/
	// sale-currency.ts). Read only beside `clientSecret`.
	const [currency, setCurrency] = useState<SupportedCurrency>("usd");
	const [error, setError] = useState<string | null>(null);
	// Paddle reported the payment complete: the same close-out as a confirmed card. An effect event,
	// so the checkout effect does not re-run (and open a second transaction) when the close-out changes.
	const onPaddlePaid = useEffectEvent(() => void handlePaid());

	// Is anything on sale? The same server answer the org upgrade sheet reads. Asked with the plain
	// RPC client, not a query hook: this sheet is mounted by surfaces (the chat's budget card)
	// that sit outside any QueryClientProvider. `null` until answered, and on a failed read.
	const [salesOpen, setSalesOpen] = useState<boolean | null>(null);
	// The same answer's currency for the organization, and whether a live subscription locked it.
	const [orgCurrency, setOrgCurrency] = useState<{ currency: SupportedCurrency; locked: boolean } | null>(null);
	const notOnSale = salesOpen === false ? salesClosedCopy(undefined, locale).notice : null;
	// The tiers' live prices (lib/billing/pricing.ts): the amounts the cards show and the quote the
	// purchase sends back, so what is charged is what was shown. `generation` re-reads them after a
	// purchase was refused because the price changed. Null until answered (the cards show the catalog).
	const [priceGeneration, setPriceGeneration] = useState(0);
	const [loadedPrices, setLoadedPrices] = useState<{ generation: number; prices: LiveAiPriceMap } | null>(null);
	// Prices read before the latest re-read are not shown: the cards fall back to the catalog until it answers.
	const livePrices = loadedPrices?.generation === priceGeneration ? loadedPrices.prices : null;
	useEffect(() => {
		if (!open) return;
		let alive = true;
		rpcClient.billing
			.liveAiPrices()
			.then((prices) => alive && setLoadedPrices({ generation: priceGeneration, prices }))
			.catch(() => {
				/* the cards keep the catalog figure; a purchase then sends no quote and is asked to review */
			});
		return () => {
			alive = false;
		};
	}, [open, priceGeneration]);
	// The quote of the tier's shown price, read when the purchase starts (not a dependency of it: a
	// reloaded price must be reviewed, not bought by the same effect).
	const shownPriceQuote = useEffectEvent((paid: PaidAiTier) => livePrices?.[paid]?.priceQuote ?? null);

	// Load the canonical AI summary when the sheet opens — the current tier drives the
	// "Current"/"Upgrade" affordances and `paidTiersEnabled` drives the "Coming soon" gate.
	useEffect(() => {
		if (!open) return;
		let alive = true;
		getAiUsageSummary()
			.then((s) => alive && setSummary(s))
			.catch(() => {
				/* best-effort — the chooser just shows skeletons */
			});
		rpcClient.billing
			.salesOpen()
			.then((answer) => {
				if (!alive) return;
				setSalesOpen(answer.open);
				setOrgCurrency({ currency: answer.currency, locked: answer.currencyLocked });
			})
			.catch(() => {
				/* fail through — the eligibility gate behind the intent is still the authority */
			});
		return () => {
			alive = false;
		};
	}, [open]);

	// An intent belongs to one opening of the sheet. Whatever closes it — `handleOpenChange`, or a
	// parent setting `open` itself — the secret and error made while it was open are dropped in the
	// render that sees `open` change (React's "adjust state while rendering" form, keyed on the last
	// `open` seen), so a reopening never shows the previous opening's payment form.
	const [openSeen, setOpenSeen] = useState(open);
	if (openSeen !== open) {
		setOpenSeen(open);
		setClientSecret(null);
		setError(null);
	}

	// Open the subscription intent once a paid tier is picked and the payer declared. The previous
	// intent's secret and error are dropped by whatever changed the request (`choose`, Back) or by the
	// opening changing (above), so the render that asks again already shows neither.
	useEffect(() => {
		if (!open || !tier || !declaration) return;
		let alive = true;
		const billingAddress = declaration.billingAddress;
		const immediateStart = declaration.immediateStart;
		// `startCheckout` routes by provider: Paddle opens its overlay on a server-created transaction;
		// Stripe answers "stripe" and the embedded card flow continues as before.
		void (async () => {
			const started = await startCheckout({
				item: { kind: "ai_tier", tier },
				...(billingAddress ? { billingAddress } : {}),
			});
			if (!alive) return;
			if (!started.ok) {
				setError(checkoutErrorMessage(started.error, intentFallback));
				return;
			}
			if (started.data.provider === "paddle") {
				await openPaddleCheckout({
					...started.data,
					onCompleted: () => onPaddlePaid(),
					onClosed: () => setError(checkoutClosed),
				});
				return;
			}
			const intent = await createAiSubscriptionIntent(tier, {
				...(billingAddress ? { billingAddress } : {}),
				// A consumer's immediate-start request and acknowledgement, given on the address step.
				...(immediateStart ? { immediateStart } : {}),
				// What the buyer was shown: the server charges exactly this, or refuses (`priceChanged`).
				priceQuote: shownPriceQuote(tier),
			});
			if (!alive) return;
			// A refusal the server put in words (the currency could not be confirmed, or the price changed
			// since the sheet loaded it, which re-reads the prices for review): shown as it is.
			if ("error" in intent) {
				if ("priceChanged" in intent) setPriceGeneration((g) => g + 1);
				setError(intent.error);
				return;
			}
			setQuote(intent.quote);
			setClientSecret(intent.clientSecret);
			setCurrency(intent.currency);
		})().catch((error) => alive && setError(billingIntentErrorMessage(error, intentFallback)));
		return () => {
			alive = false;
		};
	}, [open, tier, declaration, intentFallback, checkoutClosed]);

	/** Reset all transient state (called on close). */
	function reset() {
		setView("choose");
		setTier(null);
		setClientSecret(null);
		setCurrency("usd");
		setError(null);
		setDeclaration(null);
		setDeclared(null);
		setDeclaring(false);
		setRefusal(null);
		setRefusalAction(null);
	}

	function handleOpenChange(next: boolean) {
		if (!next) reset();
		onOpenChange(next);
	}

	/** Begin checkout for a paid tier — records the choice and asks who is paying first. */
	function choose(next: PaidAiTier) {
		track("upgrade_started", { plan: next, context: "ai_upgrade_sheet" });
		setClientSecret(null);
		setError(null);
		setTier(next);
		setView("declare");
	}

	/**
	 * Records the declaration, asks the gate, and only then moves to payment — the order the org
	 * upgrade sheet uses, for the same reason: a refusal thrown by the intent reaches the sheet with
	 * its reason erased.
	 */
	async function handleDeclare(next: PayerDeclaration) {
		if (declaring) return;
		setDeclaring(true);
		clearRefusal();
		try {
			const facts = declaredPayerFacts(next);
			await declarePayer(facts);
			const verdict = await payerConversionStatus(facts);
			if (!verdict.allowed) {
				setRefusal(verdict.message);
				setRefusalAction(refusalActionFor(verdict.reason, orgSlug, tPayer("requestEarlyAccess")));
				return;
			}
			// The address comes next, still before any intent (#7324).
			setDeclared(next);
			setView("address");
		} catch (e) {
			setRefusal(e instanceof Error ? e.message : t("recordFailed"));
		} finally {
			setDeclaring(false);
		}
	}

	/**
	 * The billing address, after the gate said yes and before the intent, which carries it (#7324) —
	 * with a consumer's immediate-start request and acknowledgement, asked on the same step.
	 */
	function handleAddress(
		address: NonNullable<PayerDeclaration["billingAddress"]>,
		immediateStart: PayerDeclaration["immediateStart"],
	) {
		if (!declared) return;
		setClientSecret(null);
		setError(null);
		setDeclaration({ ...declared, billingAddress: address, immediateStart });
		setView("pay");
	}

	/**
	 * Card confirmed — the webhook flips the org's AI tier; refetch/refresh so the new tier reflects
	 * everywhere, then close. The address and any VAT number went in BEFORE the intent (#7324).
	 */
	async function handlePaid() {
		onUpgraded?.();
		router.refresh();
		notify.done(t("toastPaid", { name: localizeAiPlan(aiPlanMeta(tier ?? "ai_plus"), locale).name }), { subject: "ai-plan:purchase" });
		handleOpenChange(false);
	}

	const currentTier = summary?.tier ?? "ai_free";
	// The tiers are priced in the currency the buyer will be charged in (lib/billing/sheet-currency.ts):
	// the intent's, else the declared country's, else the server's answer for the organization.
	const displayCurrency = sheetCurrency({
		intent: clientSecret ? { currency } : null,
		buyer: declaration ?? declared,
		requestCurrency: orgCurrency?.currency ?? null,
		requestCurrencyLocked: orgCurrency?.locked ?? false,
	});
	const paidTiersEnabled = summary?.paidTiersEnabled ?? false;
	const meta = tier ? localizeAiPlan(aiPlanMeta(tier), locale) : null;

	return (
		<Sheet open={open} onOpenChange={handleOpenChange}>
			<SheetContent side="right" className="w-[92vw] gap-0 sm:max-w-md">
				<SheetHeader>
					<SheetTitle>
						{view !== "choose" && meta ? t("upgradeTo", { name: meta.name }) : t("title")}
					</SheetTitle>
					<SheetDescription>
						{view === "declare" || view === "address"
								? t("descriptionDeclare")
								: view === "pay"
									? t("descriptionPay")
							: t("descriptionChoose")}
					</SheetDescription>
				</SheetHeader>

				<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-6">
					{view === "choose" ? (
						<ChooserView
							summary={summary}
							currentTier={currentTier}
							paidTiersEnabled={paidTiersEnabled}
							notOnSale={notOnSale}
							currency={displayCurrency}
							livePrices={livePrices}
							onChoose={choose}
						/>
					) : view === "declare" ? (
						<PayerDeclarationForm
							busy={declaring}
							refusal={refusal}
							refusalAction={refusalAction}
							onEdit={clearRefusal}
							submitLabel={t("continueToPayment")}
							onBack={() => {
								setView("choose");
								setTier(null);
								clearRefusal();
							}}
							onDeclare={(d) => void handleDeclare(d)}
						/>
					) : view === "address" && declared ? (
						<BillingAddressForm
							country={declared.billingCountry}
							capacity={declared.capacity}
							state={declared.billingState ?? null}
							busy={false}
							submitLabel={t("continueToPayment")}
							immediateStart={immediateStartAskFor(declared.capacity, declared.billingCountry, "periodic")}
							onBack={() => {
								setDeclared(null);
								setView("declare");
							}}
							onSubmit={handleAddress}
						/>
					) : (
						<PayView
							meta={meta}
							currency={currency}
							clientSecret={clientSecret}
							quote={quote}
							error={error}
							immediateStart={immediateStartAskFor(declaration?.capacity, declaration?.billingCountry, "periodic")}
							prefilled={declaration?.billingAddress ?? null}
							onBack={() => {
								setView("choose");
								setTier(null);
								setClientSecret(null);
								setError(null);
								setDeclaration(null);
							}}
							onClose={() => handleOpenChange(false)}
							onPaid={handlePaid}
						/>
					)}
				</div>
			</SheetContent>
		</Sheet>
	);
}

/** The plan chooser — one card per PAID tier (the free tier is where you already are, so
 *  it never renders), gated behind the launch state (`notOnSale`) and then `paidTiersEnabled`
 *  ("Coming soon" until the Stripe prices are minted). Exactly one primary button: the
 *  recommended selectable tier. */
function ChooserView({
	summary,
	currentTier,
	paidTiersEnabled,
	notOnSale,
	currency,
	livePrices,
	onChoose,
}: {
	summary: AiUsageSummary | null;
	currentTier: string;
	paidTiersEnabled: boolean;
	/** The launch state's notice when nothing is on sale, else `null`. */
	notOnSale: string | null;
	/** The currency the tiers are priced in (decided by the server, never chosen here). */
	currency: SupportedCurrency;
	/** The tiers' live prices, or null while unread (the cards then show the catalog's). */
	livePrices: LiveAiPriceMap | null;
	onChoose: (tier: PaidAiTier) => void;
}) {
	const t = useTranslations("billing.upgradeAi");
	const locale = useLocale();
	if (!summary) {
		return (
			<div className="space-y-3">
				{[0, 1].map((i) => (
					<Skeleton key={i} className="h-40 w-full" />
				))}
			</div>
		);
	}
	const purchasable = paidTiersEnabled && notOnSale === null;
	const selectableIds = PAID_AI_PLANS.filter(
		(entry) => entry.id !== currentTier && purchasable,
	).map((entry) => entry.id);
	// One primary CTA per view: the recommended selectable tier (else the first selectable).
	const primaryId =
		selectableIds.find(
			(id) => PAID_AI_PLANS.find((entry) => entry.id === id)?.recommended,
		) ?? selectableIds[0];
	return (
		<div className="space-y-3">
			{PAID_AI_PLANS.map((entry) => {
				const paid = paidTierOf(entry);
				const isCurrent = entry.id === currentTier;
				const comingSoon = notOnSale === null && !paidTiersEnabled;
				const selectable = paid !== null && !isCurrent && purchasable;
				return (
					<TierCard
						key={entry.id}
						entry={localizeAiPlan(entry, locale)}
						isCurrent={isCurrent}
						comingSoon={comingSoon}
						notOnSale={notOnSale}
						selectable={selectable}
						primary={entry.id === primaryId}
						currency={currency}
						liveMinor={livePrices?.[entry.id]?.amounts[currency]?.minor ?? null}
						onChoose={() => paid && onChoose(paid)}
					/>
				);
			})}
			<p className="px-1 text-ui-xs text-text-tertiary">
				{t("billingNote")}
			</p>
		</div>
	);
}

/** One paid AI plan as a selectable card — price-forward, grayscale, hairline borders. */
function TierCard({
	entry,
	isCurrent,
	comingSoon,
	notOnSale,
	selectable,
	primary,
	currency,
	liveMinor,
	onChoose,
}: {
	entry: AiPlanCatalogEntry;
	isCurrent: boolean;
	comingSoon: boolean;
	/** The launch state's notice when nothing is on sale — the disabled button says it. */
	notOnSale: string | null;
	selectable: boolean;
	/** Whether this card carries the view's single primary CTA (the recommended tier). */
	primary: boolean;
	/** The currency the tier is priced in. */
	currency: SupportedCurrency;
	/** The live Stripe amount in `currency`, MINOR units, or null when unread (the catalog's is shown). */
	liveMinor: number | null;
	onChoose: () => void;
}) {
	const t = useTranslations("billing.upgradeAi");
	// "$20 / mo" → a prominent amount + a quiet cadence ("$20" + "/ mo"). The amount is the live price's in
	// `currency` (the one the purchase is bound to), else the catalog's (€18 for a EUR buyer); the written
	// label is kept only for a tier with no amount there.
	const [listedAmount, cadence] = entry.priceLabel.split(" / ");
	const minor = liveMinor ?? entry.priceMonthly?.[currency];
	const amount = minor ? formatPriceLabel(minor, currency) : listedAmount;
	return (
		<div
			className={cn(
				"rounded-lg border bg-surface p-5 transition-colors",
				entry.recommended ? "border-border-strong" : "border-border",
				selectable && "hover:border-border-strong",
			)}
		>
			<div className="flex items-start justify-between gap-3">
				<div className="flex min-w-0 flex-col gap-1">
					<div className="flex flex-wrap items-center gap-2">
						<span className="font-display text-ui-lg font-semibold text-text-primary">
							{entry.name}
						</span>
						{isCurrent && (
							<Badge variant="secondary" className="font-mono text-ui-3xs uppercase">
								{t("current")}
							</Badge>
						)}
						{!isCurrent && entry.recommended && !comingSoon && notOnSale === null && (
							<Badge variant="secondary" className="font-mono text-ui-3xs uppercase">
								{t("recommended")}
							</Badge>
						)}
						{comingSoon && (
							<Badge variant="outline" className="font-mono text-ui-3xs uppercase">
								{t("comingSoon")}
							</Badge>
						)}
					</div>
					<span className="text-ui-sm leading-snug text-text-secondary">
						{entry.tagline}
					</span>
				</div>
				<div className="flex shrink-0 items-baseline gap-1">
					<span className="font-display text-ui-xl font-semibold tracking-title text-text-primary">
						{amount}
					</span>
					{cadence && (
						<span className="font-mono text-ui-xs text-text-tertiary">/ {cadence}</span>
					)}
				</div>
			</div>

			<ul className="mt-4 space-y-2 border-t border-border pt-4">
				{entry.highlights.map((h) => (
					<li key={h} className="flex gap-2 text-ui-sm text-text-secondary">
						<Check size={13} className="mt-0.5 shrink-0 text-text-tertiary" />
						{h}
					</li>
				))}
			</ul>

			<Button
				type="button"
				size="sm"
				variant={selectable && primary ? "default" : "outline"}
				className="mt-4 w-full"
				disabled={!selectable}
				onClick={onChoose}
			>
				{isCurrent
					? t("yourCurrentPlan")
					: notOnSale !== null
						? notOnSale
						: comingSoon
							? t("comingSoon")
							: t("upgradeTo", { name: entry.name })}
			</Button>
		</div>
	);
}

/** The pay step — the shared checkout for the chosen AI tier (no seat/invite step). */
function PayView({
	meta,
	currency,
	clientSecret,
	quote,
	error,
	immediateStart,
	prefilled,
	onBack,
	onClose,
	onPaid,
}: {
	meta: AiPlanCatalogEntry | null;
	currency: SupportedCurrency;
	clientSecret: string | null;
	/** The first invoice's net, VAT and total (lib/billing/checkout-quote.ts). */
	quote: CheckoutQuote | null;
	error: string | null;
	/** A consumer's ask: the order button then carries the payment-obligation label. */
	immediateStart: ImmediateStartAsk | null;
	/** The address the declaration collected, shown instead of asked again. */
	prefilled: CheckoutPrefill | null;
	onBack: () => void;
	onClose: () => void;
	onPaid: () => void | Promise<void>;
}) {
	const t = useTranslations("billing.upgradeAi");
	const locale = useLocale();
	if (!meta) return null;
	if (error) {
		return (
			<div className="space-y-3">
				<p className="rounded-lg border border-border bg-surface-sunken px-4 py-3 text-ui-sm text-text-secondary">
					{error}
				</p>
				<Button variant="outline" className="w-full" onClick={onClose}>
					{t("close")}
				</Button>
			</div>
		);
	}
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3">
			<div className="flex items-center justify-between">
				<button
					type="button"
					onClick={onBack}
					className="text-ui-sm text-text-secondary transition-colors hover:text-text-primary"
				>
					{t("changePlan")}
				</button>
			</div>
			{clientSecret ? (
				<StripeElementsProvider clientSecret={clientSecret}>
					<BillingCheckoutForm
						quote={quote}
						meta={meta}
						currency={currency}
						perSeat={false}
						submitLabel={orderLabelFor(immediateStart, t("subscribeTo", { name: meta.name }), locale)}
							scrollable
							prefilled={prefilled}
							collectTaxId={false}
						onPaid={onPaid}
					/>
				</StripeElementsProvider>
			) : (
				<div className="space-y-3">
					<Skeleton className="h-10 w-full" />
					<Skeleton className="h-24 w-full" />
				</div>
			)}
		</div>
	);
}
