"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Start Pro" (first-run design 2026-12-29, `handoff-1-no-page.html`): the one modal the plan hand-off
// opens on an organization's Overview (`/{slug}?start=pro`) when `/start` could not go straight to
// checkout. It asks which organization, then, once per organization, who is paying, then the billing
// address when checkout needs it; then it opens Stripe Checkout. While the account still holds its
// card-less trial, the modal offers both: the trial, and paying now.
//
// ON BILLING THE ORGANIZATION IS KNOWN (`knownOrg`, billing mockup 06, 31 Dec): the person opened it
// from one organization's Billing page, so there is nothing to choose. The modal is the mockup's: 560px,
// the price with its runner-minute rate, then two choice cards — the card-less trial, naming the
// organization it starts on, and Pay now with the seats and the monthly figure — and one primary
// button that says what the chosen card does. The page look of 31 Dec found the hand-off's modal reused
// as is there: an organization chooser listing four orgs on one org's page, native blue radios, and
// three buttons. The chooser stays where the hand-off genuinely has no organization (Overview).
//
// THE CHOSEN ORGANIZATION IS THE PAGE'S. Picking another one moves to that organization's Overview
// with the modal still open, so every purchase action this modal calls runs on the organization the
// address names (URL-wins, #4133) and cannot land on another one. `startProFor` checks it again.

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, useRef, useState } from "react";
import { type DateLocale, formatMoney, money } from "@repo/format";
import { formatRunnerMinuteRate } from "@repo/plan-catalog";
import { BG_STANDARD_VAT_RATE_PERCENT, consumerGrossPrice } from "@repo/legal/commerce";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Notice } from "@repo/ui/notice";
import { cn } from "@repo/ui/utils";
import {
	declareStartProPayer,
	type StartProOrg,
	type StartProOutcome,
	type StartProPrice,
	type StartProView,
	startProFor,
} from "@/app/server/actions/start-pro";
import { immediateStartAskFor } from "@/components/billing/immediate-start-consent";
import { RadioCardGroup } from "@/components/forms/radio-card-group";
import {
	BillingAddressForm,
	type DeclaredBillingAddress,
	type PayerDeclaration,
	PayerDeclarationForm,
	declaredPayerFacts,
	refusalActionFor,
} from "@/components/billing/payer-declaration-form";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { track } from "@/lib/analytics/track";
import type { ImmediateStartConsent } from "@/lib/billing/immediate-start";

/** Props of {@link StartProDialog}: the server's view, and the organization the page is on. */
export interface StartProDialogProps {
	view: StartProView;
	/** The organization the page is on; it is the one chosen. */
	orgSlug: string;
	/** The currency the pricing page showed (`?currency=`), carried to checkout unvalidated. */
	shownCurrency: string | null;
	/**
	 * Where Not now (or Escape) goes: the page the modal was opened over, without `?start=pro`. The
	 * organization's Overview when omitted (the hand-off from `/start`); the Billing page passes itself.
	 */
	closeHref?: string;
	/**
	 * Set where the page already names the organization (Billing): no chooser, the organization named
	 * in the trial's sentence, and the mockup's two choice cards. Pay now's seats and monthly figure are
	 * the server's order (`StartProPrice.seats`), the quantity the checkout is created with.
	 */
	knownOrg?: boolean;
}

/** Where the modal is: the choice and the price, the payer facts, or the billing address. */
type Step = "choose" | "payer" | "address";

/** How Pro starts: the account's card-less trial, or paying now through Stripe Checkout. */
type Via = "trial" | "checkout";

/** A refusal shown in place, with where it points when it has somewhere to go. */
interface Shown {
	message: string;
	action: { href: string; label: string } | null;
}

/** The address step's facts: the declared capacity, country and state. */
interface AddressFacts {
	capacity: PayerDeclaration["capacity"];
	country: string;
	state: string | null;
}

