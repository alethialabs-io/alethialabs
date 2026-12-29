"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Upgrade an EXISTING Hobby organization to Pro — the sibling of the create-org sheet,
// minus the name step (the org already exists). It DECLARES the payer, opens a subscription
// intent on the ACTIVE org (createSubscriptionIntent), takes payment through the shared
// BillingCheckoutForm, then — since a paid org can now collaborate — drops into the
// shared invite view. The billing address is collected WITH the declaration and sent with the
// intent (#7324), so nothing about the payer is written after the card is charged.
// Shares the two-column shell / invite view / primitives with the create sheet via
// ./org-purchase-ui. Owner-gated server-side; refuses if a live subscription exists.
//
// THE DECLARATION IS A STEP, AND IT COMES FIRST (#4633). This sheet used to fire
// createSubscriptionIntent from a `useEffect` the moment it opened — before its own form could
// collect anything — and the eligibility gate refused every one of those calls for an undeclared
// payer capacity. The customer then read "Billing may not be configured on this deployment",
// which blamed the operator for a rule the product enforces. The intent is not opened until the
// payer has been declared and the gate has been asked, in that order.
//
// AND IT IS NOT ASKED AT ALL WHILE NOTHING IS ON SALE (#6132, F030). While no cell was open (and
// still, on a console with no live direct sale configured) the declaration ended in "not yet able to
// sell … in this country" for every customer — after three fields. The sheet now asks the server once, as it opens, whether Pro is on sale
// anywhere (`billing.salesOpen`, which honours the release gate's test-mode waiver), and opens on
// "Pro isn't on sale yet" when it is not. A failed answer falls through to the declaration: the
// gate behind it is still the authority, so the worst case is today's refusal, never a sale.
//
// WHAT THE CLOSED VIEW SAYS IS THE LAUNCH STATE'S (#6906, REL-L3). The server answers only whether
// a sale can be taken here; `paidLaunchState()` says whether a date has been promised, and the
// sentence for each comes from `salesClosedCopy` (components/billing/launch-copy.ts) — the same
// words the public pricing page shows. Announced: "Pro is available from 15 Feb 2027". Closed: "Pro isn't on sale yet".

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { createSubscriptionIntent } from "@/app/server/actions/billing";
import { type CheckoutStart, startCheckout } from "@/app/server/actions/checkout";
import { declarePayer, payerConversionStatus } from "@/app/server/actions/legal";
import {
	billingAddressFrom,
	BillingCheckoutForm,
	type CollectedBilling,
} from "@/components/billing/billing-checkout-form";
import {
	immediateStartAskFor,
	orderLabelFor,
} from "@/components/billing/immediate-start-consent";
import {
	BillingAddressForm,
	type DeclarationDraft,
	declaredPayerFacts,
	PayerDeclarationForm,
	type PayerDeclaration,
	refusalActionFor,
} from "@/components/billing/payer-declaration-form";
import { updateOrgPrimaryAddress } from "@/app/server/actions/org-settings";
import {
	InviteView,
	isValidInviteEmail,
	type PurchasePrice,
	PurchaseLayout,
	type Role,
	type SentInvite,
} from "@/components/org/org-purchase-ui";
import { StripeElementsProvider } from "@/components/billing/stripe-elements";
import type { CheckoutQuote } from "@/lib/billing/checkout-quote";
import { CurrencyToggle } from "@/components/billing/currency-toggle";
import { salesClosedCopy } from "@/components/billing/launch-copy";
import { describeActionError } from "@/lib/actions/result";
import { authClient } from "@/lib/auth/client";
import { useViewer } from "@/components/providers/viewer-provider";
import { viaAuth } from "@/components/settings/members/auth-action";
import { track } from "@/lib/analytics/track";
import { legalUrl } from "@/lib/legal";
import { globalHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { useLivePlanPrice } from "@/lib/billing/use-live-plan-price";
import { offersCurrencyChoice, sheetCurrency, showsConsumerPrice } from "@/lib/billing/sheet-currency";
import {
	billingIntentErrorMessage,
	checkoutErrorMessage,
} from "@/lib/billing/intent-error";
import { openPaddleCheckout } from "@/lib/billing/paddle-js";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { type SupportedCurrency, localizePlan, planMeta } from "@repo/plan-catalog";
import { Button } from "@repo/ui/button";
import { Notice } from "@repo/ui/notice";
import { notify } from "@repo/ui/notify";
import { Skeleton } from "@repo/ui/skeleton";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "@repo/ui/sheet";

type View = "declare" | "address" | "pay" | "invite";

/** What the sheet buys: Pro (the seat count is the server's). */
const PRO_ITEM: { kind: "plan"; plan: "pro" } = { kind: "plan", plan: "pro" };

/** A `startCheckout` answer on the Paddle rail. */
type PaddleCheckoutStart = Extract<CheckoutStart, { provider: "paddle" }>;

/**
 * What the sheet shows before the payer is asked anything, from the one `billing.salesOpen` answer:
 * `checking` while it is in flight, `closed` only when the server SAID nothing is on sale, and
 * `declare` otherwise — including when the read failed, because the eligibility gate behind the
 * declaration still refuses a closed market, so failing open here can cost a sentence, never a sale.
 */
function salesGateView(sales: {
	isPending: boolean;
	data?: { open: boolean } | undefined;
}): "checking" | "closed" | "declare" {
	if (sales.isPending) return "checking";
	return sales.data?.open === false ? "closed" : "declare";
}

/**
 * The closed view's copy when NO date is announced (#6132, D1-A) — the launch state's own closed
 * sentence, never typed here. What the sheet renders is `salesClosedCopy()`, which reads today's
 * launch state and says the date instead once one is announced; this constant is the closed half.
 */
export const SALES_CLOSED_COPY = salesClosedCopy({ status: "closed", lapsedAnnouncement: null });

interface UpgradeOrgSheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Slug of the org being upgraded — used to route to its billing on the upsell. */
	orgSlug: string;
}

/**
 * The upgrade sheet for an existing Hobby org. Declares the payer, opens a payment intent for
 * the active org, pays through the shared checkout, then invites. The org must be the active
 * workspace (the server action is active-org-scoped).
 */
export function UpgradeOrgSheet({ open, onOpenChange, orgSlug }: UpgradeOrgSheetProps) {
	const router = useRouter();
	const queryClient = useQueryClient();
	const fetchWorkspace = useWorkspaceStore((s) => s.fetchWorkspace);
	const { viewer } = useViewer();
	const ownerEmail = viewer?.email ?? "";
	const t = useTranslations("plans.upgrade");
	const locale = useLocale();
	const tPayer = useTranslations("checkout.payer");
	const tIntent = useTranslations("checkout.intentError");
	// The generic purchase-failure sentence, in the interface language (a string, so the purchase
	// effect below can name it as a dependency without re-running on every render).
	const intentFallback = tIntent("fallback");

	const [view, setView] = useState<View>("declare");
	const [clientSecret, setClientSecret] = useState<string | null>(null);
	// The first invoice's net, VAT and total for the order summary; read only beside `clientSecret`.
	const [quote, setQuote] = useState<CheckoutQuote | null>(null);
	const [error, setError] = useState<string | null>(null);
	// The declared payer facts. Null until the customer answers, and the intent effect below is
	// gated on it — this is what keeps the conversion from being attempted undeclared.
	const [declaration, setDeclaration] = useState<PayerDeclaration | null>(null);
	// The facts the gate accepted, waiting for the billing address (#7324). The intent waits for both.
	const [declared, setDeclared] = useState<PayerDeclaration | null>(null);
	const [declaring, setDeclaring] = useState(false);
	// The gate's own sentence when it refused THIS declaration (a closed market, unaccepted terms),
	// shown on the declaration step rather than swapped in for the whole sheet: the answer may be
	// one the customer can change.
	const [refusal, setRefusal] = useState<string | null>(null);
	// Where that refusal points, if anywhere — the complimentary Early Access request (#7324).
	const [refusalAction, setRefusalAction] = useState<{ href: string; label: string } | null>(null);
	// `selected` is the explicit currency override (undefined = let the server geo-decide);
	// `currency` is what the created intent actually used (Stripe locks it) — drives display.
	const [selected, setSelected] = useState<SupportedCurrency | undefined>(undefined);
	const [currency, setCurrency] = useState<SupportedCurrency>("usd");
	// Whether the server decided that currency whatever was asked (an EU consumer — #8378). Read only
	// beside `clientSecret`, like `currency`.
	const [currencyPinned, setCurrencyPinned] = useState(false);
	// The capacity and country as the payer is filling them in, before the declaration is submitted —
	// enough to price the plan summary for this buyer (an EU consumer sees EUR) while they answer.
	const [draft, setDraft] = useState<DeclarationDraft | null>(null);
	// The purchase runs through Paddle's overlay: no card form and no currency toggle here (O1 —
	// Paddle localises the price by the buyer's country).
	const [paddle, setPaddle] = useState(false);

	const [inviteEmail, setInviteEmail] = useState("");
	// A failure of the step just taken, said in the sheet (SPEC §2 row 6); the invite field's own
	// refusal, said under it (row 5). Both clear when the step is taken again.
	const [problem, setProblem] = useState<string | null>(null);
	const [inviteError, setInviteError] = useState<string | null>(null);
	const [inviteRole, setInviteRole] = useState<Role>("operator");
	const [sent, setSent] = useState<SentInvite[]>([]);

	const meta = localizePlan(planMeta("pro"), locale);

	// Is Pro on sale anywhere? Asked the first time the sheet opens (never while it is closed) and
	// then kept for the page's life: the answer moves with a deploy, not with anything a viewer
	// does, so `staleTime: Infinity` keeps a reopen or a window focus from asking again. It also
	// carries the request's default currency, which prices the summary before anything is declared.
	const sales = useQuery(
		orpc.billing.salesOpen.queryOptions({ enabled: open, staleTime: Infinity, retry: 1 }),
	);

	// The plan is priced in the currency this buyer will be charged in (lib/billing/sheet-currency.ts):
	// the intent's once it exists, else EUR for a declared (or declaring) EU consumer, else the
	// request's default. It used to be the intent's currency only, which is USD until the payment step
	// — so the summary said "$20 / seat / mo" beside an order summary of €18.00 + VAT.
	const buyer = declaration ?? declared ?? draft;
	const intentCurrency = clientSecret ? { currency, currencyPinned } : null;
	const displayCurrency = sheetCurrency({
		intent: intentCurrency,
		buyer,
		requestCurrency: sales.data?.currency ?? null,
	});
	const proPrice = useLivePlanPrice("pro", displayCurrency);
	const price: PurchasePrice = {
		currency: displayCurrency,
		label: proPrice.label,
		consumerLabel: showsConsumerPrice(buyer, displayCurrency) ? proPrice.consumerLabel : null,
	};
	// No USD/EUR toggle for a buyer the server pins to EUR: it would re-mint in the same currency.
	const currencyChoice = offersCurrencyChoice(intentCurrency, buyer);
	const gate = salesGateView(sales);
	const closedCopy = gate === "closed" ? salesClosedCopy(undefined, locale) : null;

	// A refusal describes the declaration that produced it. Once the payer changes a fact it is a
	// sentence about an answer they no longer give (F031) — it names the previous country — so any
	// edit drops it. The same edit hands over the capacity and country as they now stand, which price
	// the summary. Stable identity, so the form subscribes once.
	const handleDraft = useCallback((facts: DeclarationDraft) => {
		setRefusal(null);
		setRefusalAction(null);
		setDraft(facts);
	}, []);

	// Announce the attempt when the sheet opens, but open NOTHING: the subscription intent is an
	// effect of the declaration, not of the sheet being visible.
	useEffect(() => {
		if (!open) return;
		track("upgrade_started", { plan: "pro", context: "upgrade_sheet" });
	}, [open]);

	// Open a subscription intent once the payer has been declared (and re-open it when the
	// currency toggle changes — Stripe locks a sub's currency at creation). If a live
	// subscription already exists the action throws — surfaced inline rather than as a form.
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

	// The previous intent's secret and error are dropped by whatever changed the request (the
	// declaration, `switchCurrency`) or by the opening changing (above), so the render that asks
	// again already shows neither.
	// The Paddle rail (`startCheckout` answered `paddle`): open its overlay on the server-created
	// transaction. Paid — the webhook activates the plan; refresh, then on to invite, as after a card.
	// An effect event, so the purchase effect below does not re-run (and open a second transaction).
	const openPaddle = useEffectEvent((start: PaddleCheckoutStart) => {
		setPaddle(true);
		return openPaddleCheckout({
			...start,
			onCompleted: () => {
				void fetchWorkspace();
				notify.done(t("proToast"), { subject: "org-upgrade:pro" });
				setView("invite");
			},
			onClosed: () => setError(tIntent("checkoutClosed")),
		});
	});

	// `startCheckout` routes by provider first: Paddle opens its overlay; Stripe answers "stripe" and the
	// embedded card flow continues as before. The address the declaration collected goes WITH the
	// intent (#7324): the server writes it to the customer before the subscription exists.
	useEffect(() => {
		if (!open || !declaration) return;
		let active = true;
		const billingAddress = declaration.billingAddress;
		const immediateStart = declaration.immediateStart;
		void (async () => {
			const started = await startCheckout({ item: PRO_ITEM, ...(billingAddress ? { billingAddress } : {}) });
			if (!active) return;
			if (!started.ok) return setError(checkoutErrorMessage(started.error, intentFallback));
			if (started.data.provider === "paddle") return openPaddle(started.data);
			const intent = await createSubscriptionIntent("pro", {
				...(selected ? { currency: selected } : {}),
				...(billingAddress ? { billingAddress } : {}),
				// A consumer's immediate-start request and acknowledgement, given on the address step.
				...(immediateStart ? { immediateStart } : {}),
			});
			if (!active) return;
			if ("error" in intent) {
				setError(intent.error);
				return;
			}
			setQuote(intent.quote);
			setClientSecret(intent.clientSecret);
			setCurrency(intent.currency);
			setCurrencyPinned(intent.currencyPinned);
		})().catch((e) => {
			if (!active) return;
			// Keep the real cause where an engineer can read it, and show the customer a
			// sentence about the product.
			console.error("[upgrade] starting the purchase failed", e);
			setError(billingIntentErrorMessage(e, intentFallback));
		});
		return () => {
			active = false;
		};
	}, [open, selected, declaration, intentFallback]);

	function reset() {
		setView("declare");
		setClientSecret(null);
		setError(null);
		setProblem(null);
		setInviteError(null);
		setDeclaration(null);
		setDeclared(null);
		setDeclaring(false);
		setRefusal(null);
		setRefusalAction(null);
		setSelected(undefined);
		setCurrency("usd");
		setCurrencyPinned(false);
		setDraft(null);
		setPaddle(false);
		setInviteEmail("");
		setInviteRole("operator");
		setSent([]);
	}

	/**
	 * Records the declaration, asks the gate whether it permits a sale, and only then moves to
	 * payment.
	 *
	 * The order is the point. `declarePayer` FIRST and unconditionally: the capacity and country
	 * are facts the payer gave us, and they stay true whether or not we may sell into that market
	 * today — writing them is also what lifts `capacity_not_declared` for every later conversion
	 * this org attempts. `payerConversionStatus` SECOND, because a refusal that arrives as a thrown
	 * error from `createSubscriptionIntent` reaches this component with its reason erased, and the
	 * customer would be shown the generic "billing may not be configured" sentence for a rule the
	 * product itself enforces.
	 */
	async function handleDeclare(next: PayerDeclaration) {
		if (declaring) return;
		setDeclaring(true);
		setRefusal(null);
		setRefusalAction(null);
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
		} catch {
			setRefusal(t("declareFailed"));
		} finally {
			setDeclaring(false);
		}
	}

	/**
	 * The billing address, collected after the gate said yes and before the intent: it rides WITH the
	 * intent, so the customer carries it before the first invoice is finalised (#7324). So does a
	 * consumer's immediate-start request and acknowledgement, asked on the same step.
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

	/** The currency toggle: drops the intent made in the old currency, then asks in the new one. */
	function switchCurrency(next: SupportedCurrency) {
		setClientSecret(null);
		setError(null);
		setSelected(next);
	}

	function handleOpenChange(next: boolean) {
		if (!next) reset();
		onOpenChange(next);
	}

	/**
	 * Card confirmed — the webhook activates the entitlement; refresh the workspace so Pro features
	 * unlock immediately, then move to invite (a paid org can collaborate).
	 *
	 * NOTHING about the payer is written here any more (#7324). The billing address went to the
	 * customer with the intent, BEFORE the first invoice was finalised; a VAT number reaches the order
	 * only through the declaration, which the gate judged before any charge. Saving either after the
	 * card is charged is what left the first invoice without the recipient's details, and let a VAT
	 * number arrive after the gate.
	 */
	async function handlePaid(billing: CollectedBilling) {
		setProblem(null);
		try {
			if (billing.useAsPrimary) {
				try {
					await updateOrgPrimaryAddress(billingAddressFrom(billing));
				} catch {
					// Non-fatal — billing address is still set on the customer.
				}
			}
			await fetchWorkspace();
			invalidateBilling();
			notify.done(t("proToast"), { subject: "org-upgrade:pro" });
			setView("invite");
		} catch {
			setProblem(t("paymentRefreshFailed"));
		}
	}

	/** Send one invite into the now-paid org. */
	async function addInvite() {
		const email = inviteEmail.trim();
		setProblem(null);
		if (!isValidInviteEmail(email)) {
			setInviteError(t("inviteInvalidEmail"));
			return;
		}
		const result = await viaAuth(() =>
			authClient.organization.inviteMember({ email, role: inviteRole }),
		);
		if (!result.ok) {
			setProblem(describeActionError(result.error));
			return;
		}
		setSent((p) => [...p, { email, role: inviteRole }]);
		setInviteEmail("");
		notify.done(t("inviteSent", { email }), { subject: `invite:${email}` });
	}

	/**
	 * Every billing read (plan, subscription, payment methods, invoices, usage figures priced by the
	 * plan) is re-read after a payment (R6 F-10). They used to wait for the org's change stream to
	 * say the subscription moved, so a page open behind the sheet could show the old plan until the
	 * webhook's hint arrived.
	 */
	function invalidateBilling() {
		void queryClient.invalidateQueries({ queryKey: orpc.billing.key() });
	}

	/**
	 * Close + refresh so the upgraded plan/entitlements reflect everywhere. The billing reads are
	 * invalidated in the client cache; `router.refresh()` stays for the routes whose plan gate is
	 * decided on the SERVER (a `FeatureUpsell` rendered by the page itself), which no client
	 * invalidation can reach.
	 */
	function finish() {
		fetchWorkspace();
		invalidateBilling();
		handleOpenChange(false);
		router.refresh();
	}

	return (
		<Sheet open={open} onOpenChange={handleOpenChange}>
			<SheetContent
				side="right"
				showCloseButton={false}
				className="w-[92vw] gap-0 overflow-hidden p-0 sm:max-w-3xl"
			>
				<SheetTitle className="sr-only">{t("srTitle")}</SheetTitle>
				<SheetDescription className="sr-only">{t("srDescription")}</SheetDescription>

				{view === "declare" && closedCopy ? (
					<PurchaseLayout
						meta={meta}
						price={price}
						heading={closedCopy.heading}
						subheading={closedCopy.body}
						onClose={() => handleOpenChange(false)}
					>
						<div className="mt-auto flex flex-col gap-2">
							<Button
								nativeButton={false}
								render={
									<a href={legalUrl("/contact/sales")} target="_blank" rel="noreferrer" />
								}
							>
								{t("contactSales")}
								<ArrowUpRight size={15} />
							</Button>
							<Button variant="outline" onClick={() => handleOpenChange(false)}>
								{t("close")}
							</Button>
						</div>
					</PurchaseLayout>
				) : view === "declare" && gate === "checking" ? (
					<PurchaseLayout
						meta={meta}
						price={price}
						heading={t("heading")}
						subheading={t("declareSubheading")}
						onClose={() => handleOpenChange(false)}
					>
						<div role="status" aria-busy="true" className="space-y-3">
							<span className="sr-only">{t("checking")}</span>
							<Skeleton className="h-24 w-full" />
							<Skeleton className="h-10 w-full" />
						</div>
					</PurchaseLayout>
				) : view === "declare" ? (
					<PurchaseLayout
						meta={meta}
						price={price}
						heading={t("heading")}
						subheading={t("declareSubheading")}
						onClose={() => handleOpenChange(false)}
					>
						<PayerDeclarationForm
							busy={declaring}
							refusal={refusal}
							refusalAction={refusalAction}
								onEdit={handleDraft}
							submitLabel={t("continueToPayment")}
							onDeclare={(d) => void handleDeclare(d)}
						/>
					</PurchaseLayout>
				) : view === "address" && declared ? (
						<PurchaseLayout
							meta={meta}
							price={price}
							heading={t("heading")}
							subheading={t("addressSubheading")}
							onClose={() => handleOpenChange(false)}
						>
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
						</PurchaseLayout>
					) : view === "pay" ? (
					<PurchaseLayout
						meta={meta}
						price={price}
						heading={t("heading")}
						subheading={t("paySubheading")}
						onClose={() => handleOpenChange(false)}
						notice={
							problem && (
								<Notice tone="problem" raised onDismiss={() => setProblem(null)}>
									{problem}
								</Notice>
							)
						}
					>
						{!error && !paddle && currencyChoice && (
							<div className="mb-3 flex items-center justify-between">
								<span className="text-ui-sm text-text-secondary">{t("billingCurrency")}</span>
								<CurrencyToggle
									value={displayCurrency}
									onChange={switchCurrency}
									disabled={!clientSecret}
								/>
							</div>
						)}
						{error ? (
							<div className="space-y-3">
								<p className="rounded-lg border border-border bg-surface-sunken px-4 py-3 text-ui-sm text-text-secondary">
									{error}
								</p>
								<Button
									variant="outline"
									className="w-full"
									onClick={() => handleOpenChange(false)}
								>
									{t("close")}
								</Button>
							</div>
						) : clientSecret ? (
							<StripeElementsProvider clientSecret={clientSecret}>
								<BillingCheckoutForm
									quote={quote}
									meta={meta}
									unitAmount={proPrice.unitAmount}
									currency={currency}
									submitLabel={orderLabelFor(
										immediateStartAskFor(declaration?.capacity, declaration?.billingCountry, "periodic"),
										t("orderLabel"),
										locale,
									)}
									scrollable
									prefilled={declaration?.billingAddress ?? null}
									collectTaxId={false}
									onPaid={(b) => handlePaid(b)}
								/>
							</StripeElementsProvider>
						) : (
							<div className="space-y-3">
								<Skeleton className="h-10 w-full" />
								<Skeleton className="h-24 w-full" />
							</div>
						)}
					</PurchaseLayout>
				) : (
					<InviteView
						isTrialOrg={false}
						ownerEmail={ownerEmail}
						inviteEmail={inviteEmail}
						inviteError={inviteError}
						problem={
							problem && (
								<Notice tone="problem" raised onDismiss={() => setProblem(null)}>
									{problem}
								</Notice>
							)
						}
						setInviteEmail={(email) => {
							setInviteError(null);
							setInviteEmail(email);
						}}
						inviteRole={inviteRole}
						setInviteRole={setInviteRole}
						sent={sent}
						onAdd={() => void addInvite()}
						onFinish={finish}
						onAddPayment={() => {
							handleOpenChange(false);
							router.push(globalHref(orgSlug, "settings/billing"));
						}}
					/>
				)}
			</SheetContent>
		</Sheet>
	);
}