/** The "Start Pro" modal. Not now (or Escape) closes it and leaves the organization as it was. */
export function StartProDialog({ view, orgSlug, shownCurrency, closeHref, knownOrg }: StartProDialogProps) {
	const router = useRouter();
	const t = useTranslations("checkout.startPro");
	const tPayer = useTranslations("checkout.payer");
	const formatLocale = useFormatLocale();
	const chosen = view.orgs.find((org) => org.slug === orgSlug) ?? null;
	const [step, setStep] = useState<Step>("choose");
	const [busy, setBusy] = useState(false);
	const [refusal, setRefusal] = useState<Shown | null>(null);
	const [failed, setFailed] = useState(false);
	const [vatRefusal, setVatRefusal] = useState<string | null>(null);
	const [facts, setFacts] = useState<AddressFacts | null>(chosen?.payer ?? null);
	// The facts as of the last declaration, read by the purchase that follows it in the SAME handler —
	// where the state above still holds the render's value (null for a first-time buyer).
	const factsNow = useRef<AddressFacts | null>(chosen?.payer ?? null);
	const [price, setPrice] = useState<StartProPrice | null>(
		chosen
			? {
					currency: chosen.currency,
					priceCents: chosen.priceCents,
					consumerPrice: chosen.consumerPrice,
					priceQuote: chosen.priceQuote,
					seats: chosen.seats,
				}
			: null,
	);
	const [via, setVia] = useState<Via>(view.trialDays !== null ? "trial" : "checkout");
	// A price that declaring the payer moved to a currency nothing is chargeable in stops the purchase too.
	const canContinue = chosen !== null && chosen.blocked === null && price?.priceCents !== null;
	// Card checkout is switched off here: offer no way to pay now, and say why instead.
	const canPay = view.cardCheckoutRefusal === null;

	/** Closes the modal by dropping `?start=pro` from the address. */
	function close() {
		router.replace(closeHref ?? `/${orgSlug}`);
	}

	/** Moves to another organization's Overview with the modal still open. */
	function choose(org: StartProOrg) {
		if (org.slug === orgSlug || org.blocked) return;
		const currency = shownCurrency ? `&currency=${encodeURIComponent(shownCurrency)}` : "";
		router.replace(`/${org.slug}?start=pro${currency}`);
	}

	/** Acts on what the purchase answered: go to checkout, show the next step, or say why not. */
	function follow(outcome: StartProOutcome, org: StartProOrg, known: AddressFacts | null) {
		switch (outcome.kind) {
			case "checkout":
				track("upgrade_started", { plan: "pro", context: "start_pro" });
				window.location.assign(outcome.url);
				return;
			case "trial-started":
				track("trial_started", { plan: "pro", context: "start_pro" });
				router.push(`/${outcome.slug || org.slug}/~/settings/billing?checkout=trial`);
				return;
			case "terms":
				router.push(`/accept-terms?next=${encodeURIComponent(`/${org.slug}?start=pro`)}`);
				return;
			case "needs-payer":
				setStep("payer");
				return;
			case "needs-address":
				setStep(known ? "address" : "payer");
				return;
			case "refused":
				setRefusal({
					message: outcome.message,
					action: refusalActionFor(outcome.reason, org.slug, tPayer("requestEarlyAccess")),
				});
				return;
			case "price-changed":
				// Nothing was bought: the price on sale now replaces the one shown, for the person to review.
				setPrice(outcome.price);
				setRefusal({ message: outcome.message, action: null });
				return;
			case "unavailable":
				setRefusal({ message: outcome.message, action: null });
				return;
		}
	}

	/** Starts Pro on the chosen organization, with the address and consent when they were asked. */
	async function start(how: Via, address?: DeclaredBillingAddress, immediateStart?: ImmediateStartConsent | null) {
		const known = factsNow.current;
		if (!chosen || busy) return;
		setVia(how);
		setBusy(true);
		setRefusal(null);
		setFailed(false);
		try {
			const result = await startProFor({
				orgId: chosen.id,
				via: how,
				// The quote of the price on screen: the server charges exactly it, or answers `price-changed`.
				priceQuote: price?.priceQuote ?? null,
				// Pay now's quoted seats: the checkout bills exactly these, or answers `price-changed`.
				...(how === "checkout" && price ? { seats: price.seats } : {}),
				...(address ? { billingAddress: address } : {}),
				...(immediateStart ? { immediateStart } : {}),
				...(shownCurrency ? { shownCurrency } : {}),
			});
			if (result.ok) follow(result.data, chosen, known);
			else if ("message" in result.error) setRefusal({ message: result.error.message, action: null });
			else setFailed(true);
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	}

	/**
	 * Records the payer facts on the chosen organization, asks the gate whether it may sell, and only
	 * then tries again. Declared first and unconditionally: the facts stay true whether or not Pro can
	 * be sold there today (the upgrade sheet's order, for the same reason).
	 */
	async function declare(next: PayerDeclaration) {
		if (!chosen || busy) return;
		setBusy(true);
		setRefusal(null);
		setVatRefusal(null);
		setFailed(false);
		try {
			const result = await declareStartProPayer(declaredPayerFacts(next), { orgId: chosen.id });
			if (!result.ok) {
				if ("message" in result.error) setRefusal({ message: result.error.message, action: null });
				else setFailed(true);
				return;
			}
			if (result.data.kind === "vat-refused") {
				setVatRefusal(result.data.message);
				return;
			}
			if (result.data.kind === "refused") {
				setRefusal({
					message: result.data.message,
					action: refusalActionFor(result.data.reason, chosen.slug, tPayer("requestEarlyAccess")),
				});
				return;
			}
			const declared: AddressFacts = {
				capacity: next.capacity,
				country: next.billingCountry,
				state: next.billingState ?? null,
			};
			factsNow.current = declared;
			setFacts(declared);
			// The price as the declared facts now decide it: the currency follows the country, the VAT
			// basis the capacity. Shown before the purchase is tried again.
			setPrice(result.data.price);
			setStep("choose");
		} catch {
			setFailed(true);
			return;
		} finally {
			setBusy(false);
		}
		await start(via);
	}

	const priceLine =
		price && price.priceCents !== null
		? price.consumerPrice
			? t("priceInclVat", {
					price: formatMoney(
						consumerGrossPrice(money(price.priceCents, price.currency)).minor,
						price.currency,
						formatLocale,
					),
					rate: BG_STANDARD_VAT_RATE_PERCENT,
					minutes: view.includedMinutes,
				})
			: t("price", { price: formatMoney(price.priceCents, price.currency, formatLocale), minutes: view.includedMinutes })
		: null;
	const trialLabel = t("startTrial", { days: view.trialDays ?? 30 });
	// Pay now's order (seats × price a month), kept on screen through the payer and address steps so the
	// total the person agreed to is still in view when checkout opens.
	const payOrder = canPay && price ? payOrderLine(t, price, formatLocale) : null;

	if (knownOrg && chosen) {
		return (
			<KnownOrgStartPro
				view={view}
				org={chosen}
				price={price}
				step={step}
				via={via}
				busy={busy}
				canPay={canPay}
				onVia={setVia}
				onStart={(how) => void start(how)}
				onClose={close}
				notices={
					<>
						{refusal ? (
							<Notice tone="problem" raised>
								{refusal.message}
								{refusal.action ? (
									<>
										{" "}
										<a href={refusal.action.href} className="underline underline-offset-4">
											{refusal.action.label}
										</a>
									</>
								) : null}
							</Notice>
						) : null}
						{!canPay && step === "choose" && view.trialDays === null ? (
							<Notice tone="condition" raised>
								{view.cardCheckoutRefusal}
							</Notice>
						) : null}
						{failed ? (
							<Notice tone="problem" raised>
								{via === "trial" ? t("trialFailed") : t("checkoutFailed")}
							</Notice>
						) : null}
					</>
				}
				stepBody={
					step === "payer" ? (
						<PayerDeclarationForm
							busy={busy}
							refusal={null}
							vatRefusal={vatRefusal}
							submitLabel={via === "trial" ? t("startDaysFree", { days: view.trialDays ?? 30 }) : t("continue")}
							onEdit={() => {
								setRefusal(null);
								setVatRefusal(null);
							}}
							onBack={() => setStep("choose")}
							onDeclare={(next) => void declare(next)}
						/>
					) : step === "address" && facts ? (
						<BillingAddressForm
							country={facts.country}
							capacity={facts.capacity}
							state={facts.state}
							busy={busy}
							submitLabel={t("continue")}
							immediateStart={immediateStartAskFor(facts.capacity, facts.country, "periodic")}
							onBack={() => setStep("choose")}
							onSubmit={(address, consent) => void start(via, address, consent)}
						/>
					) : null
				}
			/>
		);
	}

	return (
		<Dialog open onOpenChange={(open) => (open ? undefined : close())}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					{priceLine ? (
						<DialogDescription>
							{priceLine}
							{view.trialDays !== null ? ` · ${t("trialNoCard", { days: view.trialDays })}` : null}
						</DialogDescription>
					) : null}
				</DialogHeader>
				<DialogBody className="flex flex-col gap-4">
					{refusal ? (
						<Notice tone="problem" raised>
							{refusal.message}
							{refusal.action ? (
								<>
									{" "}
									<a href={refusal.action.href} className="underline underline-offset-4">
										{refusal.action.label}
									</a>
								</>
							) : null}
						</Notice>
					) : null}
					{!canPay && step === "choose" ? (
						<Notice tone="condition" raised>
							{view.cardCheckoutRefusal}
						</Notice>
					) : null}
					{failed ? (
						<Notice tone="problem" raised>
							{via === "trial" ? t("trialFailed") : t("checkoutFailed")}
						</Notice>
					) : null}
					{payOrder && (step !== "choose" ? via === "checkout" : canContinue) ? (
						<p className="text-ui-sm text-text-secondary" data-testid="start-pro-pay-order">
							{step === "choose" && view.trialDays !== null ? `${t("payNow")}: ${payOrder}` : payOrder}
						</p>
					) : null}
					{step === "payer" ? (
						<PayerDeclarationForm
							busy={busy}
							refusal={null}
							vatRefusal={vatRefusal}
							submitLabel={via === "trial" ? trialLabel : t("continue")}
							onEdit={() => {
								setRefusal(null);
								setVatRefusal(null);
							}}
							onBack={() => setStep("choose")}
							onDeclare={(next) => void declare(next)}
						/>
					) : step === "address" && facts ? (
						<BillingAddressForm
							country={facts.country}
							capacity={facts.capacity}
							state={facts.state}
							busy={busy}
							submitLabel={t("continue")}
							immediateStart={immediateStartAskFor(facts.capacity, facts.country, "periodic")}
							onBack={() => setStep("choose")}
							onSubmit={(address, consent) => void start(via, address, consent)}
						/>
					) : (
						<OrgChoice orgs={view.orgs} chosenSlug={orgSlug} busy={busy} onChoose={choose} />
					)}
				</DialogBody>
				{step === "choose" ? (
					<DialogFooter>
						<Button variant="ghost" onClick={close} disabled={busy}>
							{t("notNow")}
						</Button>
						{view.trialDays !== null ? (
							<>
								{canPay ? (
									<Button
										variant="outline"
										onClick={() => void start("checkout")}
										pending={busy && via === "checkout"}
										disabled={!canContinue || busy}
									>
										{t("payNow")}
									</Button>
								) : null}
								<Button
									onClick={() => void start("trial")}
									pending={busy && via === "trial"}
									disabled={!canContinue || busy}
								>
									{trialLabel}
								</Button>
							</>
						) : canPay ? (
							<Button onClick={() => void start("checkout")} pending={busy} disabled={!canContinue}>
								{t("continue")}
							</Button>
						) : null}
					</DialogFooter>
				) : null}
			</DialogContent>
		</Dialog>
	);
}

/** Props of {@link KnownOrgStartPro}: the parent's state, read and set, and the parts it renders. */
interface KnownOrgStartProProps {
	view: StartProView;
	org: StartProOrg;
	price: StartProPrice | null;
	step: Step;
	via: Via;
	busy: boolean;
	canPay: boolean;
	onVia: (via: Via) => void;
	onStart: (via: Via) => void;
	onClose: () => void;
	/** The refusal, card-checkout and failure notices, as the parent decides them. */
	notices: ReactNode;
	/** The payer or address step, when the purchase asked for one; null on the choice. */
	stepBody: ReactNode;
}

/**
 * Start Pro where the organization is known (billing mockup 06): the price with the runner-minute rate,
 * then "30 days free, no card" and "Pay now" as choice cards, and one primary button for the chosen
 * one. An account that has used its trial sees the pay sentence alone; a deployment that cannot take a
 * card shows Pay now disabled, with the reason above it.
 */
function KnownOrgStartPro({
	view,
	org,
	price,
	step,
	via,
	busy,
	canPay,
	onVia,
	onStart,
	onClose,
	notices,
	stepBody,
}: KnownOrgStartProProps) {
	const t = useTranslations("checkout.startPro");
	const formatLocale = useFormatLocale();
	const lang = formatLocale === "bg-BG" ? "bg" : "en";
	const shown = price ?? {
		currency: org.currency,
		priceCents: org.priceCents,
		consumerPrice: org.consumerPrice,
		priceQuote: org.priceQuote,
		seats: org.seats,
	};
	/** A per-month figure as the payer is shown it: with VAT for an EU consumer, without it otherwise. */
	const shownMoney = (minor: number) =>
		formatMoney(
			shown.consumerPrice ? consumerGrossPrice(money(minor, shown.currency)).minor : minor,
			shown.currency,
			formatLocale,
		);
	const minutes = {
		minutes: view.includedMinutes,
		rate: formatRunnerMinuteRate(shown.currency, lang),
	};
	const seatCents = shown.priceCents;
	// Nothing chargeable in the sale currency: the description says so in place of a price no checkout
	// would take, and there is nothing to choose (saleSeatQuote).
	const unpriced = seatCents === null ? t("unpriced", { currency: shown.currency.toUpperCase() }) : null;
	const description =
		seatCents === null
			? unpriced
			: shown.consumerPrice
				? t("knownPriceInclVat", { price: shownMoney(seatCents), vat: BG_STANDARD_VAT_RATE_PERCENT, ...minutes })
				: t("knownPrice", { price: shownMoney(seatCents), ...minutes });
	const payDetail = payOrderLine(t, shown, formatLocale);
	const trial = view.trialDays;
	// The unpriced block is already the description; it is not repeated as a notice.
	const blockedReason = org.blocked?.kind === "unpriced" ? null : blockReason(t, org.blocked);
	const chosen: Via = trial === null || !canPay ? (trial === null ? "checkout" : "trial") : via;
	const canGo = org.blocked === null && seatCents !== null && (chosen === "trial" || canPay);

	return (
		<Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
			<DialogContent className="sm:max-w-[560px]">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				{/* Not DialogBody: its own px-6 py-5 inset the cards 24px inside the description and the buttons
				    and doubled the gaps (page look r3). The content's p-6 and gap-4 already frame them, as in
				    Change to a paid plan. */}
				<div className="flex flex-col gap-3">
					{notices}
					{blockedReason ? (
						<Notice tone="condition" raised>
							{blockedReason}
						</Notice>
					) : null}
					{stepBody && chosen === "checkout" && payDetail ? (
						<p className="text-ui-sm text-text-secondary" data-testid="start-pro-pay-order">
							{payDetail}
						</p>
					) : null}
					{stepBody ??
						(payDetail === null ? null : trial === null ? (
							<p className="text-ui-sm text-text-secondary" data-testid="start-pro-pay-order">
								{payDetail}
							</p>
						) : (
							<RadioCardGroup
								ariaLabel={t("howLegend", { org: org.name })}
								value={chosen}
								disabled={busy}
								onChange={(next) => onVia(next === "checkout" ? "checkout" : "trial")}
								options={[
									{
										value: "trial",
										label: t("trialNoCard", { days: trial }),
										description: t("trialDetail", { org: org.name, days: trial }),
									},
									{
										value: "checkout",
										label: t("payNow"),
										description: payDetail,
										// The card says why it cannot be chosen; no separate notice repeats it.
										unavailable: canPay ? undefined : (view.cardCheckoutRefusal ?? undefined),
									},
								]}
							/>
						))}
				</div>
				{step === "choose" ? (
					<DialogFooter>
						<Button variant="outline" onClick={onClose} disabled={busy}>
							{t("notNow")}
						</Button>
						<Button onClick={() => onStart(chosen)} pending={busy} disabled={!canGo || busy}>
							{chosen === "trial" ? t("startDaysFree", { days: trial ?? 30 }) : t("continue")}
						</Button>
					</DialogFooter>
				) : null}
			</DialogContent>
		</Dialog>
	);
}

/** The organizations as a radio group; one already on a paid plan, or not owned, is disabled and says why. */
function OrgChoice({
	orgs,
	chosenSlug,
	busy,
	onChoose,
}: {
	orgs: readonly StartProOrg[];
	chosenSlug: string;
	busy: boolean;
	onChoose: (org: StartProOrg) => void;
}) {
	const t = useTranslations("checkout.startPro");
	return (
		<fieldset className="flex flex-col gap-2">
			<legend className="mb-2 text-ui-sm font-medium text-text-primary">{t("which")}</legend>
			{orgs.map((org) => {
				const disabled = busy || org.blocked !== null;
				const reason = blockReason(t, org.blocked);
				return (
					<label
						key={org.id}
						className={cn(
							"flex items-start gap-3 rounded-md border border-border px-3 py-2.5",
							org.slug === chosenSlug && "border-border-strong bg-surface-sunken",
							disabled ? "cursor-not-allowed" : "cursor-pointer",
						)}
					>
						<input
							type="radio"
							name="start-pro-org"
							value={org.slug}
							checked={org.slug === chosenSlug}
							disabled={disabled}
							onChange={() => onChoose(org)}
							className="mt-0.5"
						/>
						<span className="flex min-w-0 flex-col">
							<span className={cn("text-ui-md", disabled ? "text-text-disabled" : "text-text-primary")}>
								{org.name}
							</span>
							{reason ? <span className="text-ui-sm text-text-tertiary">{reason}</span> : null}
						</span>
					</label>
				);
			})}
		</fieldset>
	);
}

/** Why an organization cannot be chosen, in the modal's words; null when it can be. */
function blockReason(
	t: ReturnType<typeof useTranslations<"checkout.startPro">>,
	blocked: StartProOrg["blocked"],
): string | null {
	switch (blocked?.kind) {
		case "plan":
			return t("onPlanAlready", { plan: blocked.plan });
		case "not-owner":
			return blocked.owner ? t("ownerOnlyNamed", { owner: blocked.owner }) : t("ownerOnly");
		case "unpriced":
			return t("unpriced", { currency: blocked.currency.toUpperCase() });
		case undefined:
			return null;
	}
}

/**
 * Pay now's order as one sentence — "2 seats, $40.00 a month excl. VAT. Checkout opens next." — from
 * the server's order: `price.seats` is the quantity the checkout session is created with and
 * `price.priceCents` its per-seat amount, so what is quoted is what checkout sells. An EU consumer is
 * shown the total with VAT. Null when nothing is chargeable in the currency.
 */
function payOrderLine(
	t: ReturnType<typeof useTranslations<"checkout.startPro">>,
	price: StartProPrice,
	formatLocale: DateLocale,
): string | null {
	if (price.priceCents === null) return null;
	const net = money(price.priceCents * price.seats, price.currency);
	if (price.consumerPrice) {
		return t("payDetailInclVat", {
			seats: price.seats,
			amount: formatMoney(consumerGrossPrice(net).minor, price.currency, formatLocale),
			vat: BG_STANDARD_VAT_RATE_PERCENT,
		});
	}
	return t("payDetail", { seats: price.seats, amount: formatMoney(net.minor, price.currency, formatLocale) });
}
