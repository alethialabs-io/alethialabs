"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Billing server actions (hosted): start a Stripe Checkout to upgrade the active org's
// plan, or open the Customer Portal to manage an existing subscription. Both are
// owner-gated (the manage_billing permission via the PDP) and operate on the actor's
// active org — never a client-supplied org id. Stripe then drives the
// organization_billing record through the webhook; entitlements follow.

import { and, count, eq, gte, ne, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { RESERVED_SLUGS } from "@/lib/routing";
import {
	aiPaidTiersEnabled,
	deploymentMode,
	getStripeConfig,
	isBillingConfigured,
	isStripeConfigured,
	isStripeTaxEnabled,
	meterPriceIdForPlan,
	type PaidAiTier,
	type PaidPlan,
} from "@/lib/billing/config";
import { creditPack, packAmountMinor } from "@/lib/billing/ai-credits";
import {
	cardOnlyInvoicePaymentSettings,
	cardOnlyPaymentMethodTypes,
	cardOnlySubscriptionPaymentSettings,
} from "@/lib/billing/card-checkout";
import { type CheckoutQuote, quoteFromInvoice } from "@/lib/billing/checkout-quote";
import {
	AI_SESSION_WINDOW_MS,
	type AiTier,
	type AiPlanContext,
	aiTierSpec,
	effectiveAiTierSpec,
	resolveAiPlan,
	resolveAiTier,
} from "@/lib/billing/ai-plan";
import { canOrgInvite } from "@/lib/billing/collaboration";
import { effectiveBillingPeriodStart } from "@/lib/billing/period";
import { STRIPE_INVOICE_FOOTER } from "@/lib/billing/receipt-footer";
import {
	checkoutTaxParams,
	creditPackLineTaxParams,
	invoiceTaxParams,
	subscriptionTaxParams,
	trialTaxParams,
} from "@/lib/billing/stripe-tax";
import {
	type PaidConversionContext,
	assertOrgPaidConversionAllowed,
	assertPaidConversionAllowed,
	hasAcceptedCurrentDocuments,
} from "@/lib/billing/eligibility";
import { type PayerCapacity, vatIdGivenOf } from "@repo/legal/commerce";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import { countBillableSeats } from "@/lib/billing/seats";
import { type ProStart, proOrder } from "@/lib/billing/pro-order";
import type { TaxIdType } from "@/lib/billing/tax-ids";
import {
	type OrderBillingAddressInput,
	type PaidOrderCharge,
	PaidOrderRefusedError,
	type PreparedOrder,
	preparePaidOrder,
	recordPaidOrder,
	requireCustomerBillingAddress,
	requireOrderPerformance,
	taxIdRefusal,
} from "@/lib/billing/paid-order";
import {
	type ImmediateStartConsent,
	type OrderPerformance,
	orderPerformanceFor,
} from "@/lib/billing/immediate-start";
import type { SaleAmount } from "@/lib/billing/turnover";
import type { PendingOrgSetupBilling } from "@/types/jsonb.types";
import { formatDate, type Money, money } from "@repo/format";
import {
	aiPlanUnitAmountCents,
	type SupportedCurrency,
	planMeta,
	planUnitAmountCents,
} from "@repo/plan-catalog";
import { CurrencyLockUnreadableError, currencyFromRequest, orgSaleCurrency } from "@/lib/billing/currency";
import { saleCurrency } from "@/lib/billing/sale-currency";
import { currencyChangeNote, validatedShownCurrency } from "@/lib/billing/shown-currency";
import { personTrialAvailable, releaseTrial, reserveTrial, trialSalesOpen } from "@/lib/billing/trial";
import { startLocalTrial } from "@/lib/billing/trial/local";
import { assertDirectCardCheckoutEnabled } from "@/lib/billing/provider/direct-card";
import { providerForOrg } from "@/lib/billing/provider/select";
import { sellerVatRegistered } from "@/lib/billing/seller-vat";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import { hasPlanSubscription, isManualGrantExpired } from "@/lib/billing/plan";
import { getOrgBilling, upsertOrgBilling } from "@/lib/billing/queries";
import { getOrgInvoice, listOrgInvoices } from "@/lib/billing/invoices";
import { backupRankOf, setBackupOrder } from "@/lib/billing/payment-methods";
import {
	getAllAiPrices,
	getAllPlanPrices,
	getPlanPrice,
	type LiveAiPriceMap,
	type LivePlanPriceMap,
} from "@/lib/billing/pricing";
import { getPurchaseStripe, getStripe, STRIPE_MAX_NETWORK_RETRIES, STRIPE_REQUEST_TIMEOUT_MS } from "@/lib/billing/stripe";
import { withPurchaseLock } from "@/lib/billing/purchase-lock";
import {
	fenceFor,
	type PurchaseLease,
	PurchaseLeaseLostError,
	renewPurchaseLease,
	type StripeWriteFence,
	withPurchaseLease,
} from "@/lib/billing/purchase-lease";
import {
	type FirstPayment,
	type PaymentAfterCancel,
	readFirstPayment,
	readPaymentAfterCancel,
} from "@/lib/billing/first-payment";
import { alertPaymentNeedsSupport } from "@/lib/billing/payment-alert";
import { emitAlertEvent } from "@/lib/alerts/emit";
import {
	type FirstPaymentRead,
	type NewOrgPlanReport,
	type NewOrgPlanState,
	newOrgPlanState,
	PAYMENT_DEPENDENT_STATUSES,
} from "@/lib/billing/new-org-plan-state";
import { endedSetupClause, endedSetupRead, type NewOrgSetupState, PAID_SUBSCRIPTION_STATUSES } from "@/lib/billing/new-org-setup";
import {
	composeNewOrgHoldCopy,
	HOLD_NOT_RECORDED,
	holdClause,
	type KeptPayment,
	LIVE_CHECK_FAILED,
	NOT_CONFIRMED_CLOSED,
	PAID_SETUP_ELSEWHERE,
} from "@/lib/billing/new-org-hold-copy";
import { type AdvanceResult, advanceHold, decideOpen, LINK_REFUSED_NOTE } from "@/lib/billing/payment-holds/machine";
import { type HoldStripeReader, observeHold } from "@/lib/billing/payment-holds/observe";
import { holdClockNow, type OpenHoldResult, openHold, stampHoldNotice } from "@/lib/billing/payment-holds/store";
import {
	LINK_REFUSED_ALERTED,
	LINK_REFUSED_ORG_HAS_PLAN,
	linkSetupToOrg,
	liveSweepDeps,
	machineDepsFor,
	namesOtherLivePlan,
	relinkAdoptedHold,
} from "@/lib/billing/payment-holds/sweeper";
import {
	FORGETTABLE_RELEASES,
	findSetupOrg,
	forgetPendingOrgSetup,
	liveCheckSetupCustomers,
	newestUnlinkedSetupAt,
	logBillingEvent,
	markPendingOrgSetupDeclared,
	markPendingOrgSetupLinked,
	openPaymentHoldOn,
	openPendingOrgSetupsForOrg,
	paymentHoldsOfPayer,
	pendingOrgSetupBillingSchema,
	latestReleasedHoldOn,
	pendingOrgSetupFor,
	pendingOrgSetupSlugSchema,
	type PendingOrgSetupRow,
	REPLACEABLE_SUBSCRIPTION_STATUSES,
	recordPendingOrgSetup,
	recordSetupRefusal,
	savePendingOrgSetupDetails,
	settleOpenSetup,
	type UnfinishedSetupCursor,
	unfinishedPendingOrgSetups,
	UNLINKED_SETUP_CUSTOMER_CAP,
	unlinkedPendingOrgSetupCustomers,
} from "@/lib/billing/pending-org-setup";
import { slugifyOrEmpty } from "@/lib/utils/slugify";
import { displayName } from "@/lib/user-display";
import { isOrgPlanSubscription, mapStatus, planFromSubscription, syncSubscriptionToBilling } from "@/lib/billing/sync";
import { priceLineOfPrice } from "@/lib/billing/price-keys";
import {
	type PlanSale,
	SaleRefusedError,
	bindQuote,
	resolveAiSale,
	resolvePlanSale,
} from "@/lib/billing/sale-prices";
import type { QuoteBinding } from "@/lib/billing/server-started-sale";
import { computeUsage, type UsageSummary } from "@/lib/billing/usage";
import {
	queryJobMinutesByOrg,
	queryJobMinutesSeries,
} from "@/lib/queries/runner-usage";
import {
	aiCreditsSeries,
	oldestUsageSince,
	purchasedBalance,
	sumCredits,
} from "@/lib/billing/ai-quota";
import {
	queryResourceCounts,
	queryRunningJobs,
	type ResourceCounts,
} from "@/lib/queries/usage-counts";
import { recordAllowed } from "@/lib/authz/activity";
import { claimWebhookEvent, markWebhookEventDone } from "@/lib/billing/webhook-events";
import { authorize, authorizeDeferred, authorizeInOrg, authorizeQuiet, currentActor } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import type {
	BillingPlan,
	BillingStatus,
	InvoiceStatus,
} from "@/lib/db/schema/enums";
import {
	alertDeliveries,
	type Invoice,
	member,
	organization,
	organizationBilling,
	type PaymentHoldRow,
	pendingOrgSetups,
	user,
} from "@/lib/db/schema";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import {
	type AiSpendLimits,
	aiSpendLimitsInput,
} from "@/components/settings/usage/spend-limits";
import { forgetSubscription } from "@/lib/billing/subscription-cache";
import { isLiveSubscriptionStatus } from "@/lib/billing/subscription-status";
import {
	type BillingSummary,
	getBillingSummary as readBillingSummary,
} from "@/lib/rpc/procedures/billing";
import {
	type AiUsageSummary,
	getAiUsageSummary as readAiUsageSummary,
	getOrgUsage as readOrgUsage,
	type UsageReport,
} from "@/lib/rpc/procedures/usage";
import { log } from "@/lib/observability/log";
import { getLocale } from "next-intl/server";
import { dateLocaleFor, type Locale, stripeLocaleFor } from "@/i18n/locales";
import { sentence, sentenceIn } from "@/i18n/sentences";
import { PurchaseRefusedError } from "@/lib/billing/purchase-refusal";
import { localizeForRequest, requestLocale } from "@/lib/i18n/request-sentences";

// ── Reads moved to the read router (#6127, ADR 0005 D1) ─────────────────────────────────────────
// The billing and usage READS live in `lib/rpc/procedures/billing.ts` and `procedures/usage.ts`,
// served over GET. The three below stay callable as server actions ONLY because callers outside
// the billing pages still reach them this way: the agent's AI-tier hooks and chat error
// (`getAiUsageSummary`), the AI read tools and member invites (`getBillingSummary`, `getOrgUsage`).
// Each is the moved body, called in-process — not a second implementation.

export type {
	AiUsageSummary,
	UsageReport,
} from "@/lib/rpc/procedures/usage";
export type {
	BillingSummary,
	InvoiceInfo,
	InvoiceListParams,
	PaymentMethodInfo,
	PlanHistoryEntry,
	PlanState,
	TransactionInfo,
} from "@/lib/rpc/procedures/billing";

/** The active org's billing summary (body: `lib/rpc/procedures/billing.ts`). */
export async function getBillingSummary(): Promise<BillingSummary> {
	return readBillingSummary();
}


/** Live prices for every plan (Stripe-authoritative, catalog fallback) — the buy-flow's
 *  single fetch, consumed client-side via useLivePlanPrice. Any SIGNED-IN caller: the prices are
 *  public, but each call is three Stripe price reads (react `cache` is per-request only), so an
 *  anonymous caller could spend the account's Stripe rate limit that checkout depends on (#5219).
 *  Every consumer renders inside the app, and the hook falls back to the catalog on a refusal. */
export async function getLivePlanPrices(): Promise<LivePlanPriceMap> {
	await currentActor();
	return getAllPlanPrices();
}

/** Managed-runner usage this period (body: `lib/rpc/procedures/usage.ts`). */
export async function getOrgUsage(): Promise<UsageReport> {
	return readOrgUsage();
}

/** The active org's AI standing (body: `lib/rpc/procedures/usage.ts`). */
export async function getAiUsageSummary(): Promise<AiUsageSummary> {
	return readAiUsageSummary();
}

// ── Usage controls (ADR 0005 D4: defineAction → ActionResult) ───────────────────────────────────

const usagePauseInput = z.object({ enabled: z.boolean() });

/**
 * Toggle the active org's "pause at included instead of overage" policy (billing admins only). A
 * pure usage-policy flag — independent of Stripe. Refuses an org with no billing record rather
 * than reporting a save that wrote nothing.
 */
export async function setUsageHardCap(
	raw: z.input<typeof usagePauseInput>,
): Promise<ActionResult<{ enabled: boolean }>> {
	return defineAction({
		input: usagePauseInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_billing", { type: "billing" });
			const updated = await getServiceDb()
				.update(organizationBilling)
				.set({ usageHardCap: input.enabled, updatedAt: new Date() })
				.where(eq(organizationBilling.organizationId, actor.orgId))
				.returning({ id: organizationBilling.id });
			if (updated.length === 0) throw new ActionRefusal("conflict", NO_BILLING_RECORD);
			return { enabled: input.enabled };
		},
	})(raw);
}

/**
 * Set the org's admin AI-spend limits (credits/week) — Claude-Enterprise-style ceilings that
 * only ever TIGHTEN the tier's caps (min(tier, limit)): an org-wide weekly cap and a per-seat
 * weekly cap. `null` clears a limit (back to the tier default). Billing admins only.
 *
 * The input is VALIDATED, not normalised (F047): a negative or out-of-range value is a
 * `validation` result naming the field, where it used to be silently turned into "no limit" (and
 * an overflowing one into an unhandled 500). An org with no billing record is refused rather than
 * told a save succeeded that wrote no row.
 */
export async function saveAiSpendLimits(
	raw: z.input<typeof aiSpendLimitsInput>,
): Promise<ActionResult<AiSpendLimits>> {
	return defineAction({
		input: aiSpendLimitsInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_billing", { type: "billing" });
			const updated = await getServiceDb()
				.update(organizationBilling)
				.set({
					aiOrgWeeklyCapCredits: input.orgWeeklyCapCredits,
					aiPerUserWeeklyCapCredits: input.perUserWeeklyCapCredits,
					updatedAt: new Date(),
				})
				.where(eq(organizationBilling.organizationId, actor.orgId))
				.returning({ id: organizationBilling.id });
			if (updated.length === 0) throw new ActionRefusal("conflict", NO_BILLING_RECORD);
			return input;
		},
	})(raw);
}

/** The refusal for a usage control on an org that has never had a billing record. */
const NO_BILLING_RECORD = sentence("noBillingRecord");


/** Guards that billing is actually wired (hosted control plane) before any Stripe call. */
function requireHostedBilling(): void {
	if (!isStripeConfigured()) {
		throw new Error(
			`Billing is not enabled on this deployment (${deploymentMode()} mode).`,
		);
	}
}

/** New-subscription items: the flat plan item + (if the sale has one) the graduated metered
 *  runner-minutes item. Metered items carry no quantity. The Prices are the purchase's ONE resolved
 *  sale (lib/billing/sale-prices.ts `resolvePlanSale`), so every write of a purchase charges the same
 *  Prices its buyer was shown (`bindQuote`). */
function planCreateItems(sale: PlanSale, quantity: number): Stripe.SubscriptionCreateParams.Item[] {
	const items: Stripe.SubscriptionCreateParams.Item[] = [{ price: sale.seat, quantity }];
	if (sale.meter) items.push({ price: sale.meter });
	return items;
}

/** Checkout line items: flat plan (`quantity` seats) + (if the sale has one) metered runner-minutes,
 *  as `planCreateItems`. */
function planCheckoutLineItems(sale: PlanSale, quantity = 1): Stripe.Checkout.SessionCreateParams.LineItem[] {
	const items: Stripe.Checkout.SessionCreateParams.LineItem[] = [{ price: sale.seat, quantity }];
	if (sale.meter) items.push({ price: sale.meter });
	return items;
}

/**
 * The sentence a buyer sees when the price they were shown is no longer the one on sale, as a typed
 * result: `priceChanged` tells the sheet to reload the price and show it for review. Nothing was charged.
 */
async function saleRefusal(err: SaleRefusedError): Promise<SaleRefusal> {
	const error = await localizeForRequest(err.message);
	return err.outcome === "priceChanged" ? { error, priceChanged: true } : { error, saleUnavailable: true };
}

/**
 * A purchase refused before anything was charged, typed for the sheet: `priceChanged` (reload the price
 * and show it for review) or `saleUnavailable` (this sale cannot be made now; the operator is alerted).
 */
export type SaleRefusal = { error: string; priceChanged: true } | { error: string; saleUnavailable: true };

/** All configured metered price IDs — to recognize an existing metered sub item. */
function configuredMeterPriceIds(): Set<string> {
	const ids = new Set<string>();
	for (const p of ["pro", "enterprise"] as const) {
		const id = meterPriceIdForPlan(p);
		if (id) ids.add(id);
	}
	return ids;
}

/**
 * Whether a subscription item's Price is the metered runner-minutes line. Read off the Price itself
 * first — its `alethia_line` tag (or, untagged, its lookup key), then its `usage_type` — so an item on an
 * EARLIER meter Price, one `stripe:setup` has since replaced, is still the meter; the env ids of the
 * Prices on sale today (`configuredMeterPriceIds`) are the last resort.
 */
function isMeterPrice(price: Stripe.Price, configured: Set<string>): boolean {
	const line = priceLineOfPrice(price);
	if (line) return line === "runner_minutes";
	return price.recurring?.usage_type === "metered" || configured.has(price.id);
}

/**
 * Returns the org's Stripe customer id, creating + persisting one on first use. The
 * customer carries organization_id metadata so webhook events resolve back to the org.
 */
async function ensureCustomer(
	orgId: string,
	userId: string,
	billingEmail?: string,
): Promise<string> {
	const billing = await getOrgBilling(orgId);
	if (billing?.stripeCustomerId) {
		if (billingEmail) {
			await getStripe().customers.update(billing.stripeCustomerId, {
				email: billingEmail,
			});
		}
		return billing.stripeCustomerId;
	}

	const db = getServiceDb();
	const [u] = await db
		.select({ email: user.email, name: user.name })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	const [org] = await db
		.select({ name: organization.name })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);

	const customer = await getStripe().customers.create({
		email: billingEmail || u?.email,
		name: org?.name,
		metadata: { organization_id: orgId, created_by: userId },
		invoice_settings: { footer: STRIPE_INVOICE_FOOTER },
	});

	// Persist the customer id without disturbing any existing plan/status.
	await upsertOrgBilling({
		organizationId: orgId,
		plan: billing?.plan ?? "community",
		status: billing?.status ?? "none",
		stripeCustomerId: customer.id,
		stripeSubscriptionId: billing?.stripeSubscriptionId ?? null,
		seats: billing?.seats ?? null,
		currentPeriodEnd: billing?.currentPeriodEnd ?? null,
	});
	return customer.id;
}

/**
 * What the org-plan purchase's sweep found about one earlier subscription, as the answer to "may a new
 * one be minted beside it?" (#5463, #5489). NOTHING HERE IS REMEMBERED BETWEEN REQUESTS: the org-plan
 * purchase opens no payment hold (ADR 0002 §7), so each outcome is only what THIS request saw. The
 * create-a-team purchase does not use these: it closes its subscriptions under payment holds, which
 * remember (ADR 0002 S8).
 *   - `settled` — no money is moving: none was taken and the latest invoice can no longer be paid
 *     (voided, already void, or none), or what was taken is already refunded. Only this one mints;
 *   - `processing` — an `incomplete` subscription the sweep KEPT because its first payment is not proven
 *     unpaid. It was not cancelled, so the next purchase's sweep finds it again;
 *   - `refunded` — money was taken after the cancel, and this request refunded it in full;
 *   - `unsettled` / `unsettled_alerted` — nothing proves the subscription is closed and unpaid: a payment
 *     still processing or awaiting capture after the cancel, payments that could not be read (twice), an
 *     open invoice that could not be voided, or a cancel that could not be confirmed;
 *   - `needs_support` — money was taken after the cancel and the refund failed;
 *   - `unconfirmed` / `unconfirmed_alerted` — what was taken cannot be read: payments that are not
 *     PaymentIntents (or more than one page of them), or an invoice that reads `paid` although no
 *     PaymentIntent on it took the money.
 * Every outcome but `settled` and `processing` raises an operator alert (`alertPaymentNeedsSupport`);
 * the `_alerted` forms mean it reached a channel, which is the only case the customer is told so.
 */
type PaymentOutcome =
	| "settled"
	| "processing"
	| "refunded"
	| "unsettled"
	| "unsettled_alerted"
	| "needs_support"
	| "unconfirmed"
	| "unconfirmed_alerted";

/** `unsettled`, split by whether the operator alert it raised reached a channel. */
function unsettled(alerted: boolean): "unsettled" | "unsettled_alerted" {
	return alerted ? "unsettled_alerted" : "unsettled";
}

/** `unconfirmed`, split by whether the operator alert it raised reached a channel. */
function unconfirmed(alerted: boolean): "unconfirmed" | "unconfirmed_alerted" {
	return alerted ? "unconfirmed_alerted" : "unconfirmed";
}

/**
 * What `cancelIncompleteSubscriptions` did: the subscriptions it cancelled as provably unpaid (each
 * with the `readFirstPayment` verdict that allowed it); the `incomplete` ones it KEPT because their
 * first payment is not provably unpaid — in flight, taken, or unreadable; for each one it tried to
 * cancel that did not end `cancelled` — a payment found afterwards, or a cancel that could not be
 * proven (#5489) — what became of it. Anything in `kept` or `unsettled` refuses the purchase. `overCap`
 * means the customer has more `incomplete` subscriptions than the sweep reads (`SWEEP_SUBSCRIPTION_CAP`):
 * nothing was cancelled, every list is empty, and the purchase refuses.
 */
interface IncompleteSweep {
	cancelled: { sub: Stripe.Subscription; firstPayment: FirstPayment }[];
	kept: Stripe.Subscription[];
	unsettled: PaymentOutcome[];
	overCap: boolean;
}

/**
 * What a caller tells the customer when an `incomplete` subscription's first payment is not proven
 * unpaid (`processing`): it was kept, not cancelled, so the next purchase's sweep reads it again and
 * refuses again until it settles.
 *
 * It does not promise "a minute" (#5463), and it names no deadline: a bank debit (SEPA, ACH) can take
 * several business days to settle. An unreadable payment clears on a retry once Stripe answers.
 */
const PAYMENT_MAY_BE_UNDER_WAY = sentence("paymentMayBeUnderWay");

/** What a caller tells the customer when this request refunded a payment taken for a cancelled checkout. */
const EARLIER_PAYMENT_REFUNDED = sentence("earlierPaymentRefunded");

/** Where the customer reaches support from a billing refusal: the operator's published support inbox. */
const SUPPORT_EMAIL = LEGAL_ENTITY.supportEmail;

/**
 * What a caller tells the customer when an earlier subscription is not proven closed and unpaid
 * (`unsettled`). It does NOT say a later purchase stays blocked, or that they won't be charged twice:
 * nothing records this refusal, and a subscription cancelled while its payment was processing (or
 * whose invoice could not be voided) is invisible to the next purchase's sweep, which lists only
 * `incomplete` ones. So it tells the customer the two things that are true — wait and retry, or ask
 * support first — and it claims no alert (`EARLIER_PAYMENT_UNSETTLED_ALERTED` does, when one reached a
 * channel).
 */
const EARLIER_PAYMENT_UNSETTLED = sentence("earlierPaymentUnsettled");

/** `EARLIER_PAYMENT_UNSETTLED` when the operator alert DID reach a channel (`unsettled_alerted`). */
const EARLIER_PAYMENT_UNSETTLED_ALERTED = sentence("earlierPaymentUnsettledAlerted");

/**
 * What a caller tells the customer when a payment taken for a cancelled checkout could not be refunded
 * (`needs_support`). It does not say a later purchase is blocked (nothing records it), and it does not
 * say anyone was alerted: the customer is sent to support before trying again.
 */
const EARLIER_PAYMENT_NEEDS_SUPPORT = sentence("earlierPaymentNeedsSupport");

/**
 * What a caller tells the customer when nothing proves what an earlier payment took (`unconfirmed`):
 * a payment that is not a PaymentIntent, or an invoice paid by something other than a PaymentIntent.
 * It claims neither that money moved nor that a later purchase is blocked, nor that anyone was alerted
 * (#5489): the alert did not reach a channel, so the customer is the one who has to tell support.
 */
const EARLIER_PAYMENT_UNCONFIRMED = sentence("earlierPaymentUnconfirmed");

/**
 * `EARLIER_PAYMENT_UNCONFIRMED` when the operator alert DID reach a channel (`unconfirmed_alerted`):
 * an alert delivery was queued to a channel bound to an enabled rule for the event, so saying it was
 * raised is true.
 */
const EARLIER_PAYMENT_UNCONFIRMED_ALERTED = sentence("earlierPaymentUnconfirmedAlerted");

/**
 * What a caller tells the customer when there are more earlier checkouts than the purchase reads before
 * it refuses (ADR 0002 §4.5): more `incomplete` subscriptions on one customer than
 * `SWEEP_SUBSCRIPTION_CAP`, or more unfinished create-a-team setups than `UNLINKED_SETUP_CUSTOMER_CAP`
 * customers. It claims no alert: whether one reached a channel is not threaded through to this copy.
 */
const TOO_MANY_EARLIER_CHECKOUTS = sentence("tooManyEarlierCheckouts");

/** What the org-plan purchase tells the customer when the org already has a live plan: the row's, or one Stripe lists (#5977). */
const LIVE_PLAN_REFUSAL = sentence("livePlanRefusal");

/**
 * What the resume lookup tells the creator about an unpaid create-a-team checkout whose team already has
 * another live plan (ADR 0002 §5.5 style, C120): it is not payable here, and left unpaid it closes itself.
 */
const NOT_PAYABLE_BESIDE_LIVE_PLAN = sentence("notPayableBesideLivePlan");

/** The same, when the team's plan is `past_due`: the path that charges once is fixing that plan's card (ADR 0004 D7). */
const NOT_PAYABLE_BESIDE_UNPAID_PLAN = sentence("notPayableBesideUnpaidPlan");

/**
 * What the org-plan flows tell the customer when the org's plan is `past_due` (ADR 0004 D7): the row names
 * a Stripe subscription and reads `past_due`, or the live check finds a `past_due` or `unpaid` one. The
 * path that charges once is fixing the card on that plan, so the copy names it.
 */
const UNPAID_PLAN_REFUSAL = sentence("unpaidPlanRefusal");

/**
 * What the org-plan flows tell the customer when the org's row is a live, unexpired off-Stripe grant
 * (ADR 0004 D5, D8): no Stripe subscription stands behind it, so it names neither an invoice nor a card.
 */
const CONTRACT_PLAN_REFUSAL = sentence("contractPlanRefusal");

/**
 * What the org-plan purchase tells the customer when its live check finds a `paused` subscription on the
 * org's customer (ADR 0004 D2 (c)). It says "a subscription on this organization's billing account", not
 * "this organization's plan", because the check counts every non-AI subscription on the customer (a legacy shared one
 * included).
 */
const PAUSED_PLAN_REFUSAL = sentence("pausedPlanRefusal");

/**
 * What the org-plan purchase tells the customer when its live check (`liveOrgPlanCheck`) met more
 * subscriptions on the org's customer than `SWEEP_SUBSCRIPTION_CAP`, so it read none of them as clear.
 * It claims no alert: whether one reached a channel is not threaded through to this copy.
 */
const TOO_MANY_SUBSCRIPTIONS_TO_CHECK = sentence("tooManySubscriptionsToCheck");

/** The event the platform operator's alert rules route; the one `alertPaymentNeedsSupport` raises. */
const OPERATOR_ALERT_EVENT = "system.platform.payment_needs_support";

/**
 * Logs, and alerts the platform operator about, a purchase finding — of the create-a-team purchase or the
 * org-plan one — whose wording is NOT `alertPaymentNeedsSupport`'s: that one always says the subscription
 * is one "which the purchase flow cancelled or was replacing", which is false for these (ADR 0002 §4.2 (1)). `subject` is the alert's
 * resource, so a rule's throttle collapses repeats for the same one. Raised on the platform operator's
 * org (`ALETHIA_PLATFORM_ALERT_ORG_ID`); with it unset only the log line is written. Resolves true only
 * when a delivery was queued to a channel. Never throws.
 */
async function alertOperator(input: {
	title: string;
	subject: { type: "stripe_subscription" | "stripe_customer" | "user"; id: string };
	summary: string;
}): Promise<boolean> {
	console.error(`[billing] operator alert — ${input.summary}`);
	const orgId = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
	if (!orgId) return false;
	try {
		const queued = await emitAlertEvent(orgId, OPERATOR_ALERT_EVENT, {
			title: input.title,
			summary: input.summary,
			severity: "critical",
			resource_type: input.subject.type,
			resource_id: input.subject.id,
		});
		return queued > 0;
	} catch (err) {
		log.error(`[alerts] emit failed (${OPERATOR_ALERT_EVENT})`, { err, event: OPERATOR_ALERT_EVENT });
		return false;
	}
}

/**
 * ADR 0002 §4.2 (1): the create-a-team sweep met an `incomplete` subscription on one of the user's
 * customers that is not the user's create-a-team subscription — an org's plan or AI checkout on a shared
 * customer, or another user's. It was left alone, and the purchase is NOT refused for it (it cannot
 * double-charge this purchase); this alert is the trace a person acts on.
 */
async function alertForeignSubscription(sub: Stripe.Subscription, customerId: string, userId: string): Promise<void> {
	await alertOperator({
		title: "A create-a-team purchase left another payer's checkout alone",
		subject: { type: "stripe_subscription", id: sub.id },
		summary: `Subscription ${sub.id} (customer ${customerId}) is incomplete on a customer the create-a-team purchase of user ${userId} sweeps, but it is not that user's create-a-team subscription (created_by ${sub.metadata?.created_by ?? "none"}, organization_id ${sub.metadata?.organization_id ?? "none"}). It was not cancelled. Check why the customer is shared.`,
	});
}

/** ADR 0002 §4.5: a customer has more `incomplete` subscriptions than the sweep reads, so the purchase refused. */
async function alertSweepOverCap(customerId: string): Promise<void> {
	await alertOperator({
		title: "A purchase refused: too many incomplete subscriptions to sweep",
		subject: { type: "stripe_customer", id: customerId },
		summary: `Customer ${customerId} has more than ${SWEEP_SUBSCRIPTION_CAP} incomplete subscriptions, so the purchase sweep read none of them and refused. Clear them by hand.`,
	});
}

/** What a caller tells the customer when another purchase for the same payer holds the lock or lease past the wait. */
const PURCHASE_IN_PROGRESS = sentence("purchaseInProgress");

/**
 * What a purchase under a lease (create-a-team's `user:<user>`, or the org-plan flows' `org-plan:<org>`)
 * tells the customer when it lost that lease mid-request (a fence threw `PurchaseLeaseLostError`): another
 * request took it over, OR it simply lapsed while this one was waiting on Stripe and nobody took it.
 * Either way this request stopped before its next Stripe write.
 */
const PURCHASE_STOPPED = sentence("purchaseStopped");

/** Where the open-setup guard sends the setup's creator (ADR 0002 §5.5). */
const OPEN_SETUP_CREATOR_NEXT = sentence("openSetupCreatorNext");

/**
 * The open-setup guard's refusal, to the setup's creator (ADR 0002 §5.5). When an open payment hold
 * names the setup's subscription, that hold's clause replaces the first sentence (`holdClause`).
 */
const OPEN_SETUP_CREATOR_FIRST = sentence("openSetupCreatorFirst");
const OPEN_SETUP_CREATOR = `${OPEN_SETUP_CREATOR_FIRST} ${OPEN_SETUP_CREATOR_NEXT}`;

/**
 * The open-setup guard's refusal, to anyone but the creator (ADR 0002 §5.5): it names who started the
 * setup and offers support. It never says "finish" or "finished", in any form — the setup is the
 * creator's to complete, and this member can do nothing with that word but misread it as an action.
 */
function openSetupOtherMember(creator: string): string {
	return `${creator} started paying for this organization's plan and it is still being set up, so a plan cannot be started here yet. Ask them, or contact support at ${SUPPORT_EMAIL}.`;
}

/** The open-setup guard's refusal when its Stripe read failed — it fails closed (ADR 0002 §5.7). */
const OPEN_SETUP_UNCHECKED = sentence("openSetupUnchecked");

/**
 * THE OPEN-SETUP GUARD (ADR 0002 §5.7, #5714). An org is created before its paid create-a-team
 * subscription X is linked to it, so its billing row cannot show X yet; a plan, a Checkout or a trial
 * started there in that window minted a second subscription Y beside X, and X then renewed unseen.
 * `createSubscriptionIntent`, `createCheckoutSession` and `startProTrial` call this before any Stripe
 * write and refuse with what it returns; null lets the purchase proceed.
 *
 * It reads every OPEN setup naming the org (service role: the buyer may be a co-owner, whom RLS shows
 * nothing of the creator's row) and runs the setup closer on each first, so an ended X, or one already
 * linked in Stripe, never blocks the org. A setup still open after that refuses — the creator is sent to
 * Create an organization or support, anyone else is told who started it. Only the creator's display name, from
 * the org's own member list, leaves the creator's row. A closer that THROWS refuses the purchase with
 * the try-again clause: a failed read never passes it (fail closed).
 *
 * Guard order (ADR 0002 §5.7): the guard's copy appears only where a purchase could otherwise proceed.
 * An `incomplete` X the closer leaves open beside ANOTHER live plan on the org's row (C120), with no open
 * hold on X, refuses with the row predicate's copy instead — Checkout runs this guard before the row
 * predicate, so without this it read "the paid setup has not finished". Any other open setup keeps the
 * guard's copy, and an open hold on X keeps its clause (§5.5).
 */
async function openSetupRefusal(actor: { userId: string; orgId: string }): Promise<string | null> {
	const rows = await openPendingOrgSetupsForOrg(actor.orgId);
	for (const row of rows) {
		// The closer answers a closed or linked row without reading X (`settleOpenSetup`'s first lines), so
		// the guard does not read X for one either. `openPendingOrgSetupsForOrg` selects open rows only, so
		// in production this is the closer's contract kept, not a branch that fires; the C81 "refuses
		// nothing" case hands the guard such rows and pins that no Stripe read is made for them.
		if (row.closed_at || row.linked_at) continue;
		let verdict: Awaited<ReturnType<typeof settleOpenSetup>>;
		let besideLivePlanCopy: string | null = null;
		try {
			let sub: Stripe.Subscription | null = null;
			try {
				sub = await getStripe().subscriptions.retrieve(row.subscription_id);
			} catch (e) {
				// A missing X is the closer's to judge (it answers open, C97); any other failure fails closed.
				if (!isStripeResourceMissing(e)) throw e;
			}
			verdict = await settleOpenSetup(row, sub ? { sub, orgId: actor.orgId } : { orgId: actor.orgId });
			// Inside the try, so a hold read or a row read that throws fails closed with the try-again copy.
			if (verdict === "open" && sub?.status === "incomplete" && !(await openPaymentHoldOn(row.subscription_id))) {
				const billing = await getOrgBilling(actor.orgId);
				if (namesOtherLivePlan(billing, row.subscription_id)) besideLivePlanCopy = orgRowBlocksNewPlan(billing) ?? LIVE_PLAN_REFUSAL;
			}
		} catch (e) {
			log.error(`[billing] open-setup guard could not check ${row.subscription_id}`, { err: e, subscription_id: row.subscription_id });
			return OPEN_SETUP_UNCHECKED;
		}
		if (verdict !== "open") continue;
		if (besideLivePlanCopy) return besideLivePlanCopy;
		// Message selection, not access control: the purchase is refused either way, and `actor` was
		// authorized by the PDP for this org upstream. This only picks which sentence the refusal reads.
		if (row.user_id === actor.userId) return creatorRefusal(row.subscription_id); // authz-scope-ok: picks the refusal's wording (creator vs co-owner); the refusal itself is unconditional and the caller is PDP-authorized upstream
		return openSetupOtherMember(await setupCreatorName(actor.orgId, row.user_id));
	}
	return null;
}

/**
 * The guard's refusal to the setup's creator: the clause of the open payment hold on the setup's
 * subscription in place of the first sentence, then where to go — else `OPEN_SETUP_CREATOR`. A clause
 * it returns stamps that hold's `notice_last_sent_at` (`stampCarriedClauses`). A
 * `refund_pending` hold does not block (Q10), so its clause cannot say why the plan is refused: the
 * refusal keeps its own first sentence, and the clause says only that the refund was issued.
 */
async function creatorRefusal(subscriptionId: string): Promise<string> {
	const hold = await openPaymentHoldOn(subscriptionId);
	const clause = hold ? holdClause(hold, { refusing: true }) : null;
	if (!hold || !clause) return OPEN_SETUP_CREATOR;
	await stampCarriedClauses([hold.id]);
	return hold.state === "refund_pending"
		? `${OPEN_SETUP_CREATOR_FIRST} ${clause} ${OPEN_SETUP_CREATOR_NEXT}`
		: `${clause} ${OPEN_SETUP_CREATOR_NEXT}`;
}

/**
 * The setup creator's name as the org's member list shows it, or "Another member of this organization" when
 * the creator is no longer a member of the org.
 */
async function setupCreatorName(orgId: string, userId: string): Promise<string> {
	const [creator] = await getServiceDb()
		.select({ name: user.name, email: user.email, username: user.username })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	return creator ? displayName(creator) : "Another member of this organization";
}

/**
 * The refusal for a set of `PaymentOutcome`s — the most serious one wins — or null when none refuses.
 * A form whose alert reached nobody outranks the one whose alert did, so the copy never says "we have
 * raised an alert" while any of the payments it covers was not alerted on.
 */
function refusalFor(outcomes: readonly PaymentOutcome[]): string | null {
	if (outcomes.includes("needs_support")) return EARLIER_PAYMENT_NEEDS_SUPPORT;
	if (outcomes.includes("unconfirmed")) return EARLIER_PAYMENT_UNCONFIRMED;
	if (outcomes.includes("unconfirmed_alerted")) return EARLIER_PAYMENT_UNCONFIRMED_ALERTED;
	if (outcomes.includes("unsettled")) return EARLIER_PAYMENT_UNSETTLED;
	if (outcomes.includes("unsettled_alerted")) return EARLIER_PAYMENT_UNSETTLED_ALERTED;
	if (outcomes.includes("processing")) return PAYMENT_MAY_BE_UNDER_WAY;
	if (outcomes.includes("refunded")) return EARLIER_PAYMENT_REFUNDED;
	return null;
}

/**
 * Refunds a PaymentIntent in full under an idempotency key derived from it. Within Stripe's 24-hour
 * idempotency window a repeated request with the same key replays the FIRST request's saved result: a
 * successful refund is replayed instead of a second one being made, and a refund that failed once
 * Stripe began executing it is replayed as that same failure — a repeat inside the window cannot
 * succeed where the first attempt failed. A charge Stripe says is already refunded is
 * `already_refunded`; any other failure is `failed`, with the error.
 */
async function refundTakenPayment(
	paymentIntentId: string,
	fence: StripeWriteFence,
): Promise<{ result: "refunded" | "already_refunded" } | { result: "failed"; error: unknown }> {
	await fence();
	try {
		await getStripe().refunds.create(
			{ payment_intent: paymentIntentId },
			{ idempotencyKey: `refund-cancelled-first-payment-${paymentIntentId}` },
		);
		return { result: "refunded" };
	} catch (e) {
		if (typeof e === "object" && e !== null && Reflect.get(e, "code") === "charge_already_refunded") {
			return { result: "already_refunded" };
		}
		return { result: "failed", error: e };
	}
}

/**
 * Runs a Stripe read, and runs it ONCE more if it fails (#5489): a single 429, 5xx or dropped
 * connection is not allowed to decide a purchase. The second failure is thrown to the caller, which
 * must treat it as "not proven".
 */
async function readTwice<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch {
		return read();
	}
}

/**
 * Proves a cancelled subscription's latest invoice can no longer be paid (#5489). Cancelling a
 * subscription does not void its open invoice — Stripe only stops collecting it automatically — so a
 * PaymentIntent awaiting the customer (`requires_payment_method`, `requires_confirmation`,
 * `requires_action`) stays confirmable from any page that still holds its client secret. A voided
 * invoice is not payable (docs.stripe.com/invoicing/overview, "Void invoices"), and Stripe voids only an
 * `open` or `uncollectible` invoice, so a void that succeeds also proves the invoice was not paid by
 * then.
 *   - `open` / `uncollectible`: voided — `voided`. A void that fails is followed by ONE re-read of the
 *     invoice: `void` by then (a void whose response was lost) is `voided`, anything else `failed`;
 *   - `void`, or no invoice at all: `nothing_payable`;
 *   - `paid`: `paid` — the caller decides what money it did not see means;
 *   - `draft`, or any status not listed here: `failed` — nothing proves it can never be paid. (An
 *     `incomplete` subscription's latest invoice is already finalized, so a draft is not expected.)
 * A read that fails twice (`readTwice`) is `failed`.
 */
async function voidPayableInvoice(
	sub: Pick<Stripe.Subscription, "latest_invoice">,
	fence: StripeWriteFence,
): Promise<{ result: "voided" | "nothing_payable" | "paid" } | { result: "failed"; error: unknown }> {
	const invoiceId =
		typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice?.id ?? null);
	if (!invoiceId) return { result: "nothing_payable" };
	const stripe = getStripe();
	let status: string | null;
	try {
		status = (await readTwice(() => stripe.invoices.retrieve(invoiceId))).status;
	} catch (e) {
		return { result: "failed", error: e };
	}
	if (status === "void") return { result: "nothing_payable" };
	if (status === "paid") return { result: "paid" };
	if (status !== "open" && status !== "uncollectible") {
		return {
			result: "failed",
			error: new Error(`invoice ${invoiceId} is ${status ?? "of no status"}; nothing proves it can never be paid`),
		};
	}
	await fence();
	try {
		await stripe.invoices.voidInvoice(invoiceId);
		return { result: "voided" };
	} catch (voidError) {
		try {
			const reread = await stripe.invoices.retrieve(invoiceId);
			if (reread.status === "void") return { result: "voided" };
		} catch {
			// The re-read failed too: nothing proves the void.
		}
		return { result: "failed", error: voidError };
	}
}

/** The Stripe customer id a subscription hangs off, whether or not `customer` was expanded. */
function subscriptionCustomerId(sub: Pick<Stripe.Subscription, "customer">): string {
	return typeof sub.customer === "string" ? sub.customer : sub.customer.id;
}

/**
 * Reads a subscription's payments right after the purchase flow cancelled it, and acts on them (#5463).
 * `customerId` is the Stripe customer it belongs to, named in any operator alert.
 * `settled` is returned ONLY when the subscription is cancelled (the caller proved that) AND its latest
 * invoice is voided, already void, or paid and refunded in full (#5489):
 *   - no money (none taken, or every PaymentIntent failed or was cancelled): its invoice is voided if it
 *     can still be paid (`voidPayableInvoice`) — `settled`. A void that fails is alerted on —
 *     `unsettled`. An invoice that reads `paid` although no PaymentIntent took money (a customer
 *     balance, an out-of-band payment) is alerted on — `unconfirmed`;
 *   - a PaymentIntent `processing` or awaiting capture: alerted on — `unsettled`;
 *   - payments that cannot be read, twice (`readTwice`): alerted on — `unsettled`;
 *   - money taken: each succeeded PaymentIntent is refunded in full (`refundTakenPayment`) — `refunded`,
 *     or `settled` when Stripe says they were refunded already. A refund that fails is alerted on —
 *     `needs_support`;
 *   - payments that are not PaymentIntents, or more than one page of them: alerted on — `unconfirmed`.
 * Nothing is recorded: the alert is the only trace a person can act on, because the next purchase's
 * sweep cannot see a cancelled subscription. The refund is issued only here, for a subscription this
 * request itself cancelled.
 */
async function settleCancelledSubscription(
	sub: Pick<Stripe.Subscription, "id" | "latest_invoice">,
	customerId: string,
	fence: StripeWriteFence,
): Promise<PaymentOutcome> {
	try {
		return await settleCancelledSubscriptionUnderFence(sub, customerId, fence);
	} catch (e) {
		// ANYTHING thrown between the cancel and the writes that settle it stops the purchase there: the
		// fence's `PurchaseLeaseLostError` (ADR 0002 §4.4 rule 1), and equally a renewal that throws because
		// the database is unreachable. Either way the invoice may still be open, or a payment unrefunded, and
		// nothing records this subscription — the next sweep lists only `incomplete` ones — so the alert is
		// the trace a person acts on. Then the error is thrown on.
		const invoiceId = typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice?.id ?? null);
		const stopped =
			e instanceof PurchaseLeaseLostError ? "lost its lease" : "failed with an error (see the log line)";
		await alertPaymentNeedsSupport({
			subscriptionId: sub.id,
			customerId,
			paymentIntentId: null,
			detail: `the purchase that ended it ${stopped} before it could void its latest invoice ${invoiceId ?? "(none)"} or refund its payment, so that invoice may still be payable, or a payment unrefunded.`,
			error: e,
		});
		throw e;
	}
}

/**
 * The body of `settleCancelledSubscription`: every Stripe write in it runs behind `fence`, which throws
 * `PurchaseLeaseLostError` when the purchase's lease is lost.
 */
async function settleCancelledSubscriptionUnderFence(
	sub: Pick<Stripe.Subscription, "id" | "latest_invoice">,
	customerId: string,
	fence: StripeWriteFence,
): Promise<PaymentOutcome> {
	let read: PaymentAfterCancel;
	try {
		read = await readTwice(() => readPaymentAfterCancel(sub));
	} catch (e) {
		const alerted = await alertPaymentNeedsSupport({
			subscriptionId: sub.id,
			customerId,
			paymentIntentId: null,
			detail: "its payments could not be read, twice, after the cancel, so nothing proves it took no money.",
			error: e,
		});
		return unsettled(alerted);
	}
	switch (read.kind) {
		case "no_money": {
			// No money now — but an open invoice can still be paid from a stale page. It is voided before
			// this subscription is called settled (#5489).
			const voided = await voidPayableInvoice(sub, fence);
			if (voided.result === "failed") {
				const alerted = await alertPaymentNeedsSupport({
					subscriptionId: sub.id,
					customerId,
					paymentIntentId: null,
					detail: "its latest invoice could not be voided, so its payment may still be completed from a page that holds it.",
					error: voided.error,
				});
				return unsettled(alerted);
			}
			if (voided.result === "paid") {
				const alerted = await alertPaymentNeedsSupport({
					subscriptionId: sub.id,
					customerId,
					paymentIntentId: null,
					detail: "its latest invoice reads paid, but no PaymentIntent on it took the money, so what was taken cannot be refunded automatically.",
				});
				return unconfirmed(alerted);
			}
			return "settled";
		}
		case "processing": {
			const alerted = await alertPaymentNeedsSupport({
				subscriptionId: sub.id,
				customerId,
				paymentIntentId: read.paymentIntentId,
				detail: "it was cancelled while this payment is processing. Nothing records it: if the payment succeeds, it must be refunded by hand.",
			});
			return unsettled(alerted);
		}
		case "unrecognised": {
			const alerted = await alertPaymentNeedsSupport({
				subscriptionId: sub.id,
				customerId,
				paymentIntentId: null,
				detail: "its invoice carries a payment that is not a PaymentIntent (or more than 100), so what was taken cannot be read or refunded automatically.",
			});
			return unconfirmed(alerted);
		}
		case "took_money": {
			let refunded = false;
			for (const paymentIntentId of read.succeeded) {
				const refund = await refundTakenPayment(paymentIntentId, fence);
				if (refund.result === "failed") {
					await alertPaymentNeedsSupport({
						subscriptionId: sub.id,
						customerId,
						paymentIntentId,
						detail: "its payment succeeded after the cancel, and the refund failed.",
						error: refund.error,
					});
					return "needs_support";
				}
				if (refund.result === "refunded") refunded = true;
			}
			return refunded ? "refunded" : "settled";
		}
	}
}

/** Subscription statuses under which Stripe will never collect a payment for it again. */
const ENDED_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

/**
 * Cancels a subscription that `readFirstPayment` just read as `never_paid`, then reads its payments
 * again (#5463). Stripe offers no "cancel only while unpaid", so a customer who completes the payment
 * between the read and the cancel pays for a subscription that is cancelled. That race is detected here,
 * not prevented, and acted on by `settleCancelledSubscription`: money taken is refunded; a payment still
 * processing, unreadable or unrefundable refuses THIS purchase and alerts an operator.
 *
 * A cancel that FAILS — a refusal, a 429, a 5xx, a dropped connection — proves nothing (#5489): the
 * subscription may still be `incomplete` with a PaymentIntent a stale page can confirm. The subscription
 * is read again once. Only `canceled` or `incomplete_expired` count as gone, and then it is settled like
 * any cancelled one (its invoice voided). Anything else, or a read that fails, is alerted on —
 * `unsettled` — and the caller must not mint beside it. It is still `incomplete`, so the next
 * purchase's sweep finds it and tries again.
 *
 * `customerId` is the Stripe customer it belongs to, named in any operator alert. `cancelled` means
 * gone, provably unpaid or refunded already, and its open invoice voided so no page
 * holding its client secret can pay it. Every other answer refuses.
 */
async function cancelNeverPaid(
	sub: Stripe.Subscription,
	customerId: string,
	fence: StripeWriteFence,
): Promise<"cancelled" | Exclude<PaymentOutcome, "settled">> {
	const stripe = getStripe();
	await fence();
	try {
		await stripe.subscriptions.cancel(sub.id);
	} catch (cancelError) {
		let status: string | null = null;
		try {
			status = (await stripe.subscriptions.retrieve(sub.id)).status;
		} catch {
			status = null;
		}
		if (status === null || !ENDED_SUBSCRIPTION_STATUSES.has(status)) {
			const alerted = await alertPaymentNeedsSupport({
				subscriptionId: sub.id,
				customerId,
				paymentIntentId: null,
				detail: `the cancel failed and the subscription reads ${status ?? "unreadable"}, so it may still be paid; nothing new is started beside it.`,
				error: cancelError,
			});
			return unsettled(alerted);
		}
	} finally {
		// Whether the cancel landed, failed, or the subscription had already ended, what the plan
		// card cached about it may now be wrong (lib/billing/subscription-cache.ts).
		forgetSubscription(sub.id);
	}
	const outcome = await settleCancelledSubscription(sub, customerId, fence);
	return outcome === "settled" ? "cancelled" : outcome;
}

/**
 * The most subscriptions `listCustomerSubscriptions` reads on one customer, in the status it lists
 * (`incomplete` for a sweep; every status, canceled ones included, for the create-a-team and org-plan live
 * checks), before it answers `over_cap` and the caller refuses (ADR 0002 §4.5).
 */
const SWEEP_SUBSCRIPTION_CAP = 1000;

/** One page of the sweep's `subscriptions.list` — Stripe's maximum. */
const SWEEP_PAGE = 100;

/**
 * Every subscription of `customerId` in `status` (`incomplete` for a sweep, `all` for the create-a-team
 * and org-plan live checks), paged to the end with `starting_after` (ADR 0002 §4.5, C20) — or `over_cap` when there are
 * more than `SWEEP_SUBSCRIPTION_CAP`. Never a list it stopped reading early: one more page beyond the cap
 * is what `over_cap` means, and the caller refuses on it. A page that fails is thrown.
 */
async function listCustomerSubscriptions(
	stripe: Stripe,
	customerId: string,
	status: "incomplete" | "all",
): Promise<{ kind: "all"; subs: Stripe.Subscription[] } | { kind: "over_cap" }> {
	const subs: Stripe.Subscription[] = [];
	let startingAfter: string | undefined;
	for (;;) {
		const page = await stripe.subscriptions.list({
			customer: customerId,
			status,
			limit: SWEEP_PAGE,
			...(startingAfter ? { starting_after: startingAfter } : {}),
		});
		subs.push(...page.data);
		const last = page.data.at(-1);
		if (!page.has_more || !last) return { kind: "all", subs };
		if (subs.length >= SWEEP_SUBSCRIPTION_CAP) return { kind: "over_cap" };
		startingAfter = last.id;
	}
}

/**
 * CLASSIFICATION (ADR 0002 §2, §4.2): a subscription is user `userId`'s create-a-team subscription when
 * ITS OWN metadata has `created_by = userId` and no `organization_id`. The customer it hangs off is never
 * evidence — a customer can be shared with an org whose org-plan or AI checkout sits beside it.
 */
function isCreateATeamSubscriptionOf(sub: Pick<Stripe.Subscription, "metadata">, userId: string): boolean {
	return sub.metadata?.created_by === userId && !sub.metadata?.organization_id;
}

/**
 * THE ORG-PLAN SWEEP: cancels the org customer's dangling `incomplete` subscriptions — the never-paid
 * first-invoice subs that a re-opened upgrade sheet would otherwise pile up (each one Stripe
 * auto-generates a draft invoice for). Stateless: it lists Stripe directly rather than the DB, so it
 * cleans up even the subs that were never persisted to organization_billing — the exact leak the old
 * DB-only guard missed. A list that fails is thrown, so nothing is minted. It touches only the ORG-PLAN
 * subscriptions on the customer (`isOrgPlanSubscription`, ADR 0002 §10.2 F2): the org's standalone AI
 * checkout shares this customer, is minted under its own `ai:<org>` lock, and is neither cancelled nor
 * kept here, so it never refuses an org-plan purchase either. (The create-a-team purchase has its own
 * sweep, under payment holds: `closeOrKeep`.)
 *
 * Every page is read (`listCustomerSubscriptions`); a customer with more than `SWEEP_SUBSCRIPTION_CAP`
 * of them is not swept at all and answers `overCap`, which refuses.
 *
 * WHICH CLIENT (ADR 0002 S2 hand-off, decided in S3). This sweep and its helpers — `cancelNeverPaid`,
 * `voidPayableInvoice`, `refundTakenPayment` — stay on the shared client (`getStripe()`, the SDK's
 * 80s / 2 retries), not the purchase client: the first-payment reads they depend on
 * (`lib/billing/first-payment.ts`) are on the shared client anyway. Only the org-plan mint, the Checkout
 * session's create and expire, and the trial's mint moved to the purchase client (ADR 0004 O4, D3). Each
 * Stripe write here still runs behind `fence`, the org-plan lease's renewal (§4.4 rule 1), so a request
 * that lost the lease stops before its next one.
 *
 * `incomplete` is not "never paid": Stripe keeps a subscription `incomplete` while its first payment
 * is `processing`, and until its invoice settles after the payment succeeded. So each one is cancelled
 * only when `readFirstPayment` proves it unpaid (read twice, `readTwice`); any other — or one whose
 * payment cannot be read — is KEPT and returned, and the caller must not start a second purchase beside
 * it. Every one it tried to cancel that did not end `cancelled` (`cancelNeverPaid`) — a payment that
 * completed between the read and the cancel, or a cancel that could not be proven — is reported in
 * `unsettled` with what became of it.
 */
async function cancelIncompleteSubscriptions(customerId: string, fence: StripeWriteFence): Promise<IncompleteSweep> {
	const sweep: IncompleteSweep = { cancelled: [], kept: [], unsettled: [], overCap: false };
	const listed = await listCustomerSubscriptions(getStripe(), customerId, "incomplete");
	if (listed.kind === "over_cap") return { ...sweep, overCap: true };
	for (const s of listed.subs) {
		// F2: an AI subscription is not this sweep's to cancel or keep.
		if (!isOrgPlanSubscription(s)) continue;
		let firstPayment: FirstPayment;
		try {
			firstPayment = await readTwice(() => readFirstPayment(s));
		} catch {
			firstPayment = "not_proven_unpaid";
		}
		if (firstPayment !== "never_paid") {
			sweep.kept.push(s);
			continue;
		}
		const outcome = await cancelNeverPaid(s, customerId, fence);
		if (outcome === "cancelled") sweep.cancelled.push({ sub: s, firstPayment });
		else sweep.unsettled.push(outcome);
	}
	return sweep;
}

/**
 * THE ORG-PLAN LIVE CHECK (ADR 0002 §10.2 F3, #5977; ADR 0004 D2 (c)): every subscription on the org's
 * customer, of every status, paged to the end (`listCustomerSubscriptions`). A live one (ADR 0002 §2:
 * `active`, `trialing`, `past_due`, `unpaid`, `paused`) that `isOrgPlanSubscription` counts refuses, with
 * copy by status: `active`/`trialing` "change the plan instead", `past_due`/`unpaid` D7's unpaid-invoice
 * copy, `paused` the contact-support copy. When more than one is live, that order picks the copy. The row
 * alone cannot see one whose webhook has not been written yet. An AI subscription on the same customer is
 * not a plan. Over the cap it refuses and alerts the operator; a page that fails is thrown, so nothing is
 * minted. Answers the refusal's copy, or null when the purchase may go ahead.
 */
async function liveOrgPlanCheck(customerId: string): Promise<string | null> {
	const listed = await listCustomerSubscriptions(getStripe(), customerId, "all");
	if (listed.kind === "over_cap") {
		await alertOperator({
			title: "An org-plan purchase refused: too many subscriptions to check",
			subject: { type: "stripe_customer", id: customerId },
			summary: `Customer ${customerId} has more than ${SWEEP_SUBSCRIPTION_CAP} subscriptions, so the org-plan purchase's live check read none of them as clear and refused. Canceled subscriptions count toward the cap (the check lists every status) and Stripe keeps them, so cancelling more does not clear it. The fix is a new Stripe customer for the org: once no live subscription remains on this one, point the org's organization_billing stripe_customer_id at a customer with no subscription history.`,
		});
		return TOO_MANY_SUBSCRIPTIONS_TO_CHECK;
	}
	const live = new Set(
		listed.subs.filter((s) => isLiveSubscriptionStatus(s.status) && isOrgPlanSubscription(s)).map((s) => s.status),
	);
	if (live.has("active") || live.has("trialing")) return LIVE_PLAN_REFUSAL;
	if (live.has("past_due") || live.has("unpaid")) return UNPAID_PLAN_REFUSAL;
	if (live.has("paused")) return PAUSED_PLAN_REFUSAL;
	return null;
}

/**
 * THE ROW PREDICATE (ADR 0004 D5, D7): whether the org's billing row already stands for a plan, so no
 * org-plan flow (`createSubscriptionIntent`, `createCheckoutSession`, `startProTrial`) may start another.
 * Each caller runs it on a fresh row read before any Stripe call. Answers the refusal's copy, or null:
 *
 * - a row naming a plan subscription (Stripe or Paddle) that is `active` or `trialing`: "change the
 *   plan instead";
 * - a row naming a plan subscription that is `past_due` (Stripe's `past_due` or `unpaid`): D7's copy;
 * - a row naming NO subscription is judged by D5 alone, whatever its status: a live grant (`active`,
 *   `trialing` or `past_due`) whose term has not lapsed (`isManualGrantExpired`) gets the contract copy,
 *   and a lapsed one does not refuse, because buying is the way back to a plan.
 */
function orgRowBlocksNewPlan(row: OrgPlanRow | null, now: Date = new Date()): string | null {
	if (!row) return null;
	if (hasPlanSubscription(row)) {
		if (row.status === "active" || row.status === "trialing") return LIVE_PLAN_REFUSAL;
		if (row.status === "past_due") return UNPAID_PLAN_REFUSAL;
		return null;
	}
	return isLiveGrant(row, now) ? CONTRACT_PLAN_REFUSAL : null;
}

/** The org-plan columns of an `organization_billing` row that the row predicate reads. */
interface OrgPlanRow {
	stripeSubscriptionId: string | null;
	paddleSubscriptionId: string | null;
	status: string;
	currentPeriodEnd: Date | null;
}

/**
 * Whether the row is a live off-provider grant (ADR 0004 §2, D5): it names no plan subscription at any
 * provider (`hasPlanSubscription`), its
 * status is `active`, `trialing` or `past_due`, and its term has not lapsed (`isManualGrantExpired`).
 */
function isLiveGrant(row: OrgPlanRow | null, now: Date = new Date()): boolean {
	if (!row || hasPlanSubscription(row)) return false;
	const grantStatus = row.status === "active" || row.status === "trialing" || row.status === "past_due";
	return grantStatus && !isManualGrantExpired(row, now);
}

/** A sweep as `PaymentOutcome`s: a kept subscription may be under way; an unsettled one says what became of it. */
function sweepOutcomes(sweep: IncompleteSweep): PaymentOutcome[] {
	return [...sweep.unsettled, ...sweep.kept.map((): PaymentOutcome => "processing")];
}

/**
 * Starts a Stripe Checkout to subscribe the active org to a paid plan. Requires a real
 * org (not the personal scope — create a workspace first). Returns the redirect URL.
 */
/**
 * THE gate. Every action below that can take money calls this before it touches Stripe.
 *
 * It is a thin wrapper on purpose: the RULE lives in lib/billing/eligibility.ts, and this only
 * supplies the org's declared payer facts. Six conversion entry points each carrying their own
 * version of the rule is how a compliance requirement becomes decorative — the seventh will not
 * have one — so `tests/billing/eligibility-coverage.test.ts` reds when an exported action in this
 * file reaches Stripe's subscription/payment APIs without passing through here.
 */
async function gatePaidConversion(
	actor: {
		userId: string;
		orgId: string;
	},
	sale?: SaleAmount | null,
	provider: BillingProviderId = "stripe",
): Promise<void> {
	// Every purchase in this file sells through Stripe, so the gate judges Stripe's market (Alethia as
	// the seller) whatever the instance's BILLING_PROVIDER says. The one exception is the trial, which a
	// Paddle org starts as a local grant and later converts through Paddle: `startProTrial` passes the
	// rail it starts on. The sale is passed only when known, so a trial (no charge) asks without one.
	await assertOrgPaidConversionAllowed(actor.userId, actor.orgId, sale ?? null, provider);
}

/**
 * The catalog price of what is about to be sold, for the gate's threshold check ("stop BEFORE the sale
 * that crosses", #7324). The catalog, not Stripe: the gate runs before any Stripe call, and the
 * threshold check converts conservatively anyway. Null when the product has no list price (Enterprise).
 */
function catalogSale(amountMinor: () => number, currency: SupportedCurrency): SaleAmount | null {
	try {
		return { amountMinor: amountMinor(), currency };
	} catch {
		return null;
	}
}

/** The first invoice's total and currency on a freshly minted subscription, for the order record. */
function firstInvoiceCharge(
	invoice: Pick<Stripe.Invoice, "total" | "currency"> | null,
	fallback: SaleAmount | null,
	currency: string,
): { totalMinorUnits: number; currency: string } {
	if (invoice) return { totalMinorUnits: invoice.total, currency: invoice.currency };
	return { totalMinorUnits: fallback?.amountMinor ?? 0, currency: fallback?.currency ?? currency };
}

/**
 * Starts hosted Checkout for the active org's plan. The org's payer facts are read by the gate, and the
 * order is recorded (`commerce_order`) once the session exists (#7324).
 *
 * @param opts.billingAddress the billing address collected with the declaration, written to the
 *   customer before the session; omitted, the customer must already carry a complete address in the
 *   declared country, or the purchase is refused before Stripe is asked for a session.
 */
export async function createCheckoutSession(
	plan: PaidPlan,
	opts: {
		billingAddress?: OrderBillingAddressInput;
		immediateStart?: ImmediateStartConsent;
		/** The currency the pricing page showed (`?currency=` on `/start`), unvalidated. */
		shownCurrency?: string;
		/**
		 * The quote of the price the caller showed (`LivePlanPrice.priceQuote`), bound by `bindQuote`; a missing
		 * or `null` quote is refused. `/start` passes `SERVER_STARTED_SALE` (it shows no price of its own: hosted
		 * Checkout shows the Prices it charges), which no browser can send.
		 */
		priceQuote: QuoteBinding;
		/**
		 * How a Pro Checkout starts (lib/billing/pro-order.ts): `pay-now` charges the first month today,
		 * `first-month-free` (the default, `/start`'s hand-off from the public "Start free trial") puts a
		 * free month on the card first. Ignored for a flat plan, which always starts today.
		 */
		start?: ProStart;
	},
): Promise<{ url: string }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	// Stripe-direct card checkout is off until the NRA e-shop registration exists (direct-card.ts).
	assertDirectCardCheckoutEnabled();
	if (actor.orgId === actor.userId) {
		throw new PurchaseRefusedError("Create an organization before subscribing to a plan.");
	}
	// Before any Stripe write (#5714): the org's unlinked paid setup must not get a plan beside it. It runs
	// before the row predicate, so its closer still adopts a linked X the row names (ADR 0002 C96).
	const openSetup = await openSetupRefusal(actor);
	if (openSetup) throw new PurchaseRefusedError(openSetup);
	// The row predicate (ADR 0004 D5, D7), on a row read after the guard, before the lock and any Stripe write.
	const checkoutRow = await getOrgBilling(actor.orgId);
	const rowRefusal = orgRowBlocksNewPlan(checkoutRow);
	if (rowRefusal) throw new PurchaseRefusedError(rowRefusal);
	// The gate judges the sale in the currency it will be charged in (lib/billing/sale-currency.ts).
	const gateCurrency = await orgSaleCurrency(checkoutRow, checkoutRow?.billingCountry);
	await gatePaidConversion(actor, catalogSale(() => planUnitAmountCents(plan, gateCurrency), gateCurrency));
	// The same two org-plan keys `createSubscriptionIntent` takes, in the same order (ADR 0004 D3,
	// `withOrgPlanPurchaseKeys`): an intent and a Checkout in two tabs run one after another, so the second
	// one's live check runs after the first one's Stripe writes. That orders them; it does not stop a double
	// plan. An intent's subscription stays `incomplete` until it is paid, the live check does not count
	// `incomplete`, and Checkout has no sweep, so a Checkout after an unpaid intent still opens a session
	// beside it (ADR 0004 C21, owned by O6).
	// The sale, resolved ONCE for this purchase: the shown-currency check and the session read the same
	// Prices, and a quote the caller showed must be this sale's (lib/billing/sale-prices.ts).
	const sale = await resolvePlanSale(plan);
	bindQuote(opts?.priceQuote, sale);
	// The shown currency, checked against the live prices the session bills, read before the purchase keys.
	const shown = opts?.shownCurrency === undefined ? null : await liveShownCurrency(sale, opts.shownCurrency);
	const run = await withOrgPlanPurchaseKeys(actor.orgId, (lease) =>
		startCheckoutSession(actor, sale, lease, shown, opts?.start ?? "first-month-free", opts?.billingAddress, opts?.immediateStart),
	);
	if (!run.ran) throw new PurchaseRefusedError(run.lost ? PURCHASE_STOPPED : PURCHASE_IN_PROGRESS);
	return run.value;
}

/**
 * The currency the pricing page showed, when every price `plan`'s Checkout bills quotes it
 * (lib/billing/shown-currency.ts); null for anything else. A failed Stripe read throws: the sale must
 * not go ahead in a currency nobody checked.
 */
async function liveShownCurrency(sale: PlanSale, raw: string): Promise<SupportedCurrency | null> {
	const ids = planCheckoutLineItems(sale).flatMap((item) => (typeof item.price === "string" ? [item.price] : []));
	const prices = await Promise.all(
		ids.map((id) => getStripe().prices.retrieve(id, { expand: ["currency_options"] })),
	);
	return validatedShownCurrency(raw, prices);
}

/**
 * How long a Checkout session's URL stays payable, in seconds (ADR 0004 D3, Q8): Stripe's minimum of 30
 * minutes after the session's creation (S16), plus one minute. `expires_at` is computed from this
 * server's clock before the request leaves, and Stripe measures the minimum from its own creation time, so
 * a value of exactly 30 minutes would be refused whenever the request's latency or the clocks' skew ate
 * into it. The minute is that margin.
 */
const CHECKOUT_SESSION_LIFETIME_SECONDS = 31 * 60;

/**
 * The body of `createCheckoutSession`, run under the org's two purchase keys: resolves the customer, runs
 * the live check (`liveOrgPlanCheck`), and creates the hosted Checkout session, following ADR 0002 §4.4
 * rules 1–4 on `lease` (ADR 0004 D3): every Stripe write renews the lease first, the create demands the
 * mint deadline, the URL leaves only after a renewal made after the create (the artifact gate), and a
 * failed gate or a session with no URL is expired (the close-out). The session also carries the org at
 * the session level, `metadata.organization_id` (S17). Nothing in this build reads that key; it is written
 * from now on so that a later purchase can tell this org's open sessions from another org's (ADR 0004 D2
 * (a′), O6).
 */
async function startCheckoutSession(
	actor: { orgId: string; userId: string },
	sale: PlanSale,
	lease: PurchaseLease,
	shown: SupportedCurrency | null,
	start: ProStart,
	billingAddress?: OrderBillingAddressInput,
	immediateStart?: ImmediateStartConsent,
): Promise<{ url: string }> {
	const cfg = getStripeConfig();
	// §4.4 rule 1: `ensureCustomer` may create the org's customer, a Stripe write.
	await fenceFor(lease)();
	const customerId = await ensureCustomer(actor.orgId, actor.userId);
	// The row alone misses a live plan whose webhook has not been written yet (#5977).
	const livePlan = await liveOrgPlanCheck(customerId);
	if (livePlan) throw new PurchaseRefusedError(livePlan);
	// The payer's address on the customer BEFORE the session (#7324), so the first invoice carries it.
	// §4.4 rule 1: it may write the customer.
	await fenceFor(lease)();
	const order = await preparePaidOrder({
		orgId: actor.orgId,
		userId: actor.userId,
		customerId,
		billingAddress,
		stripe: getStripe(),
	});
	// A consumer's immediate-start request and acknowledgement, before the session exists (immediate-start.ts).
	const performance = requireOrderPerformance(order.capacity, immediateStart);
	// Stripe Tax (lib/billing/stripe-tax.ts): automatic tax, a required billing address, and the tax-ID
	// field for a buyer declared outside the EU only (an EU VAT number comes from the declaration).
	const tax = checkoutTaxParams(order.billingCountry);
	// The currency is decided from the DECLARED billing country (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere —
	// lib/billing/sale-currency.ts), always passed explicitly so Stripe's own IP lookup cannot pick a
	// different one. When that differs from what the pricing page showed, Checkout says so beside the
	// pay button (`currencyChangeNote`).
	const currency = await orgSaleCurrency(await getOrgBilling(actor.orgId), order.billingCountry);
	const note = currencyChangeNote(shown, currency);
	// The purchase's resolved sale (`createCheckoutSession`): no second lookup between the check and the session.
	const plan = sale.plan;
	// THE order (lib/billing/pro-order.ts), as the Start Pro modal quoted it: Pro bills the org's billable
	// seats and starts as the buyer chose; a flat plan is one item, charged today.
	const proPurchase = plan === "pro" ? proOrder(await countBillableSeats(actor.orgId), start) : null;
	const lineItems = planCheckoutLineItems(sale, proPurchase?.seats ?? 1);
	// THE MINT DEADLINE (§4.4 rule 2), as before `subscriptions.create`: the session is the payable artifact.
	await fenceFor(lease, mintDeadlineMs())();
	const session = await getPurchaseStripe().checkout.sessions.create(
		{
			mode: "subscription",
			customer: customerId,
			line_items: lineItems,
			// The session's own key (S17), separate from the subscription's below.
			metadata: { organization_id: actor.orgId },
			expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_LIFETIME_SECONDS,
			subscription_data: {
				metadata: { organization_id: actor.orgId },
				// A free first month only when the order has one: never on Pay now, never on a flat tier.
				...(proPurchase?.trialDays ? { trial_period_days: proPurchase.trialDays } : {}),
			},
			allow_promotion_codes: true,
			// Card only at launch (lib/billing/card-checkout.ts): no Link, no SEPA, no redirect method.
			payment_method_types: cardOnlyPaymentMethodTypes(),
			...tax,
			currency,
			...(note ? { custom_text: { submit: { message: note } } } : {}),
			// The hosted page in the buyer's interface language (i18n/request.ts).
			locale: stripeLocaleFor(await getLocale()),
			success_url: `${cfg.appUrl}/dashboard/settings/billing?checkout=success`,
			cancel_url: `${cfg.appUrl}/dashboard/settings/billing?checkout=cancelled`,
		},
		// Names this HOLDER, as the create-a-team mint's key does: a key shared between holders would replay
		// A's session to B.
		{ idempotencyKey: `checkout-${lease.key}-${lease.holder}` },
	);
	// THE ARTIFACT GATE (§4.4 rule 3): the URL leaves the server only after a renewal made AFTER the create
	// still finds this holder. A renewal that throws proves nothing, and is treated the same.
	if (!(await artifactGateHolds(lease))) {
		await closeOutCheckoutSession(session.id, actor.orgId);
		throw new PurchaseRefusedError(PURCHASE_IN_PROGRESS);
	}
	if (!session.url) {
		await closeOutCheckoutSession(session.id, actor.orgId);
		throw new Error("Stripe did not return a checkout URL.");
	}
	// The order record before the URL leaves (#7324). A record that cannot be written closes the session
	// out: a payable artifact with no order behind it is the gap this record exists to close.
	try {
		await recordPaidOrder(order, {
			productId: plan,
			...firstInvoiceCharge(
				null,
				session.amount_total === null
					? null
					: { amountMinor: session.amount_total, currency: session.currency ?? "usd" },
				session.currency ?? "usd",
			),
			periodDays: 30,
			renewsAutomatically: true,
			stripeSubscriptionId: typeof session.subscription === "string" ? session.subscription : null,
		}, performance);
	} catch (err) {
		await closeOutCheckoutSession(session.id, actor.orgId);
		throw err;
	}
	return { url: session.url };
}

/**
 * THE ARTIFACT GATE (ADR 0002 §4.4 rule 3): whether `lease` is still this request's, by a renewal made
 * after the payable artifact was created. A renewal that throws (the database is unreachable) proves
 * nothing, and answers false.
 */
async function artifactGateHolds(lease: PurchaseLease): Promise<boolean> {
	try {
		return await renewPurchaseLease(lease);
	} catch (e) {
		log.error(`[billing] the artifact gate could not renew ${lease.key}`, { err: e, lease_key: lease.key });
		return false;
	}
}

/**
 * CHECKOUT'S CLOSE-OUT (ADR 0004 D3, §6): expires the session this request created and never handed out.
 * No renewal runs first: the lease may already be another request's, and the expire touches only this
 * request's own session. A failed expire is logged and not thrown on: the session's URL never left the
 * server, and it stops being payable at its `expires_at`, `CHECKOUT_SESSION_LIFETIME_SECONDS` after it
 * was created.
 */
async function closeOutCheckoutSession(sessionId: string, orgId: string): Promise<void> {
	let expired = false;
	try {
		await getPurchaseStripe().checkout.sessions.expire(sessionId);
		expired = true;
	} catch (e) {
		log.error(`[billing] close-out could not expire Checkout session ${sessionId}; it lapses at its expires_at`, { err: e, session_id: sessionId });
	}
	logBillingEvent("billing.purchase_lease.checkout_closeout", {
		session_id: sessionId,
		organization_id: orgId,
		expired: expired ? "true" : "false",
	});
}

/** What the org-plan and AI intents take from the browser, besides the plan. */
interface IntentOpts {
	billingEmail?: string;
	billingAddress?: OrderBillingAddressInput;
	immediateStart?: ImmediateStartConsent;
	/** The quote of the price the sheet showed; see `bindQuote` (lib/billing/sale-prices.ts). */
	priceQuote: QuoteBinding;
}

/** A subscription awaiting its first payment, for the embedded Payment Element. */
export interface SubscriptionIntent {
	clientSecret: string;
	subscriptionId: string;
	/**
	 * The currency the subscription was created in (Stripe locks it), decided by the server from the
	 * declared billing country (lib/billing/sale-currency.ts). The sheet prices its summary in it.
	 */
	currency: SupportedCurrency;
	/**
	 * The first invoice's net, VAT and total — the order summary beside the card (lib/billing/
	 * checkout-quote.ts). Null only when Stripe's invoice carried no totals.
	 */
	quote: CheckoutQuote | null;
}

/**
 * Creates an incomplete subscription for the active org and returns the client secret
 * of its first invoice's payment — the embedded (in-app) alternative to hosted
 * Checkout. The <PaymentForm> confirms it (card + 3-D Secure inline); the webhook then
 * activates the org. Owner-gated; org-scoped; refuses if a live subscription already
 * exists (use changeSubscriptionPlan instead).
 */
export async function createSubscriptionIntent(
	plan: PaidPlan,
	opts: {
		billingEmail?: string;
		/**
		 * The billing address the declaration step collected (#7324), written to the customer BEFORE
		 * the subscription so its first invoice carries it. Omitted, the customer's existing address
		 * is used, and a customer with none is refused.
		 */
		billingAddress?: OrderBillingAddressInput;
		/**
		 * A consumer's immediate-start request and acknowledgement (lib/billing/immediate-start.ts),
		 * required of a consumer: without it the intent is refused before the mint.
		 */
		immediateStart?: ImmediateStartConsent;
		/**
		 * The quote of the price the sheet showed (`LivePlanPrice.priceQuote`). The intent is refused with
		 * `priceChanged` when it is not the sale about to be charged (lib/billing/sale-prices.ts).
		 */
		priceQuote: QuoteBinding;
	},
): Promise<SubscriptionIntent | { error: string } | SaleRefusal> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	// Stripe-direct card checkout is off until the NRA e-shop registration exists (direct-card.ts).
	assertDirectCardCheckoutEnabled();
	if (actor.orgId === actor.userId) {
		return intentRefusal(sentence("createOrgBeforeSubscribing"));
	}
	// The row predicate (ADR 0004 D5, D7), before the lock and any Stripe call.
	const intentRow = await getOrgBilling(actor.orgId);
	const rowRefusal = orgRowBlocksNewPlan(intentRow);
	if (rowRefusal) return intentRefusal(rowRefusal);
	// After the row predicate (so a live plan still reads "change the plan instead"), before any
	// Stripe write (#5714): the org's unlinked paid setup must not get a second plan beside it.
	const openSetup = await openSetupRefusal(actor);
	if (openSetup) return intentRefusal(openSetup);
	try {
		// The gate judges the sale in the currency it will be charged in (lib/billing/sale-currency.ts).
		const gateCurrency = await orgSaleCurrency(intentRow, intentRow?.billingCountry);
		await gatePaidConversion(actor, catalogSale(() => planUnitAmountCents(plan, gateCurrency), gateCurrency));
		// One purchase per org at a time (#5489): two tabs that each read "nothing in flight" before either
		// minted would otherwise each mint a payable subscription. ADR 0004 D3: the advisory key, then the
		// `org-plan:<org>` lease inside it (`withOrgPlanPurchaseKeys`).
		const run = await withOrgPlanPurchaseKeys(actor.orgId, (lease) => startOrgSubscription(actor, plan, opts, lease));
		if (run.ran) return "error" in run.value ? intentRefusal(run.value.error) : run.value;
		return intentRefusal(run.lost ? PURCHASE_STOPPED : PURCHASE_IN_PROGRESS);
	} catch (err) {
		// The live subscription's currency could not be read, so nothing was minted: say so, in words.
		if (err instanceof CurrencyLockUnreadableError) return intentRefusal(err.message);
		if (err instanceof SaleRefusedError) return saleRefusal(err);
		throw err;
	}
}

/**
 * The org-plan intent's refusal, in the request's interface language (i18n/sentences): the sheet shows
 * `error` verbatim.
 */
async function intentRefusal(message: string): Promise<{ error: string }> {
	return { error: await localizeForRequest(message) };
}

/**
 * The body of `createSubscriptionIntent`, run under the org's two purchase keys: resolves the customer,
 * sweeps its `incomplete` subscriptions, runs the live check (`liveOrgPlanCheck`), and mints the new one,
 * following ADR 0002 §4.4 rules 1–4 on `lease` (ADR 0004 D3): every Stripe write renews the lease first
 * (`fence`) and a lost lease is thrown as `PurchaseLeaseLostError`; the mint demands the mint deadline;
 * the client secret leaves only after a renewal made after the mint (the artifact gate); and a failed
 * gate, or an answer with no invoice or no client secret, is closed out (`closeOutMintedSubscription`).
 */
async function startOrgSubscription(
	actor: { orgId: string; userId: string },
	plan: PaidPlan,
	opts: IntentOpts | undefined,
	lease: PurchaseLease,
): Promise<SubscriptionIntent | { error: string }> {
	// The sale, resolved ONCE for this purchase and bound to what the sheet showed, before any Stripe
	// write: a changed price is refused here, with nothing charged (lib/billing/sale-prices.ts).
	const sale = await resolvePlanSale(plan);
	bindQuote(opts?.priceQuote, sale);
	const fence = fenceFor(lease);
	// §4.4 rule 1: `ensureCustomer` may update the customer's email or create the customer.
	await fence();
	const customerId = await ensureCustomer(
		actor.orgId,
		actor.userId,
		opts?.billingEmail,
	);
	// Void every dangling incomplete sub for this customer before minting a fresh intent, so
	// re-opening the upgrade sheet can never pile up never-paid subs (and their draft
	// invoices). Stateless — works even though an incomplete sub is never persisted to the DB,
	// which is why the old organization_billing-only guard leaked.
	const swept = await cancelIncompleteSubscriptions(customerId, fence);
	if (swept.overCap) {
		await alertSweepOverCap(customerId);
		return { error: TOO_MANY_EARLIER_CHECKOUTS };
	}
	const sweptRefusal = refusalFor(sweepOutcomes(swept));
	if (sweptRefusal) return { error: sweptRefusal };
	// After the sweep, under the lock: a live plan the row does not show yet (its webhook unwritten)
	// refuses rather than get a second plan minted beside it (#5977, ADR 0004 D2 (c)).
	const livePlan = await liveOrgPlanCheck(customerId);
	if (livePlan) return { error: livePlan };
	// The payer's address (and a recordable VAT number) on the customer BEFORE the mint (#7324): the
	// first invoice is finalised at creation and snapshots the customer then. §4.4 rule 1: a Stripe write.
	await fence();
	const order = await preparePaidOrder({
		orgId: actor.orgId,
		userId: actor.userId,
		customerId,
		billingAddress: opts?.billingAddress,
		stripe: getStripe(),
	});
	// A consumer's immediate-start request and acknowledgement, before the mint (immediate-start.ts).
	const performance = requireOrderPerformance(order.capacity, opts?.immediateStart);
	const taxParam = subscriptionTaxParams();
	// Pro is per-seat: seed the quantity from the org's current billable members so an
	// org that already has a team is billed for them at subscribe time. Enterprise is flat.
	const quantity =
		plan === "pro" ? Math.max(1, await countBillableSeats(actor.orgId)) : 1;
	// Resolve the billing currency BEFORE creating the subscription (Stripe locks it), from the declared
	// billing country: EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere (lib/billing/sale-currency.ts). The buyer does
	// not choose. The Price must carry this currency's option (scripts/stripe-setup.ts).
	const currency = await orgSaleCurrency(await getOrgBilling(actor.orgId), order.billingCountry);
	// The purchase's resolved sale, bound above.
	const items = planCreateItems(sale, quantity);
	// THE MINT DEADLINE (§4.4 rule 2), as the create-a-team mint has it: the renewal right before the mint
	// must leave the lease more than `mintDeadlineMs()`. A mint that outlives the lease anyway is caught by
	// the artifact gate below (rule 3).
	await fenceFor(lease, mintDeadlineMs())();
	const sub = await getPurchaseStripe().subscriptions.create(
		{
			customer: customerId,
			items,
			currency,
			payment_behavior: "default_incomplete",
			// Card only at launch, saved for the renewals (lib/billing/card-checkout.ts).
			payment_settings: cardOnlySubscriptionPaymentSettings(),
			expand: ["latest_invoice.confirmation_secret"],
			metadata: { organization_id: actor.orgId },
			...taxParam,
		},
		// Names this HOLDER: a key shared between holders would replay A's subscription to B after B's sweep
		// had cancelled it.
		{ idempotencyKey: `mint-${lease.key}-${lease.holder}` },
	);
	const mintedOn: MintedCustomer = { flow: "org_plan", customerId, orgId: actor.orgId };

	// THE ARTIFACT GATE (§4.4 rule 3, I9 for `org_plan`). A request that stalled past its lease may have
	// been taken over, and the new holder may have minted already: then this subscription is closed out
	// (rule 4) and nothing is handed out.
	if (!(await artifactGateHolds(lease))) {
		await closeOutMintedSubscription(sub, mintedOn);
		return { error: PURCHASE_IN_PROGRESS };
	}

	// No invoice, or no client secret: nothing can be handed out to pay `sub`, so it is closed out before
	// the error is thrown (§4.4 rule 4).
	const invoice = sub.latest_invoice;
	if (!invoice || typeof invoice === "string") {
		await closeOutMintedSubscription(sub, mintedOn);
		throw new Error("Stripe did not return an invoice for the subscription.");
	}
	const clientSecret = invoice.confirmation_secret?.client_secret;
	if (!clientSecret) {
		await closeOutMintedSubscription(sub, mintedOn);
		throw new Error("Stripe did not return a payment client secret.");
	}
	// The order record before the client secret leaves (#7324); one that cannot be written closes the
	// subscription out (§4.4 rule 4) rather than hand out a payable intent with no order behind it.
	try {
		await recordPaidOrder(order, {
			productId: plan,
			...firstInvoiceCharge(invoice, null, currency),
			periodDays: 30,
			renewsAutomatically: true,
			stripeSubscriptionId: sub.id,
		}, performance);
	} catch (err) {
		await closeOutMintedSubscription(sub, mintedOn);
		throw err;
	}
	return {
		clientSecret,
		subscriptionId: sub.id,
		currency,
		quote: quoteFromInvoice(invoice, "month"),
	};
}

/**
 * Creates an incomplete STANDALONE AI subscription (ai_plus/ai_max) for the active org and
 * returns the client secret for its first payment — the embedded Payment Element flow. This
 * is a SEPARATE Stripe subscription from the org plan (its own price IDs), so an org can be
 * e.g. community plan + AI Plus. The webhook (sync.ts → aiTierForPriceId) routes its events
 * to the org's AI columns only. Owner-gated; org-scoped; refuses if a live AI subscription
 * already exists. Mirrors createSubscriptionIntent.
 */
export async function createAiSubscriptionIntent(
	tier: PaidAiTier,
	opts: AiSubscriptionIntentOpts,
): Promise<SubscriptionIntent | { error: string } | SaleRefusal> {
	try {
		return await openAiSubscriptionIntent(tier, opts);
	} catch (err) {
		// The live subscription's currency could not be read, so nothing was minted: say so, in words —
		// a thrown message never reaches the sheet in production.
		if (err instanceof CurrencyLockUnreadableError) return intentRefusal(err.message);
		if (err instanceof SaleRefusedError) return saleRefusal(err);
		throw err;
	}
}

/** `createAiSubscriptionIntent`'s options. */
interface AiSubscriptionIntentOpts {
	billingEmail?: string;
	/** As `createSubscriptionIntent`'s: written to the customer before the mint (#7324). */
	billingAddress?: OrderBillingAddressInput;
	/** As `createSubscriptionIntent`'s: required of a consumer, before the mint. */
	immediateStart?: ImmediateStartConsent;
	/** As `createSubscriptionIntent`'s: the quote of the AI price the sheet showed. */
	priceQuote: QuoteBinding;
}

/** The body of `createAiSubscriptionIntent`; a currency-lock refusal it throws becomes the typed result. */
async function openAiSubscriptionIntent(tier: PaidAiTier, opts?: AiSubscriptionIntentOpts): Promise<SubscriptionIntent> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	// Stripe-direct card checkout is off until the NRA e-shop registration exists (direct-card.ts).
	assertDirectCardCheckoutEnabled();
	if (actor.orgId === actor.userId) {
		throw new Error("Create an organization before subscribing to an AI plan.");
	}
	const existing = await getOrgBilling(actor.orgId);
	if (
		existing?.aiStripeSubscriptionId &&
		(existing.aiSubscriptionStatus === "active" ||
			existing.aiSubscriptionStatus === "trialing")
	) {
		throw new Error(
			"This organization already has an active AI subscription — change it instead.",
		);
	}
	// In the currency the sale will be charged in: a live plan subscription's (Stripe refuses a second
	// live subscription in another currency on one customer), else the declared billing country's
	// (lib/billing/sale-currency.ts).
	const gateCurrency = await orgSaleCurrency(existing, existing?.billingCountry);
	await gatePaidConversion(actor, catalogSale(() => aiPlanUnitAmountCents(tier, gateCurrency), gateCurrency));
	// The AI purchase's own lock (ADR 0002 §10.2 F2), not the org-plan one: the AI subscription writes the
	// org's AI slot only, and the org-plan sweep never touches it. Two AI purchases of one org run one after
	// another. This flow has no sweep and no live check of its own (ADR 0002 C22), so the lock orders the
	// two; it does not stop the second one minting.
	const locked = await withPurchaseLock(`ai:${actor.orgId}`, () => startAiSubscription(actor, tier, opts));
	if (!locked.acquired) throw new Error(PURCHASE_IN_PROGRESS);
	return locked.value;
}

/**
 * The body of `createAiSubscriptionIntent`, run under the org's `ai:` purchase lock: resolves the
 * customer and mints the incomplete AI subscription.
 */
async function startAiSubscription(
	actor: { orgId: string; userId: string },
	tier: PaidAiTier,
	opts: IntentOpts | undefined,
): Promise<SubscriptionIntent> {
	// The AI sale, resolved ONCE and bound to what the sheet showed, before any Stripe write.
	const sale = await resolveAiSale(tier);
	bindQuote(opts?.priceQuote, sale);
	const customerId = await ensureCustomer(
		actor.orgId,
		actor.userId,
		opts?.billingEmail,
	);
	// The payer's address on the customer before the mint (#7324), as the org-plan intent does.
	const order = await preparePaidOrder({
		orgId: actor.orgId,
		userId: actor.userId,
		customerId,
		billingAddress: opts?.billingAddress,
		stripe: getStripe(),
	});
	// A consumer's immediate-start request and acknowledgement, before the mint (immediate-start.ts).
	const performance = requireOrderPerformance(order.capacity, opts?.immediateStart);
	const taxParam = subscriptionTaxParams();
	// Resolve the billing currency before creating the sub (Stripe locks it): a live plan
	// subscription's, else the declared billing country's (lib/billing/sale-currency.ts). The AI Price
	// must carry this currency's option (scripts/stripe-setup.ts provisions USD + EUR).
	const currency = await orgSaleCurrency(await getOrgBilling(actor.orgId), order.billingCountry);
	// The AI Price of the purchase's resolved sale, bound above.
	const aiPrice = sale.price;
	const sub = await getStripe().subscriptions.create({
		customer: customerId,
		items: [{ price: aiPrice, quantity: 1 }],
		currency,
		payment_behavior: "default_incomplete",
		// Card only at launch, saved for the renewals (lib/billing/card-checkout.ts).
		payment_settings: cardOnlySubscriptionPaymentSettings(),
		expand: ["latest_invoice.confirmation_secret"],
		// product_type lets the webhook recognise an AI sub even before it inspects the
		// price; organization_id resolves the tenant (same as the org-plan sub).
		metadata: { organization_id: actor.orgId, product_type: "ai_subscription" },
		...taxParam,
	});

	const invoice = sub.latest_invoice;
	if (!invoice || typeof invoice === "string") {
		throw new Error("Stripe did not return an invoice for the AI subscription.");
	}
	const clientSecret = invoice.confirmation_secret?.client_secret;
	if (!clientSecret) {
		throw new Error("Stripe did not return a payment client secret.");
	}
	await recordOrderOrCancel(order, {
		productId: tier,
		...firstInvoiceCharge(invoice, null, currency),
		periodDays: 30,
		renewsAutomatically: true,
		stripeSubscriptionId: sub.id,
	}, performance, () => getStripe().subscriptions.cancel(sub.id));
	return {
		clientSecret,
		subscriptionId: sub.id,
		currency,
		quote: quoteFromInvoice(invoice, "month"),
	};
}

/**
 * Records the order for a mint that has no close-out of its own (the AI subscription, the credit
 * pack). A failed write UNDOES the mint with `undo` — best effort, logged when it fails too — and
 * throws, so nothing payable leaves without its order record (#7324).
 */
async function recordOrderOrCancel(
	order: PreparedOrder,
	charge: PaidOrderCharge,
	performance: OrderPerformance,
	undo: () => Promise<unknown>,
): Promise<void> {
	try {
		await recordPaidOrder(order, charge, performance);
	} catch (err) {
		try {
			await undo();
		} catch (undoErr) {
			log.error("[billing] the order record failed and the mint could not be undone", {
				err: undoErr,
				organization_id: order.organizationId,
			});
		}
		throw err;
	}
}

/**
 * Starts a 30-day Pro trial for the active org WITHOUT collecting a payment method —
 * zero-friction onboarding. The subscription begins in `trialing` immediately (no
 * invoice, no card); at trial end Stripe CANCELS it if no card was added by then
 * (`missing_payment_method: "cancel"` → the org reverts to Hobby (`community`) with its data kept;
 * lib/billing/trial/end.ts). "cancel" is also the only end
 * behavior Stripe allows on a card-less trial that includes a metered item (the
 * runner-minutes meter). Syncs the billing row synchronously so the `organizations`
 * entitlement is live for the whole trial. Owner-gated; hosted-only; refuses when the org's
 * row already stands for a plan (`orgRowBlocksNewPlan`: a live or `past_due` subscription, or a
 * live off-Stripe grant). No automatic_tax here — there's no
 * address/invoice yet; tax is computed when the customer later adds payment.
 *
 * THE SAME GATE AS A PURCHASE (decision M12, #6907): `gatePaidConversion` runs first, so a trial is
 * refused for exactly the reasons a purchase is — terms, declared capacity, billing country, market.
 * Then the trial's own ceilings (lib/billing/trial): one per organization, and the per-person and
 * per-network ceilings from lib/abuse/limits.ts. They are reserved before the Stripe call and given
 * back if no subscription was created.
 */
export async function startProTrial(opts: {
	/**
	 * The org to start the trial ON, when it is not the ambient one.
	 *
	 * NAMED, not ambient, for the same reason `linkSubscriptionToNewOrg` takes one (#4133). The
	 * create-org sheet runs from a page inside the CURRENT org, creates a new org, and then starts
	 * the trial on it — so under URL-wins the ambient org is the page the sheet is open on, i.e.
	 * the OLD one. Left ambient, the Stripe trial and the `organization_billing` row landed on the
	 * old org, the account's ONE trial was burned, and the new org stayed on `community`. Worse, if
	 * the old org already had a live subscription this threw, and the sheet's rollback then DELETED
	 * the org it had just created.
	 *
	 * Optional because the other caller is `onboarding-form`, which runs on a `(public)` route with
	 * no `[org]` segment — nothing for the URL to name, so the session is the only answer and the
	 * ambient path is correct there.
	 */
	orgId?: string;
	/**
	 * The quote of the Pro price the sheet showed for after the trial (`LivePlanPrice.priceQuote`). The trial
	 * is refused with `priceChanged` when it is not the sale the trial converts into; a missing or `null`
	 * quote is refused. The create-org sheet and the Start Pro modal send the quote of the price they show.
	 * A Paddle-routed organization's trial is a local grant and reads no quote.
	 */
	priceQuote: QuoteBinding;
}): Promise<TrialPriceChanged | null> {
	const actor = opts?.orgId
		? await authorizeInOrg("manage_billing", { type: "billing" }, opts.orgId)
		: await authorize("manage_billing", { type: "billing" });
	// Either rail may take a trial: Stripe's card-less subscription, or a LOCAL grant for an org whose
	// sales go through Paddle (no provider object; lib/billing/trial/local.ts). Which one is decided on
	// the org's row below; here, only that some billing is wired at all.
	if (!isStripeConfigured() && !isBillingConfigured()) requireHostedBilling();
	if (actor.orgId === actor.userId) {
		throw new PurchaseRefusedError(sentence("createOrgBeforeTrial"));
	}
	// The rail the trial starts on: a LOCAL grant for an org whose billing routes to Paddle, a Stripe
	// trial for every other org. It decides whose market the gate asks, so the trial is judged by the
	// same seller that will take the money when it converts — and by the same rule `trialSalesOpen`
	// offered it under, which follows `paidSalesOpen`.
	const row = await getOrgBilling(actor.orgId);
	const rail: BillingProviderId = providerForOrg(row) === "paddle" ? "paddle" : "stripe";
	// Decision M12 (#6907): the trial passes the purchase gate, and is refused for the same reasons.
	await gatePaidConversion(actor, null, rail);
	// One trial per ACCOUNT (not per org) — so spinning up extra orgs grants no extra
	// trials. The ledger lives on the user row; getProOffer reads the same flag. The per-person
	// ceiling below (lib/billing/trial) carries the same rule past the account: it is keyed on the
	// email address, so a deleted and re-created account does not get a second trial.
	const [u] = await getServiceDb()
		.select({ proTrialConsumedAt: user.proTrialConsumedAt, email: user.email })
		.from(user)
		.where(eq(user.id, actor.userId))
		.limit(1);
	if (u?.proTrialConsumedAt) {
		throw new PurchaseRefusedError(sentence("trialAlreadyUsed"));
	}
	// A live grant org's own row would make `accountHasLiveSubscription` below answer "already used its
	// free Pro trial" to its owner, which is false for a grant that never trialled: the contract copy
	// (ADR 0004 D5, C29) refuses first. Every other row reaches the account check as before.
	if (isLiveGrant(row)) throw new PurchaseRefusedError(CONTRACT_PLAN_REFUSAL);
	// Robust to a never-stamped flag: refuse if the account already owns a live org.
	if (await accountHasLiveSubscription(actor.userId)) {
		throw new PurchaseRefusedError(sentence("trialAlreadyUsed"));
	}
	// The row predicate (ADR 0004 D5, D7), before any Stripe call: the one the two purchase flows run.
	const rowRefusal = orgRowBlocksNewPlan(row);
	if (rowRefusal) throw new PurchaseRefusedError(rowRefusal);
	// Before any Stripe write (#5714): no trial beside the org's unlinked paid setup.
	const openSetup = await openSetupRefusal(actor);
	if (openSetup) throw new PurchaseRefusedError(openSetup);

	// The ceilings (one per organization, per person, per network), spent all together or not at all.
	const reservation = await reserveTrial({ orgId: actor.orgId, email: u?.email });
	// A merchant-of-record org (Paddle): the trial is a local grant with no provider object, so there is
	// no mint to lease. Every check above has run exactly as for a Stripe trial.
	if (rail === "paddle") {
		await startLocalTrial({ orgId: actor.orgId, userId: actor.userId, reservation });
		return null;
	}
	requireHostedBilling();
	// The sale the trial converts into, resolved ONCE and bound to what the sheet showed, before any
	// Stripe write. A changed price gives the reservation back: nothing was created.
	let sale: PlanSale;
	try {
		sale = await resolvePlanSale("pro");
		bindQuote(opts?.priceQuote, sale);
	} catch (err) {
		await releaseTrial(reservation);
		if (err instanceof SaleRefusedError) return saleRefusal(err);
		throw err;
	}
	// Given back only while Stripe has created nothing: once the trial exists it stays counted.
	const minted = { done: false };
	// The org-plan lease alone (ADR 0004 D3): the trial never took the advisory key, so it has none to keep.
	// It waits for an intent or a Checkout of the same org, and they wait for it.
	let run: LeaseRun<void>;
	try {
		run = await runUnderPurchaseLease(`org-plan:${actor.orgId}`, (lease) =>
			startOrgTrial(actor, sale, lease, () => {
				minted.done = true;
			}),
		);
	} catch (err) {
		if (!minted.done) await releaseTrial(reservation);
		throw err;
	}
	if (!run.ran) {
		if (!minted.done) await releaseTrial(reservation);
		throw new PurchaseRefusedError(run.lost ? PURCHASE_STOPPED : PURCHASE_IN_PROGRESS);
	}
	return null;
}

/** `startProTrial`'s refusal when the price the sheet showed is no longer the one the trial converts into. */
/** A trial refused before anything started: the price changed, or the sale cannot be made now. */
export type TrialPriceChanged = SaleRefusal;

/**
 * The trial customer's tax location (stripe-tax.ts `hasStripeTaxLocation`): its address as Stripe has
 * it, or — when it has no country yet — the DECLARED billing country (and US state), written onto the
 * customer first. The card-less trial collects no address, and without a location Stripe refuses
 * automatic tax on the subscription. Only the country is written, and only when the customer has none:
 * an address the customer gave is never overwritten. Null when Stripe no longer has the customer.
 */
async function trialTaxLocation(
	customerId: string,
	declared: { billingCountry: string | null; billingState: string | null } | null,
	fence: () => Promise<void>,
): Promise<{ country: string | null; postal_code: string | null } | null> {
	const customer = await getStripe().customers.retrieve(customerId);
	if (customer.deleted) return null;
	const current = customer.address;
	if (current?.country) return { country: current.country, postal_code: current.postal_code };
	const country = declared?.billingCountry?.trim().toUpperCase() ?? "";
	if (country.length !== 2) return null;
	await fence();
	await getPurchaseStripe().customers.update(customerId, {
		address: { country, ...(country === "US" && declared?.billingState ? { state: declared.billingState } : {}) },
	});
	return { country, postal_code: null };
}

/**
 * The body of `startProTrial`, run under the org's `org-plan:<org>` lease: resolves the customer, mints
 * the card-less trial, syncs it, and burns the account's one trial. Each Stripe write renews the lease
 * first (ADR 0002 §4.4 rule 1), and the mint demands the mint deadline (rule 2) on the purchase client,
 * as the intent and Checkout do; a lost lease is thrown as `PurchaseLeaseLostError`. The trial has no
 * artifact gate (ADR 0004 Q5): it takes no payment.
 */
async function startOrgTrial(
	actor: { orgId: string; userId: string },
	sale: PlanSale,
	lease: PurchaseLease,
	onMinted: () => void,
): Promise<void> {
	const fence = fenceFor(lease);
	await fence();
	const customerId = await ensureCustomer(actor.orgId, actor.userId);
	// The declared payer (the gate already required it) decides the currency pin and the tax location.
	const declared = await getOrgBilling(actor.orgId);
	// Decide the currency now so the trial's eventual paid invoice bills correctly (Stripe locks it
	// at creation): from the declared billing country, EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere
	// (lib/billing/sale-currency.ts).
	const currency = await orgSaleCurrency(declared, declared?.billingCountry);
	// Automatic tax on the trial, so the invoice it converts into is taxed (stripe-tax.ts
	// `trialTaxParams`). Stripe needs a tax location for it; §4.4 rule 1 fences that customer write.
	const taxParam = isStripeTaxEnabled() ? trialTaxParams(await trialTaxLocation(customerId, declared, fence)) : {};
	// The trial's resolved sale (`startProTrial`), bound to what the sheet showed.
	const items = planCreateItems(sale, 1);
	// THE MINT DEADLINE (§4.4 rule 2): the trial has no gate, so this renewal is what keeps its mint from
	// starting on a lease too short to outlast the purchase client's worst case.
	await fenceFor(lease, mintDeadlineMs())();
	const sub = await getPurchaseStripe().subscriptions.create(
		{
			customer: customerId,
			items,
			currency,
			trial_period_days: 30,
			trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
			metadata: { organization_id: actor.orgId },
			...taxParam,
		},
		// Names this HOLDER, as the other two mints' keys do.
		{ idempotencyKey: `trial-${lease.key}-${lease.holder}` },
	);
	onMinted();

	// Activate the entitlement deterministically (don't wait for the webhook).
	await syncSubscriptionToBilling(sub);

	// Burn the account's one trial only after Stripe accepted it.
	await getServiceDb()
		.update(user)
		.set({ proTrialConsumedAt: new Date(), updatedAt: new Date() })
		.where(eq(user.id, actor.userId));
}

/**
 * Whether the account already owns an org on a live (active/trialing) subscription. The
 * Pro trial is one-per-account, so this is the authoritative "already used a trial/seat"
 * signal — robust to a `pro_trial_consumed_at` that was never stamped (legacy data).
 */
async function accountHasLiveSubscription(userId: string): Promise<boolean> {
	const rows = await getServiceDb()
		.select({ status: organizationBilling.status })
		.from(member)
		.innerJoin(
			organizationBilling,
			eq(organizationBilling.organizationId, member.organizationId),
		)
		.where(and(eq(member.userId, userId), eq(member.role, "owner")));
	return rows.some((r) => r.status === "active" || r.status === "trialing");
}

/** What the account is eligible for on Pro: a one-time trial, or nothing (already
 *  used / billing not wired). A single seam for future targeted offers (discount, …). */
export interface ProOffer {
	kind: "trial" | "none";
	/** Length of the trial in days, when `kind === "trial"`. */
	trialDays?: number;
}

/**
 * The Pro offer for the current account — the basis for showing a "Start trial" CTA
 * vs requiring payment. `trial` only while the account hasn't consumed its single
 * account-wide trial and hosted billing is configured; otherwise `none`. Read by both
 * /onboarding and the create-org sheet so the trial is offered wherever the user first
 * reaches for Pro, but only ever once.
 */
export async function getProOffer(): Promise<ProOffer> {
	// Offered on either rail: a Stripe trial, or a Paddle org's local grant (`startProTrial`).
	if (!isStripeConfigured() && !isBillingConfigured()) return { kind: "none" };
	// Decision M12 (#6907): no trial is offered where no purchase could be made — `trialSalesOpen` is
	// `paidSalesOpen`, so the CTA shows exactly where the upgrade sheet would open checkout.
	if (!trialSalesOpen()) return { kind: "none" };
	const actor = await currentActor();
	const [u] = await getServiceDb()
		.select({ proTrialConsumedAt: user.proTrialConsumedAt, email: user.email })
		.from(user)
		.where(eq(user.id, actor.userId))
		.limit(1);
	if (u?.proTrialConsumedAt) return { kind: "none" };
	// The per-person ceiling (lib/abuse/limits.ts `trial_per_person`): "the trial offer is not shown".
	if (!(await personTrialAvailable(u?.email))) return { kind: "none" };
	// Belt-and-suspenders over the flag: if the account already owns a live (active/
	// trialing) org, the one-per-account trial is effectively spent — don't re-offer it
	// (guards against a flag that was never stamped on a legacy trial).
	if (await accountHasLiveSubscription(actor.userId)) return { kind: "none" };
	return { kind: "trial", trialDays: 30 };
}

/**
 * Whether the active org may invite teammates (the pay-to-collaborate gate): true on a
 * paid subscription or a card-backed trial, false for a card-less trial / personal
 * scope. The UI signal behind the "Add payment to invite your team" upsell; the actual
 * invite is also enforced server-side in the org plugin (canOrgInvite). Any member.
 */
export async function getCollaborationAccess(): Promise<{ canInvite: boolean }> {
	const actor = await currentActor();
	if (actor.orgId === actor.userId) return { canInvite: false };
	return { canInvite: await canOrgInvite(actor.orgId) };
}

/**
 * Whether an org slug is still free. Used by the create-org sheet to validate the slug
 * BEFORE taking payment (the org itself isn't created until the charge succeeds), so a
 * collision surfaces inline instead of after the customer has paid. Authenticated only.
 */
export async function isOrgSlugAvailable(slug: string): Promise<boolean> {
	await currentActor();
	const normalized = slug.trim().toLowerCase();
	if (!normalized) return false;
	// Reserved slugs shadow console routes or are owned by the marketing zone /
	// sibling apps (see RESERVED_SLUGS) — never available even if unused in the DB.
	if (RESERVED_SLUGS.has(normalized)) return false;
	const [row] = await getServiceDb()
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.slug, normalized))
		.limit(1);
	return !row;
}

/** A new-org subscription intent: the awaiting-payment sub plus the bare customer it
 *  hangs off, both carried back to the client so the org can be linked post-payment. */
export interface NewOrgSubscriptionIntent extends SubscriptionIntent {
	customerId: string;
}

/**
 * The currency a not-yet-existing organization is sold in: its declared billing country's, else (before
 * one is declared) the request's. No organization means no subscription whose currency could bind it.
 */
async function newOrgSaleCurrency(billingCountry: string | null | undefined): Promise<SupportedCurrency> {
	return saleCurrency({ billingCountry, requestCurrency: await currencyFromRequest() });
}

/** What `createNewOrgSubscriptionIntent` takes from the browser. */
interface NewOrgSubscriptionOpts {
	orgName: string;
	/** The slug the customer chose, recorded with the subscription so any tab can finish setup. */
	slug?: string;
	priorSubscriptionId?: string;
	customerId?: string;
	/**
	 * The payer facts, PASSED IN rather than read from the database — this is the one conversion
	 * path where no organization exists yet, so there is no organization_billing row to declare
	 * them on. Omitting them refuses the sale exactly as an undeclared org would: the gate's
	 * inputs are optional here, its verdict is not.
	 */
	payer?: {
		capacity: PayerCapacity | null;
		billingCountry: string | null;
		/**
		 * The Early Access facts (#7324), optional so the create-a-team sheet keeps compiling until it
		 * passes them (#6930). Omitted, the gate reads them as UNDECLARED: an EU organization outside
		 * Bulgaria and a US payer are refused, never guessed.
		 */
		vatIdStatus?: "given" | "not_given" | null;
		billingState?: string | null;
	};
	/**
	 * The billing address the sheet collected with the payer facts. Written to the Stripe customer
	 * BEFORE the mint (`requireCustomerBillingAddress`), because the first invoice is finalised at
	 * creation and the фактура needs the recipient's address (ЗДДС чл. 114, ал. 1, т. 7). Omitted, the
	 * customer's existing complete address is used; with neither, the purchase is refused before the mint.
	 */
	billingAddress?: OrderBillingAddressInput;
	/**
	 * A consumer's immediate-start request and acknowledgement (lib/billing/immediate-start.ts). Required
	 * of a declared consumer: without it nothing is minted. There is no order row to put it on yet (the
	 * org does not exist, #7324), so it is stamped on the subscription's metadata as the evidence. Nothing
	 * reads it back yet: the order this purchase lacks belongs at the link, which is #7324's to add.
	 */
	immediateStart?: ImmediateStartConsent;
	/** The quote of the price the sheet showed; see `bindQuote` (lib/billing/sale-prices.ts). */
	priceQuote: QuoteBinding;
}

/**
 * What `createNewOrgSubscriptionIntent` hands back: a new intent to pay, with an optional `notice` (ADR
 * 0002 §5.5: an earlier refund, or one on its way back — the clauses that do not block a purchase). The
 * sheet shows `notice` above the payment form.
 * Or — when an earlier attempt turns out to be PAID already — that setup to finish, with nothing new to
 * pay; or a refusal to start anything, with the reason to show.
 */
export type NewOrgSubscriptionStart =
	| ({ kind: "intent"; notice?: string } & NewOrgSubscriptionIntent)
	| { kind: "resume"; setup: NewOrgSetupState }
	| { kind: "refused"; message: string; priceChanged?: true; saleUnavailable?: true };

/**
 * Creates an incomplete subscription for an org that doesn't exist yet — the deferred
 * create-org flow: take payment first, then create + link the org (linkSubscriptionToNewOrg).
 * The customer/sub carry `created_by` (not `organization_id`) so they can't be claimed by
 * another user, and the webhook ignores them until the link step stamps the org id.
 *
 * Idempotent across retries: pass the prior `customerId` to reuse it and `priorSubscriptionId`
 * to replace the previous attempt (e.g. after "← Back" or a currency switch), so a Stripe
 * customer is never duplicated and incomplete subscriptions don't pile up. When the browser lost the
 * `customerId` (#5463), the customer of the caller's newest unfinished, unlinked setup record is
 * reused instead, and the sweep covers the customers of all of them.
 *
 * ON PAYMENT HOLDS (ADR 0002 S8). It mints only through I1, in this order, under the user's lease:
 *   (a) every open payment hold of the user — found by the session user, never from the browser (C7) —
 *       is advanced once (`advanceHold`), and any that still blocks refuses;
 *   (b) the prior and the sweep: a subscription of the user's own create-a-team flow (§4.2) is closed
 *       ONLY under a hold written first (I4, `closeUnderHold`), and only when `readFirstPayment` proves
 *       it never paid; the machine then voids its invoice and cancels only after a proven void (§3.4).
 *       One not proven unpaid is KEPT, untouched, and refuses. A `canceled` prior is closed under a hold
 *       only while its invoice can still be paid; a paid one is a finished purchase and is left alone
 *       (only a hold may refund, I3);
 *   (c) the live check (`liveCreateATeamSubscription`), read last: a live create-a-team subscription of
 *       the user's on any customer their records or holds name is resumed, never minted beside.
 * Every refusal is one message for everything seen (`composeNewOrgHoldCopy`). A paid prior is resumed
 * first (`kind: "resume"`), or refused when it is linked to a team the user is not an owner of.
 *
 * The whole of it runs under the user's purchase lease (`withUserPurchaseLease`, ADR 0002 §4.4), so a
 * second request from another tab or another instance waits for this one and then sees what it
 * minted. Every Stripe write renews the lease first (§4.4 rule 1), and one that finds it lost stops and
 * refuses — except the writes of the close-out (rule 4), which run after a lost lease by design and
 * touch only the subscription this request minted and never handed out.
 */
export async function createNewOrgSubscriptionIntent(
	plan: PaidPlan,
	opts: NewOrgSubscriptionOpts,
): Promise<NewOrgSubscriptionStart> {
	const actor = await currentActor();
	requireHostedBilling();
	// Stripe-direct card checkout is off until the NRA e-shop registration exists (direct-card.ts).
	assertDirectCardCheckoutEnabled();
	// The currency the sale will be charged in, from the declared billing country (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD
	// elsewhere — lib/billing/sale-currency.ts); the mint (`startNewOrgSubscription`) decides the same way.
	const newOrgCurrency = await newOrgSaleCurrency(opts.payer?.billingCountry);
	// The org does not exist yet, so the context is assembled from what the caller declared. Note
	// `organizationId: actor.userId` — the personal scope — because there is genuinely no org to
	// name, and inventing an id would put a false one in a record that is meant to be evidence.
	const newOrgContext: PaidConversionContext = {
		userId: actor.userId,
		organizationId: actor.userId,
		capacity: opts.payer?.capacity ?? null,
		billingCountry: opts.payer?.billingCountry ?? null,
		vatIdGiven: vatIdGivenOf(opts.payer?.vatIdStatus ?? null),
		billingState: opts.payer?.billingState ?? null,
		sale: catalogSale(() => planUnitAmountCents(plan, newOrgCurrency), newOrgCurrency),
		provider: "stripe",
	};
	await assertPaidConversionAllowed(newOrgContext);
	// A consumer's immediate-start request and acknowledgement, before any Stripe write (immediate-start.ts).
	const consent = orderPerformanceFor(opts.payer?.capacity, opts.immediateStart);
	if (!consent.ok) return { kind: "refused", message: await localizeForRequest(consent.message) };
	// NO ORDER RECORD HERE, and that is a known gap rather than an oversight (#7324): `commerce_order`
	// names an organization, and this purchase mints before the organization exists. Its order belongs
	// at the link (`linkSubscriptionToNewOrg`), once the declaration — attestation and VAT facts included
	// — has reached the new org; that flow is #6930's and #7004's to finish.

	// One create-a-team purchase per user at a time (#5489): two tabs that each read "nothing in flight"
	// before either minted would otherwise each mint a payable subscription.
	// The sale, resolved ONCE for this purchase and bound to what the sheet showed, before any Stripe write.
	let sale: PlanSale;
	try {
		sale = await resolvePlanSale(plan);
		bindQuote(opts.priceQuote, sale);
	} catch (err) {
		if (err instanceof SaleRefusedError) {
			const refusal = await saleRefusal(err);
			return "priceChanged" in refusal
				? { kind: "refused", message: refusal.error, priceChanged: true }
				: { kind: "refused", message: refusal.error, saleUnavailable: true };
		}
		throw err;
	}
	const leased = await withUserPurchaseLease(actor.userId, (lease) =>
		startNewOrgSubscription(actor, sale, opts, lease, consent.performance),
	);
	if (leased.ran) return localizeNewOrgStart(leased.value);
	return { kind: "refused", message: await localizeForRequest(leased.lost ? PURCHASE_STOPPED : PURCHASE_IN_PROGRESS) };
}

/**
 * A create-a-team answer with its sentences (a refusal, a notice, a resumed setup's clauses) in the
 * request's interface language (i18n/sentences). The code composes them in English; this is the one
 * place they leave the server.
 */
async function localizeNewOrgStart(start: NewOrgSubscriptionStart): Promise<NewOrgSubscriptionStart> {
	switch (start.kind) {
		case "refused":
			return { kind: "refused", message: await localizeForRequest(start.message) };
		case "resume":
			return { kind: "resume", setup: await localizeSetupState(start.setup) };
		case "intent":
			return start.notice === undefined ? start : { ...start, notice: await localizeForRequest(start.notice) };
	}
}

/** A setup state with its customer-facing clauses in the request's interface language. */
async function localizeSetupState(state: NewOrgSetupState): Promise<NewOrgSetupState> {
	return {
		...state,
		hold: state.hold ? { ...state.hold, notice: await localizeForRequest(state.hold.notice) } : state.hold,
		ended: state.ended ? { clause: await localizeForRequest(state.ended.clause) } : state.ended,
		besideLivePlan: state.besideLivePlan
			? { clause: await localizeForRequest(state.besideLivePlan.clause) }
			: state.besideLivePlan,
	};
}

/**
 * Runs `fn` under the user's purchase lease, `user:<userId>` (ADR 0002 §4.4), taken by the
 * create-a-team purchase and its link. `{ ran: false }` when another request holds it past the wait, or
 * `{ ran: false, lost: true }` when `fn` lost it (a fence threw `PurchaseLeaseLostError`: the lease was
 * taken over, or lapsed). Anything else `fn` throws is thrown.
 *
 * The lease is the only exclusion. S2's build also took the older advisory key, `new-org:<userId>`
 * (`withPurchaseLock`), for one release so that its pods and the pods before it excluded each other
 * during a rolling deploy (ADR 0002 §8 step 1). This build takes the lease alone, and so excludes S2's
 * pods (which take the lease too) but NOT the pods before S2 (which take only the advisory key): it
 * must deploy only after S2's rollout has completed.
 */
async function withUserPurchaseLease<T>(
	userId: string,
	fn: (lease: PurchaseLease) => Promise<T>,
): Promise<LeaseRun<T>> {
	return runUnderPurchaseLease(`user:${userId}`, fn);
}

/** What a purchase run under a lease came to: its value, or why it did not run to the end. */
type LeaseRun<T> = { ran: true; value: T } | { ran: false; lost?: true };

/**
 * Runs `fn` under the purchase lease `key` (ADR 0002 §4.4). `{ ran: false }` when another request holds it
 * past the wait, or `{ ran: false, lost: true }` when `fn` lost it (a fence threw `PurchaseLeaseLostError`).
 * Anything else `fn` throws is thrown. The lease is given back before this returns or throws.
 */
async function runUnderPurchaseLease<T>(key: string, fn: (lease: PurchaseLease) => Promise<T>): Promise<LeaseRun<T>> {
	try {
		const leased = await withPurchaseLease(key, fn);
		if (!leased.acquired) return { ran: false };
		return { ran: true, value: leased.value };
	} catch (e) {
		if (e instanceof PurchaseLeaseLostError) return { ran: false, lost: true };
		throw e;
	}
}

/**
 * Runs `fn` under BOTH org-plan purchase keys, for the rolling deploy of ADR 0004 O4 (D3, C25): the old
 * advisory key `org-plan:<org>` (`withPurchaseLock`) outside, and the `org-plan:<org>` lease
 * (`purchase_leases`) inside it, given back in reverse — the lease, then the lock. Every pod of this build
 * takes them in that order, so two of them queue on the advisory key and never hold one each while waiting
 * for the other; a pod before this build takes the advisory key alone, and is excluded either way. The
 * trial takes the lease alone (`runUnderPurchaseLease`). The lock and the lease use different pools
 * (lib/billing/purchase-lock.ts): the lock holds one connection of its own pool for the whole run, and the
 * lease's own statements are short ones on `getServiceDb()`, so nothing inside waits on the pool the lock
 * holds. `{ ran: false }` when either key stays busy past its wait.
 */
async function withOrgPlanPurchaseKeys<T>(
	orgId: string,
	fn: (lease: PurchaseLease) => Promise<T>,
): Promise<LeaseRun<T>> {
	const key = `org-plan:${orgId}`;
	const locked = await withPurchaseLock(key, () => runUnderPurchaseLease(key, fn));
	return locked.acquired ? locked.value : { ran: false };
}

/** What the renewal before the mint must leave on the lease beyond the mint's worst case (§4.4 rule 2). */
const MINT_DEADLINE_MARGIN_MS = 10_000;

/**
 * What the renewal before the mint must leave on the lease (§4.4 rule 2): one silent window of the
 * purchase client's timeout per attempt (lib/billing/stripe.ts) plus `MINT_DEADLINE_MARGIN_MS`.
 *
 * This is NOT the longest `subscriptions.create` can take. On Node the timeout is socket inactivity that
 * resets at each stage, so a response that trickles in runs past it, and a closed connection is retried
 * beyond the retry count. And a renewal always sets the full lease lifetime (120s), so the check is met
 * by construction; it bites only if the lifetime is ever lowered below this. A slow mint is made safe by
 * the artifact gate (rule 3), not by this number.
 */
function mintDeadlineMs(): number {
	return (1 + STRIPE_MAX_NETWORK_RETRIES) * STRIPE_REQUEST_TIMEOUT_MS + MINT_DEADLINE_MARGIN_MS;
}

/** The `cancellation_details.comment` that marks a close-out's cancel (ADR 0002 §4.4 rule 4, S12). */
const CLOSEOUT_STAMP = "alethia:closeout";

/**
 * Which purchase minted a subscription, and the customer it hangs off — which decides whether any later
 * sweep can find that subscription:
 *   - `new_org` (create-a-team), by where the customer came from: `reused` — passed by the browser or
 *     named by an unfinished setup record, so the user's next purchase sweeps it while a record still names
 *     it or the browser passes it again; `created` — minted by this request, and named nowhere else until
 *     this request records the setup;
 *   - `org_plan`: the org's own customer (`ensureCustomer`), which the org's next embedded plan purchase
 *     (`createSubscriptionIntent`, `cancelIncompleteSubscriptions`) sweeps; Checkout and the trial do not.
 */
type MintedCustomer =
	| { flow: "new_org"; customerId: string; origin: "reused" | "created" }
	| { flow: "org_plan"; customerId: string; orgId: string };

/**
 * THE CLOSE-OUT (ADR 0002 §4.4 rule 4). The subscription `sub` this request minted must be closed with
 * its client secret never leaving the server: the artifact gate failed after `subscriptions.create`
 * (this request lost its lease, so another may already have minted), or Stripe's answer carried no
 * invoice or no client secret, or (create-a-team) the setup record could not be written. Exactly the
 * writes that close `sub` follow, and nothing else — no renewal, no hold row: no payment can land on a
 * subscription whose secret was never handed out.
 *
 * VOID FIRST, AND CANCEL ONLY AFTER A PROVEN VOID. Stripe voids only an unpaid invoice, so a void that
 * succeeded — or a re-read that shows `void` — proves the first invoice was not paid, and only then is
 * the subscription cancelled, stamped `alethia:closeout`. When the void cannot be proven, nothing is
 * cancelled: a subscription whose first invoice may be paid is never cancelled here. A cancel that fails
 * is logged and left the same way.
 *
 * A close-out that did not cancel (`cancelled=false` on the log event) leaves `sub` `incomplete` with no
 * secret anywhere, and raises an operator alert. What finds it afterwards depends on `mintedOn`: for a
 * create-a-team `reused` customer the user's next purchase sweeps it (after `readFirstPayment` proves it
 * unpaid) while an unfinished record names that customer or the browser passes it again; on a customer
 * this request `created`, NO sweep can find it — nothing names that customer — so the alert is its only
 * trace, and Stripe expires it after about 23h. An `org_plan` one hangs off the org's own customer, which
 * the org's next embedded plan purchase (`createSubscriptionIntent`) sweeps, after `readFirstPayment`
 * proves it unpaid; Checkout and the trial do not sweep (ADR 0004 C21, O6).
 */
async function closeOutMintedSubscription(sub: Stripe.Subscription, mintedOn: MintedCustomer): Promise<void> {
	const stripe = getPurchaseStripe();
	const invoiceId =
		typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice?.id ?? null);
	let voided = false;
	if (invoiceId) {
		try {
			voided = (await stripe.invoices.voidInvoice(invoiceId)).status === "void";
		} catch {
			voided = false;
		}
		if (!voided) {
			try {
				voided = (await stripe.invoices.retrieve(invoiceId)).status === "void";
			} catch {
				voided = false;
			}
		}
	}
	let cancelled = false;
	if (voided) {
		try {
			await stripe.subscriptions.cancel(sub.id, { cancellation_details: { comment: CLOSEOUT_STAMP } });
			forgetSubscription(sub.id); // the plan card's cached read of it is now stale (lib/billing/subscription-cache.ts)
			cancelled = true;
		} catch (e) {
			log.error(`[billing] close-out could not cancel ${sub.id}; it stays incomplete`, { err: e, subscription_id: sub.id });
		}
	}
	logBillingEvent("billing.purchase_lease.closeout", {
		subscription_id: sub.id,
		invoice_id: invoiceId,
		voided: voided ? "true" : "false",
		cancelled: cancelled ? "true" : "false",
	});
	if (cancelled) return;
	const { customerId } = mintedOn;
	const failure = voided
		? "could not cancel it after voiding its first invoice"
		: `could not prove its first invoice ${invoiceId ?? "(none)"} void, so it was not cancelled`;
	if (mintedOn.flow === "org_plan") {
		await alertOperator({
			title: "An org-plan close-out could not cancel the subscription it minted",
			subject: { type: "stripe_subscription", id: sub.id },
			summary: `Subscription ${sub.id} (customer ${customerId}) was minted by an org-plan purchase of org ${mintedOn.orgId} that then had to close it out without handing out its client secret, but the close-out ${failure}. It stays incomplete. It hangs off the org's own customer, so the org's next embedded plan purchase (createSubscriptionIntent; hosted Checkout and the Pro trial do not sweep) sweeps it once its first payment is proven unpaid; otherwise Stripe expires it after about 23h unless it is closed by hand.`,
		});
		return;
	}
	await alertOperator({
		title: "A create-a-team close-out could not cancel the subscription it minted",
		subject: { type: "stripe_subscription", id: sub.id },
		summary: `Subscription ${sub.id} (customer ${customerId}) was minted by a create-a-team purchase that then had to close it out without handing out its client secret, but the close-out ${failure}. It stays incomplete. ${mintedOn.origin === "created" ? "Its customer was created by that request and is named nowhere else, so no purchase sweep will find it; Stripe expires it after about 23h unless it is closed by hand." : "Its customer was reused: the user's next purchase sweeps it only while an unfinished setup record names that customer or the browser passes it again; otherwise nothing does, and Stripe expires it after about 23h unless it is closed by hand."}`,
	});
}

/**
 * What the create-a-team purchase has seen of its user's earlier checkouts in this request (ADR 0002
 * §5.5): every hold it read or opened, as its last write left it, by id; and what the payment showed on
 * every subscription its sweep KEPT. The composer turns the whole set into one message.
 */
interface CheckoutsSeen {
	holds: Map<string, PaymentHoldRow>;
	kept: KeptPayment[];
}

/** The subscriptions an OPEN hold in `seen` names: the purchase never opens a second hold on one (T0h). */
function heldSubscriptions(seen: CheckoutsSeen): Set<string> {
	const open = [...seen.holds.values()].filter((h) => h.state !== "released");
	return new Set(open.map((h) => h.subscription_id));
}

/** What the purchase may return for everything it saw, and the holds whose clause that message carries. */
interface SeenCopy {
	refusal: string | null;
	notice: string | null;
	/** The ids of the holds whose clause is in `refusal` or `notice`: what a returned message stamps. */
	carriers: string[];
}

/**
 * One message for everything `seen` (§5.5): the refusal when anything blocks, else the mint's notice.
 * The 14-day refund window is measured on the DATABASE's clock (`holdClockNow`), the one that stamped
 * `released_at`, so the app server's clock can neither show nor hide a refund. It is read AFTER the
 * holds were selected, so it can only hide a refund the select admitted, never show one it left out.
 * It is read only when a hold released as refunded is in the set: the composer reads `now` only in
 * `refundedRecently`, whose first two tests are exactly `refundReleased`, so for any other set `now` is
 * never read and `new Date(0)` stands in for it. A hold carries a clause when the composer, given that
 * hold alone, writes one.
 */
async function copyOf(seen: CheckoutsSeen): Promise<SeenCopy> {
	const holds = [...seen.holds.values()];
	const refundReleased = holds.some(
		(h) => h.state === "released" && (h.release_reason === "refunded" || h.release_reason === "already_refunded"),
	);
	const now = refundReleased ? await holdClockNow() : new Date(0);
	const copy = composeNewOrgHoldCopy({ holds, kept: seen.kept, now });
	const carriers = holds
		.filter((h) => {
			const alone = composeNewOrgHoldCopy({ holds: [h], kept: [], now });
			return alone.refusal !== null || alone.notice !== null;
		})
		.map((h) => h.id);
	return { ...copy, carriers };
}

/**
 * Stamps `notice_last_sent_at` on the holds whose clause a response is returning (ADR 0002 §4.1, §5.5):
 * a hint write, with no lease. It means "returned", never "delivered". A stamp that fails is logged and
 * the response goes out anyway: the column is a record of what was said, and never decides an answer.
 */
async function stampCarriedClauses(holdIds: readonly string[]): Promise<void> {
	if (holdIds.length === 0) return;
	try {
		await stampHoldNotice(holdIds);
	} catch (e) {
		log.error(`[billing] could not stamp notice_last_sent_at on ${holdIds.join(", ")}`, { err: e, hold_ids: holdIds });
	}
}

/** The id of a subscription's latest invoice, expanded or not; null when it has none. */
function latestInvoiceId(sub: Pick<Stripe.Subscription, "latest_invoice">): string | null {
	return typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice?.id ?? null);
}

/**
 * E1 for one hold under this request's lease (§3.2 E1 (a)): `advanceHold`, the only code that moves a
 * hold, with the sweeper's own dependencies. Returns the hold as its last write left it. A lost lease, or
 * a state write that matched no row, stops the purchase (§4.4 rule 1). Under this lease nothing else
 * writes this payer's holds, so a write matches no row only when the store's lease fence failed: the
 * lease was taken over, or it LAPSED (`expires_at` passed) while this request was reading Stripe.
 */
async function advanceUnderLease(hold: PaymentHoldRow, lease: PurchaseLease): Promise<PaymentHoldRow> {
	return (await advanceResultUnderLease(hold, lease)).hold;
}

/** `advanceUnderLease`, returning the whole `AdvanceResult` (the rows it matched, its observation). */
async function advanceResultUnderLease(hold: PaymentHoldRow, lease: PurchaseLease): Promise<AdvanceResult> {
	const result = await advanceHold(hold, machineDepsFor(lease, liveSweepDeps()));
	if (result.outcome === "lease_lost" || result.outcome === "stale") {
		throw new PurchaseLeaseLostError(lease.key);
	}
	return result;
}

/**
 * §5.6 "When a hold ends", in the create-a-team purchase: when `before` was open and this request's
 * advance left it released `adopted` (`after`), the setup that names it is re-linked under this lease
 * when it has an org, and the outcome is recorded on the hold (`relinkAdoptedHold`, #6078). Returns the
 * `needs_operator` hold a refused re-link opened, which the caller adds to what it has seen, so it blocks
 * this purchase as it blocks the next one (I1 (a)); else null. A lost lease is thrown. Any other failure
 * is logged and the purchase goes on: the setup stays open, the live check after this still sees X while
 * X is unlinked, and the hold's relink check stays scheduled, so the sweeper's relink pass retries it.
 */
async function relinkIfAdopted(
	before: PaymentHoldRow,
	after: PaymentHoldRow,
	lease: PurchaseLease,
): Promise<PaymentHoldRow | null> {
	if (before.state === "released" || after.state !== "released" || after.release_reason !== "adopted") return null;
	try {
		const relinked = await relinkAdoptedHold(lease, after, liveSweepDeps());
		return relinked?.kind === "refused" ? relinked.hold : null;
	} catch (e) {
		if (e instanceof PurchaseLeaseLostError) throw e;
		log.error(`[billing] could not re-link the setup of adopted hold ${after.id}`, { err: e, hold_id: after.id });
		return null;
	}
}

/**
 * I4, THE WRITE-AHEAD: closes `sub` (whose held invoice is `invoiceId`) only under a hold. E0 opens the
 * hold in `closing` under the lease BEFORE anything is voided or cancelled; then the machine advances
 * it — voiding first, cancelling only after a proven void (§3.4). Returns the hold as E0 opened it
 * (`opened`) and as the machine left it (`hold`), or a refusal that ends the purchase with nothing touched: T0f, the hold could not be written (no
 * block is promised); T0h, an open hold already names `sub` (its clause, when it is this payer's, which
 * stamps that hold's `notice_last_sent_at`).
 */
async function closeUnderHold(
	sub: Stripe.Subscription,
	invoiceId: string,
	userId: string,
	lease: PurchaseLease,
): Promise<{ kind: "held"; opened: PaymentHoldRow; hold: PaymentHoldRow } | { kind: "refused"; message: string }> {
	let opened: OpenHoldResult;
	try {
		opened = await openHold(lease, {
			subscriptionId: sub.id,
			customerId: subscriptionCustomerId(sub),
			payerKey: userId,
			invoiceId,
			state: "closing",
			nextCheckAt: new Date(Date.now() + 5 * 60_000),
			openedBy: "purchase",
			openedByUserId: userId,
		});
	} catch (e) {
		log.error(`[billing] could not open a payment hold on ${sub.id}; nothing was closed`, { err: e, subscription_id: sub.id });
		return { kind: "refused", message: HOLD_NOT_RECORDED };
	}
	if (opened.kind === "lease_lost") throw new PurchaseLeaseLostError(lease.key);
	const decision = decideOpen(opened, userId);
	if (decision.kind === "proceed") {
		return { kind: "held", opened: decision.hold, hold: await advanceUnderLease(decision.hold, lease) };
	}
	const own = decision.kind === "refuse_held" ? decision.hold : null;
	const clause = own ? holdClause(own) : null;
	if (own && clause) await stampCarriedClauses([own.id]);
	return { kind: "refused", message: clause ?? NOT_CONFIRMED_CLOSED };
}

/**
 * What a KEPT subscription's payment shows, for the copy (§5.5): its latest invoice's payments, read
 * the way a hold reads them (`observeHold`, with the subscription answered from the one in hand) — but
 * no hold is opened and nothing is written, because nothing is being closed. A read that fails is
 * `unproven`.
 */
async function keptPaymentOf(sub: Stripe.Subscription): Promise<KeptPayment> {
	const invoiceId = latestInvoiceId(sub);
	if (!invoiceId) return "unproven";
	const stripe = getPurchaseStripe();
	const reader: HoldStripeReader = {
		subscriptions: { retrieve: async () => ({ status: sub.status }) },
		invoices: stripe.invoices,
		invoicePayments: stripe.invoicePayments,
		paymentIntents: stripe.paymentIntents,
		refunds: stripe.refunds,
	};
	try {
		const { pay } = await observeHold({ id: "", subscription_id: sub.id, invoice_id: invoiceId }, reader);
		const shown = pay.kind;
		return shown === "in_flight" || shown === "capturable" || shown === "succeeded" ? shown : "unproven";
	} catch {
		return "unproven";
	}
}

/**
 * The create-a-team close of one of the user's own `incomplete` / `incomplete_expired` subscriptions
 * (the prior, or one the sweep found). Closed — under a hold (`closeUnderHold`) — only when
 * `readFirstPayment` proves its first payment never happened; its record is dropped only once the hold
 * is released as never payable (§8), never after a bare cancel. Any other is KEPT, untouched, and what
 * its payment shows goes to `seen`. Returns a refusal that ends the purchase now (T0f, T0h), or null.
 */
async function closeOrKeep(
	sub: Stripe.Subscription,
	userId: string,
	lease: PurchaseLease,
	seen: CheckoutsSeen,
): Promise<string | null> {
	let firstPayment: FirstPayment;
	try {
		firstPayment = await readTwice(() => readFirstPayment(sub));
	} catch {
		firstPayment = "not_proven_unpaid";
	}
	if (firstPayment !== "never_paid") {
		seen.kept.push(await keptPaymentOf(sub));
		return null;
	}
	const invoiceId = latestInvoiceId(sub);
	// An expired subscription with no invoice: nothing can be paid, voided or cancelled.
	if (!invoiceId) {
		await forgetPendingOrgSetup(userId, sub, firstPayment);
		return null;
	}
	const closed = await closeUnderHold(sub, invoiceId, userId, lease);
	if (closed.kind === "refused") return closed.message;
	seen.holds.set(closed.hold.id, closed.hold);
	const opened = await relinkIfAdopted(closed.opened, closed.hold, lease);
	if (opened) seen.holds.set(opened.id, opened);
	const reason = closed.hold.release_reason;
	if (closed.hold.state === "released" && reason && FORGETTABLE_RELEASES.has(reason)) {
		await forgetPendingOrgSetup(userId, sub, firstPayment);
	}
	return null;
}

/**
 * I1 (c), THE LIVE CHECK (ADR 0002 §4.3, C24, C94): every subscription, of every status, on each of
 * `customers` — the customers of the user's unlinked records (`liveCheckSetupCustomers`, whether or not
 * the team exists or the record is closed), of the holds this request saw, and the one it would reuse —
 * fully paged. A customer the purchase has yet to mint is not among them: it is minted after this check
 * (#5989), with nothing on it to read. ORDER: it runs AFTER the hold pass and the sweep, so a subscription either one adopted is
 * still seen, and it reads the record set AGAIN here (`liveCheckCustomers`) rather than reuse the copy
 * the sweep read: a resume lookup can add a record outside this user's lease (`setupRecordFor`'s
 * backfill), so only a fresh read makes this the last read. A LIVE create-a-team subscription of the user's — one whose webhook has not been seen yet,
 * or one that went straight to `active` — is returned. A list that fails, or one over its cap, refuses
 * (§5.1): the purchase never mints on a read it did not make.
 */
async function liveCreateATeamSubscription(
	userId: string,
	alsoOn: Iterable<string>,
): Promise<{ kind: "none" } | { kind: "live"; sub: Stripe.Subscription } | { kind: "refused"; message: string }> {
	const recorded = await liveCheckCustomers(userId);
	if (recorded.kind === "refused") return recorded;
	for (const customer of new Set([...recorded.customers, ...alsoOn])) {
		let listed: Awaited<ReturnType<typeof listCustomerSubscriptions>>;
		try {
			listed = await listCustomerSubscriptions(getPurchaseStripe(), customer, "all");
		} catch (e) {
			log.error(`[billing] the create-a-team live check could not list ${customer}`, { err: e, customer_id: customer });
			return { kind: "refused", message: LIVE_CHECK_FAILED };
		}
		if (listed.kind === "over_cap") return { kind: "refused", message: TOO_MANY_EARLIER_CHECKOUTS };
		const live = listed.subs.find(
			(s) => isCreateATeamSubscriptionOf(s, userId) && isLiveSubscriptionStatus(s.status),
		);
		if (live) return { kind: "live", sub: live };
	}
	return { kind: "none" };
}

/**
 * The customers of the live check's record set (`liveCheckSetupCustomers`), or the refusal over its cap.
 * Closed records are never deleted, so over the cap is lasting: the refusal also alerts the operator,
 * once per cap state (`alertSetupCapOnce`), with what clears it.
 */
async function liveCheckCustomers(
	userId: string,
): Promise<{ kind: "all"; customers: string[] } | { kind: "refused"; message: string }> {
	const recorded = await liveCheckSetupCustomers(userId);
	if (recorded.kind === "all") return recorded;
	await alertSetupCapOnce(userId, {
		title: "A create-a-team purchase refused: too many setup records to check",
		summary: `User ${userId} has unlinked create-a-team setup records (closed ones included) on more than ${UNLINKED_SETUP_CUSTOMER_CAP} Stripe customers, so the purchase could not check them all for a live or settling subscription and refused.`,
	});
	return { kind: "refused", message: TOO_MANY_EARLIER_CHECKOUTS };
}

/**
 * What clears either over-cap refusal of the create-a-team purchase, appended to its alert. It names the
 * live check's record set (`liveCheckSetupCustomers`), because the reuse set the other refusal reads is a
 * subset of it: bringing the larger one under the cap clears both. It also says what else the sweep and
 * the live check read, so an operator does not take a record's customer for unread once no record names it.
 */
const SETUP_CAP_FIX = `To fix it: the user's pending_org_setups rows with linked_at IS NULL (closed ones included — closing a record does not take it out of the count) must name at most ${UNLINKED_SETUP_CUSTOMER_CAP} distinct Stripe customers. No operator command removes a record from that set, so this is a change by hand. Before taking a record's customer out of the set, check that the customer has no live or incomplete create-a-team subscription of this user's: once no record names it, the sweep and the live check read that customer only when the browser passes it as the purchase's customer, and the live check also when an open payment hold of the user's names it.`;

/**
 * Raises an over-cap alert of the create-a-team purchase (ADR 0002 §4.3, §4.5) — the subject is the user,
 * and `SETUP_CAP_FIX` is appended to `summary` — once per user per CAP STATE (#5989). The state is marked
 * by the user's newest unlinked record (`newestUnlinkedSetupAt`): the alert is skipped while an operator
 * alert about this user has reached a channel at or after that record (`alertedAboutSince`), and a newer
 * record starts a new state, which alerts again.
 *
 * The purchase itself writes no record while the user is over the cap (it refuses before the mint). One
 * writer does: `setupRecordFor`'s BACKFILL, reached through `newOrgSetupStateFor` — the paid-prior resume
 * (which runs before the live check's cap is read) and the resume and link lookups outside the purchase —
 * records a subscription that has no record yet. Each such record starts a new state, so the next
 * over-cap refusal alerts again. That is bounded: the backfill writes through `recordPendingOrgSetup`,
 * which inserts with `onConflictDoNothing` on `subscription_id`, so it adds at most one record, and so at
 * most one more alert, per subscription.
 *
 * An alert that reached no channel writes no delivery row, so it silences nothing. The refusal is the
 * caller's either way; a skipped alert is still logged.
 */
async function alertSetupCapOnce(userId: string, alert: { title: string; summary: string }): Promise<void> {
	const since = await newestUnlinkedSetupAt(userId);
	if (await alertedAboutSince(userId, since)) {
		console.error(`[billing] ${alert.summary} (already alerted for this cap state; not raised again)`);
		return;
	}
	await alertOperator({
		title: alert.title,
		subject: { type: "user", id: userId },
		summary: `${alert.summary} ${SETUP_CAP_FIX}`,
	});
}

/** The setup of a paid create-a-team subscription to resume, or the refusal when the user cannot finish it here. */
async function resumeOrRefuse(sub: Stripe.Subscription, userId: string): Promise<NewOrgSubscriptionStart> {
	const setup = await newOrgSetupStateFor(sub, userId);
	return setup ? { kind: "resume", setup } : { kind: "refused", message: PAID_SETUP_ELSEWHERE };
}

/**
 * The body of `createNewOrgSubscriptionIntent`, run under the user's purchase lease: resumes a paid
 * prior, advances the user's holds (I1 (a)), closes the prior and sweeps under holds (I1 (b)), runs the
 * live check (I1 (c)), then mints and records the setup. Every Stripe write renews `lease` first
 * (`fence`, §4.4 rule 1) and a lost lease is thrown as `PurchaseLeaseLostError`; the mint and its
 * artifact gate follow rules 2–4. The one exception is the close-out (rule 4): its writes run after the
 * lease is lost, and close only the subscription this request minted.
 */
async function startNewOrgSubscription(
	actor: { userId: string },
	sale: PlanSale,
	opts: NewOrgSubscriptionOpts,
	lease: PurchaseLease,
	performance: OrderPerformance,
): Promise<NewOrgSubscriptionStart> {
	const fence = fenceFor(lease);
	// The Stripe customers of the caller's own unfinished setup records (server-written, keyed on the
	// session user): reused when the browser lost its `customerId`, and swept below (#5463).
	// Every one of them, or a refusal: a partial list would sweep fewer customers than exist (ADR 0002 §4.5).
	const recorded = await unlinkedPendingOrgSetupCustomers(actor.userId);
	if (recorded.kind === "over_cap") {
		await alertSetupCapOnce(actor.userId, {
			title: "A create-a-team purchase refused: too many unfinished setups",
			summary: `User ${actor.userId} has unfinished create-a-team setups (no team, not linked, not declared) on more than ${UNLINKED_SETUP_CUSTOMER_CAP} Stripe customers, so the purchase could not sweep them all and refused.`,
		});
		return { kind: "refused", message: TOO_MANY_EARLIER_CHECKOUTS };
	}
	const recordedCustomers = recorded.customers;

	// The prior is READ from Stripe (#5445): the browser's id is a hint. A paid one is resumed; one this
	// user did not mint, or one a link already gave an `organization_id` (§4.2), is left alone.
	const prior = opts.priorSubscriptionId
		? await ownNewOrgSubscription(opts.priorSubscriptionId, actor.userId)
		: null;
	if (prior && PAID_SUBSCRIPTION_STATUSES.has(prior.status)) return resumeOrRefuse(prior, actor.userId);

	// I1 (a): every open hold of the user, advanced once. Released ones are kept for their notice.
	const seen: CheckoutsSeen = { holds: new Map(), kept: [] };
	for (const hold of await paymentHoldsOfPayer(actor.userId)) {
		const advanced = hold.state === "released" ? hold : await advanceUnderLease(hold, lease);
		seen.holds.set(advanced.id, advanced);
		const opened = await relinkIfAdopted(hold, advanced, lease);
		if (opened) seen.holds.set(opened.id, opened);
	}
	const held = await copyOf(seen);
	if (held.refusal) {
		await stampCarriedClauses(held.carriers);
		return { kind: "refused", message: held.refusal };
	}

	// I1 (b), the prior: closed under a hold, or kept. A `canceled` one is closed under a hold only while
	// its invoice can still be paid (the machine voids it, T8, or deletes a draft, T8d); a paid one is a
	// finished purchase cancelled later, and is left alone (C6, C34).
	if (prior && isCreateATeamSubscriptionOf(prior, actor.userId) && !heldSubscriptions(seen).has(prior.id)) {
		if (REPLACEABLE_SUBSCRIPTION_STATUSES.has(prior.status)) {
			const refusal = await closeOrKeep(prior, actor.userId, lease, seen);
			if (refusal) return { kind: "refused", message: refusal };
		} else if (prior.status === "canceled") {
			const invoiceId = latestInvoiceId(prior);
			let status: string | null = null;
			if (invoiceId) {
				try {
					status = (await readTwice(() => getPurchaseStripe().invoices.retrieve(invoiceId))).status;
				} catch (e) {
					// A deleted draft was never payable; any other failure proves nothing, and refuses.
					if (!isStripeResourceMissing(e)) return { kind: "refused", message: NOT_CONFIRMED_CLOSED };
				}
			}
			if (invoiceId && (status === "open" || status === "uncollectible" || status === "draft")) {
				const closed = await closeUnderHold(prior, invoiceId, actor.userId, lease);
				if (closed.kind === "refused") return { kind: "refused", message: closed.message };
				seen.holds.set(closed.hold.id, closed.hold);
			}
		}
	}

	// The live check's own record set (§4.3, C94): every unlinked record, INCLUDING closed ones and ones
	// whose team exists, which the reuse set above leaves out. Read only now — after the paid-prior resume
	// and the hold pass, so a user over its cap can still resume a paid setup — and before a customer is
	// minted. Closed records are never deleted, so over the cap is lasting: it refuses AND alerts. The
	// sweep reads this set too, so an `incomplete` subscription still settling on such a customer is KEPT
	// and refuses, where the live check alone would read it "not live" and mint beside it.
	const liveRecorded = await liveCheckCustomers(actor.userId);
	if (liveRecorded.kind === "refused") return liveRecorded;

	// Reuse the customer from a prior attempt only if this user owns it and no org does (ADR 0002 §4.2
	// (2), `isReusableCreateATeamCustomer`): the one the browser passed, else the one on the caller's
	// newest unfinished setup record (the browser can lose its copy, #5463). With none, a fresh bare
	// customer is minted — but only after the sweep and the live check below (#5989): every refusal
	// comes before it, so a refused purchase, and each refused retry, leaves no customer behind. A
	// customer minted by this request has no subscription yet, so neither check has anything to read on it.
	let reusedCustomer: string | null = null;
	if (opts.customerId) {
		const existing = await getPurchaseStripe().customers.retrieve(opts.customerId);
		if (isReusableCreateATeamCustomer(existing, actor.userId)) reusedCustomer = existing.id;
	}
	if (!reusedCustomer && recordedCustomers[0]) {
		reusedCustomer = await ownedCustomer(recordedCustomers[0], actor.userId);
	}
	const reused = reusedCustomer ? [reusedCustomer] : [];

	// I1 (b), the sweep: every `incomplete` subscription on the customer this purchase reuses and on every
	// customer the caller's unlinked records name — closed records and records whose team exists
	// included — so a purchase still settling on any of them blocks a second one. Only this user's
	// create-a-team subscriptions are touched (ADR 0002 §4.2): one of theirs that never paid is closed
	// under a hold even when its team exists (a failed bank debit, say), and anything else on these
	// customers — a team's own plan or AI checkout included — is left alone, alerted on, and does not refuse. Each of the user's own is closed
	// under a hold or kept (`closeOrKeep`). A customer with more than the sweep reads refuses, and so does
	// a list that fails (§5.1).
	for (const sweepCustomer of new Set([...reused, ...recordedCustomers, ...liveRecorded.customers])) {
		let listed: Awaited<ReturnType<typeof listCustomerSubscriptions>>;
		try {
			listed = await listCustomerSubscriptions(getStripe(), sweepCustomer, "incomplete");
		} catch (e) {
			log.error(`[billing] the create-a-team sweep could not list ${sweepCustomer}`, { err: e, customer_id: sweepCustomer });
			return { kind: "refused", message: LIVE_CHECK_FAILED };
		}
		if (listed.kind === "over_cap") {
			await alertSweepOverCap(sweepCustomer);
			return { kind: "refused", message: TOO_MANY_EARLIER_CHECKOUTS };
		}
		for (const s of listed.subs) {
			if (!isCreateATeamSubscriptionOf(s, actor.userId)) {
				await alertForeignSubscription(s, sweepCustomer, actor.userId);
				continue;
			}
			if (heldSubscriptions(seen).has(s.id)) continue;
			const refusal = await closeOrKeep(s, actor.userId, lease, seen);
			if (refusal) return { kind: "refused", message: refusal };
		}
	}
	const copy = await copyOf(seen);
	if (copy.refusal) {
		await stampCarriedClauses(copy.carriers);
		return { kind: "refused", message: copy.refusal };
	}

	// I1 (c), read last.
	const holdCustomers = [...seen.holds.values()].map((h) => h.customer_id);
	const live = await liveCreateATeamSubscription(actor.userId, [...holdCustomers, ...reused]);
	if (live.kind === "refused") return { kind: "refused", message: live.message };
	if (live.kind === "live") return resumeOrRefuse(live.sub, actor.userId);

	// Every check has passed: only now is a customer minted, when none could be reused (no organization_id
	// until the org exists and is linked). The renewal before it is §4.4 rule 1's; the mint deadline's own
	// renewal below still comes after it, right before `subscriptions.create` (rule 2).
	let customerId = reusedCustomer;
	if (!customerId) {
		const [u] = await getServiceDb()
			.select({ email: user.email, name: user.name })
			.from(user)
			.where(eq(user.id, actor.userId))
			.limit(1);
		await fence();
		const customer = await getPurchaseStripe().customers.create({
			email: u?.email,
			name: opts.orgName,
			metadata: { created_by: actor.userId },
			invoice_settings: { footer: STRIPE_INVOICE_FOOTER },
		});
		customerId = customer.id;
	}
	// The payer's address on the customer BEFORE the mint, as every other purchase path does through
	// `preparePaidOrder`: the first invoice is finalised at creation and snapshots the customer then,
	// and a фактура without the recipient's address cannot be issued (ЗДДС чл. 114, ал. 1, т. 7).
	// §4.4 rule 1: a Stripe write renews the lease first.
	await fence();
	try {
		await requireCustomerBillingAddress({
			stripe: getPurchaseStripe(),
			customerId,
			billingCountry: opts.payer?.billingCountry ?? "",
			billingState: opts.payer?.billingState ?? null,
			billingAddress: opts.billingAddress,
		});
	} catch (err) {
		if (err instanceof PaidOrderRefusedError) return { kind: "refused", message: err.message };
		throw err;
	}
	const mintedOn: MintedCustomer = { flow: "new_org", customerId, origin: reusedCustomer ? "reused" : "created" };

	const taxParam = subscriptionTaxParams();
	// The billing currency, decided before the sub is created (Stripe locks it): from the declared
	// billing country, EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere (lib/billing/sale-currency.ts). No org exists
	// yet, so there is no subscription of its own to keep the currency of.
	const currency = await newOrgSaleCurrency(opts.payer?.billingCountry);
	// The purchase's resolved sale (`createNewOrgSubscriptionIntent`), bound to what the sheet showed.
	const items = planCreateItems(sale, 1);
	// THE MINT DEADLINE (§4.4 rule 2): the renewal right before the mint must leave the lease more than
	// `mintDeadlineMs()`. It does not stop the lease lapsing while Stripe is still answering — the timeout
	// is per-stage inactivity, not a total cap — so a mint that outlives the lease is caught by the
	// artifact gate below (rule 3), which is what keeps a second secret from leaving.
	await fenceFor(lease, mintDeadlineMs())();
	// The org doesn't exist yet (owner only) — start at 1 seat; per-seat sync grows the
	// quantity as invited members accept (lib/billing/seats syncOrgSeats via org hooks).
	// The idempotency key names this HOLDER, on purpose: a key shared between holders would replay A's
	// subscription to B after B's sweep had cancelled it.
	const sub = await getPurchaseStripe().subscriptions.create(
		{
			customer: customerId,
			items,
			currency,
			payment_behavior: "default_incomplete",
			// Card only at launch, saved for the renewals (lib/billing/card-checkout.ts).
			payment_settings: cardOnlySubscriptionPaymentSettings(),
			expand: ["latest_invoice.confirmation_secret"],
			metadata: { created_by: actor.userId, ...immediateStartMetadata(performance) },
			...taxParam,
		},
		{ idempotencyKey: `mint-${lease.key}-${lease.holder}` },
	);

	// THE ARTIFACT GATE (§4.4 rule 3, I9). The secret leaves the server only after a renewal made AFTER
	// the create returned still finds this holder. A request that stalled past its lease may have been
	// taken over, and the new holder may have minted already: then this subscription is closed out
	// (rule 4) and nothing is handed out. A renewal that throws proves nothing, and is treated the same.
	if (!(await artifactGateHolds(lease))) {
		await closeOutMintedSubscription(sub, mintedOn);
		return { kind: "refused", message: PURCHASE_IN_PROGRESS };
	}

	// No invoice, or no client secret: nothing can be handed out to pay `sub`, so it is closed out before
	// the error is thrown (§4.4 rule 4) — it used to be left minted, `incomplete` and uncancelled.
	const invoice = sub.latest_invoice;
	if (!invoice || typeof invoice === "string") {
		await closeOutMintedSubscription(sub, mintedOn);
		throw new Error("Stripe did not return an invoice for the subscription.");
	}
	const clientSecret = invoice.confirmation_secret?.client_secret;
	if (!clientSecret) {
		await closeOutMintedSubscription(sub, mintedOn);
		throw new Error("Stripe did not return a payment client secret.");
	}
	// The server-side record of this setup (#5445), written BEFORE the client holds anything it could
	// pay. From here on a charge is findable by the payer's own id with no browser record and no search
	// index. If it cannot be written, the subscription is cancelled and nothing is offered for payment:
	// a charge the server cannot find again is the one outcome this record exists to prevent.
	const parsedSlug = pendingOrgSetupSlugSchema.safeParse(opts.slug ?? "");
	try {
		await recordPendingOrgSetup({
			userId: actor.userId,
			subscriptionId: sub.id,
			customerId,
			name: opts.orgName,
			slug: (parsedSlug.success && parsedSlug.data) || slugifyOrEmpty(opts.orgName),
		});
	} catch (e) {
		// §5.2: closed out, as after a failed gate — void, then cancel stamped `alethia:closeout`, no hold
		// row (its secret never left the server, so no payment can land on it).
		await closeOutMintedSubscription(sub, mintedOn);
		throw new Error("Couldn't start the purchase — try again.", { cause: e });
	}
	if (copy.notice) await stampCarriedClauses(copy.carriers);
	return {
		kind: "intent",
		clientSecret,
		subscriptionId: sub.id,
		customerId,
		currency,
		quote: quoteFromInvoice(invoice, "month"),
		...(copy.notice ? { notice: copy.notice } : {}),
	};
}

/**
 * A consumer's immediate-start request and acknowledgement as subscription metadata, for the
 * create-a-team mint, which has no order row to record them on yet (#7324): the evidence stays on the
 * subscription the consumer pays. Empty for an organization.
 */
function immediateStartMetadata(performance: OrderPerformance): Record<string, string> {
	if (performance.performanceStart !== "immediate" || !performance.proportionalChargeAcknowledgedAt) return {};
	return {
		performance_start: performance.performanceStart,
		proportional_charge_acknowledged_at: performance.proportionalChargeAcknowledgedAt.toISOString(),
	};
}

/**
 * NO NEW SHARING (ADR 0002 §4.2 (2), C55): a customer the create-a-team purchase may reuse — not deleted,
 * minted by `userId`, and naming NO organization. An org's customer (`ensureCustomer` stamps both
 * `organization_id` and `created_by`), including one a previous link rewrote, is never reused: its own
 * org-plan or AI checkout would then sit on the customer this purchase sweeps.
 */
function isReusableCreateATeamCustomer(
	customer: Stripe.Customer | Stripe.DeletedCustomer,
	userId: string,
): customer is Stripe.Customer {
	return !customer.deleted && customer.metadata?.created_by === userId && !customer.metadata?.organization_id;
}

/**
 * `customerId` when Stripe has it and the create-a-team purchase of `userId` may reuse it
 * (`isReusableCreateATeamCustomer`); else null. A missing customer is null; any other failure is thrown.
 */
async function ownedCustomer(customerId: string, userId: string): Promise<string | null> {
	let existing: Stripe.Customer | Stripe.DeletedCustomer;
	try {
		existing = await getPurchaseStripe().customers.retrieve(customerId);
	} catch (e) {
		if (isStripeResourceMissing(e)) return null;
		throw e;
	}
	return isReusableCreateATeamCustomer(existing, userId) ? existing.id : null;
}

/**
 * A new-org subscription read from Stripe by id, with its customer expanded — or null when it does
 * not exist or this user did not mint it. Any other failure is thrown: an outage must not read as "no
 * prior subscription", or a paid one would be replaced by a second purchase.
 */
async function ownNewOrgSubscription(
	subscriptionId: string,
	userId: string,
): Promise<Stripe.Subscription | null> {
	let sub: Stripe.Subscription;
	try {
		sub = await getPurchaseStripe().subscriptions.retrieve(subscriptionId, { expand: ["customer"] });
	} catch (e) {
		if (isStripeResourceMissing(e)) return null;
		throw e;
	}
	return sub.metadata?.created_by === userId ? sub : null;
}

/** One field `saveNewOrgSetupDetails` did not keep, and why — the form shows it under that field. */
export interface RefusedSetupField {
	/** `slug`, or a billing field name (`line1`, `taxValue`, …). */
	field: string;
	message: string;
}

/**
 * Saves the slug and the checkout billing details on the caller's record of an unfinished paid setup
 * (#5445), so a setup finished from another tab — or after this one is gone — still creates the team at
 * the chosen URL, still sends the tax id, and still honours "use as the team's address". The sheet calls
 * it BEFORE it confirms the card, so a crash after the charge cannot lose them. Validated here: the
 * browser's copy is input. A record that is not the caller's is not touched.
 *
 * The slug and the billing details are validated SEPARATELY: one that fails never stops the other from
 * being kept. What was not kept is RETURNED, field by field, never thrown away in silence — the forms
 * apply the same caps (lib/billing/billing-field-caps.ts), so a refusal here is a form that let through
 * what it should not have, and the caller shows it.
 */
export async function saveNewOrgSetupDetails(input: {
	subscriptionId: string;
	slug: string;
	billing: unknown;
}): Promise<{ ok: true } | { ok: false; refused: RefusedSetupField[] }> {
	const actor = await currentActor();
	requireHostedBilling();
	const refused: RefusedSetupField[] = [];
	const slug = pendingOrgSetupSlugSchema.safeParse(input.slug);
	if (!slug.success) {
		refused.push({ field: "slug", message: slug.error.issues[0]?.message ?? "Invalid URL." });
	}
	let billing: PendingOrgSetupBilling | null = null;
	if (input.billing !== null) {
		const parsed = pendingOrgSetupBillingSchema.safeParse(input.billing);
		if (parsed.success) {
			billing = parsed.data;
		} else {
			for (const issue of parsed.error.issues) {
				refused.push({ field: String(issue.path[0] ?? "billing"), message: issue.message });
			}
		}
	}
	if (slug.success || billing) {
		await savePendingOrgSetupDetails(actor.userId, input.subscriptionId, {
			slug: slug.success ? slug.data : null,
			billing,
		});
	}
	return refused.length > 0 ? { ok: false, refused } : { ok: true };
}

/**
 * Links a just-paid subscription (from createNewOrgSubscriptionIntent) to the org the
 * client created after payment, then writes the billing record synchronously so the
 * org's entitlements are live immediately (no webhook race). Owner-gated on the new org;
 * verifies the sub/customer were minted by this actor and aren't linked to a DIFFERENT org — a
 * second call for the org already linked completes the sync and payer steps (see below).
 */
export async function linkSubscriptionToNewOrg(input: {
	orgId: string;
	subscriptionId: string;
	customerId: string;
	/**
	 * The payer facts declared at the intent step, PERSISTED here.
	 *
	 * This is the moment the organization first exists, and therefore the first moment there is a
	 * row to record them on. Without it a brand-new org would carry a live subscription and NO
	 * declared payer — so the next conversion it attempted (a plan change, an AI subscription) would
	 * be refused by a gate that has no way to know the facts were already given. The eligibility
	 * coverage test found exactly that gap.
	 */
	payer?: { capacity: PayerCapacity | null; billingCountry: string | null };
}): Promise<NewOrgLinkResult> {
	// NAMED, not ambient (#4133). This runs from a sheet on the CURRENT org's page, against the org
	// just created — so the address and the target genuinely differ, and always did. It used to work
	// by asking for the verb in the ambient scope and then asserting that scope WAS the new org,
	// which held only because `setActiveOrganization` had already landed. Asking in the named org
	// says the same thing without depending on that write, or on the order it happened in.
	const actor = await authorizeInOrg("manage_billing", { type: "billing" }, input.orgId);
	requireHostedBilling();

	// Under the user's purchase lease (ADR 0002 §4.4), like the purchase it finishes: a busy or lost
	// lease is THROWN, not refused — a refusal is final for the setup, and this is only "not now", so
	// the sheet's retry is the right answer.
	const leased = await withUserPurchaseLease(actor.userId, (lease) =>
		linkSubscriptionToNewOrgUnderLease(actor, input, lease),
	);
	if (!leased.ran) throw new Error(leased.lost ? PURCHASE_STOPPED : PURCHASE_IN_PROGRESS);
	const result = leased.value;
	return result.kind === "refused" ? { kind: "refused", clause: await localizeForRequest(result.clause) } : result;
}

/**
 * The body of `linkSubscriptionToNewOrg`, under the user's purchase lease (ADR 0002 §5.6). After the
 * retrieve and the ownership checks, and BEFORE any Stripe write, it consults the payment hold that
 * names X:
 *   - `closing` / `cancel_unproven`, this user's: advanced once (`advanceHold`, under this lease).
 *     Released: X is read again, and is linked when the release adopted it, refused as ended when it
 *     closed it. Still open with T4 as its last row (a payment in flight on an `incomplete` X): link and
 *     defer. Still open otherwise: refused, as below.
 *   - any other open state: refused (`refuseHeldLink`) with the hold's clause; the setup stays open
 *     (I16), and the hold decides it when it ends.
 * With no open hold, an ENDED X is refused (`refuseEndedLink`). Otherwise the setup closer runs, and
 * then the link's core (`linkSetupToOrg`), which refuses beside the org's other live plan under a
 * `needs_operator` hold. While an open hold names X the report carries no payment link (C84).
 */
async function linkSubscriptionToNewOrgUnderLease(
	actor: { userId: string },
	input: Parameters<typeof linkSubscriptionToNewOrg>[0],
	lease: PurchaseLease,
): Promise<NewOrgLinkResult> {
	let sub = await getPurchaseStripe().subscriptions.retrieve(input.subscriptionId);
	const subCustomerId =
		typeof sub.customer === "string" ? sub.customer : sub.customer.id;
	if (subCustomerId !== input.customerId) {
		throw new Error("Subscription does not match the expected customer.");
	}
	const customer = await getPurchaseStripe().customers.retrieve(input.customerId);
	if (customer.deleted || customer.metadata?.created_by !== actor.userId) {
		throw new Error("Not allowed to link this subscription.");
	}
	// IDEMPOTENT FOR THE SAME ORG (#5445). The Stripe writes land before the billing sync and the payer
	// write, so a failure in either — or a response the browser never received — leaves a subscription
	// that already names this org. Such a one, stamped by THIS user, is linked again: the core skips the
	// Stripe writes and re-runs the rest. A subscription naming a DIFFERENT org is refused.
	const linkedTo = sub.metadata?.organization_id;
	if (linkedTo && (linkedTo !== input.orgId || sub.metadata?.created_by !== actor.userId)) {
		throw new Error("Subscription is already linked to an organization.");
	}

	// THE HOLDS (§5.6), read only once X is known to be this user's. A hold is opened only for its payer
	// (I12), so one naming another payer is not this user's to read: it refuses with no clause of its own.
	let hold = await openPaymentHoldOn(sub.id);
	if (hold && hold.payer_key === actor.userId && (hold.state === "closing" || hold.state === "cancel_unproven")) {
		const advanced = await advanceResultUnderLease(hold, lease);
		hold = advanced.hold;
		const lastRow = advanced.rows[advanced.rows.length - 1];
		if (hold.state === "released") {
			// Read again: the advance just adopted X (linked below) or closed it (refused below as ended).
			sub = await getPurchaseStripe().subscriptions.retrieve(sub.id);
			hold = null;
		} else if (lastRow !== "T4") {
			return refuseHeldLink(actor.userId, sub.id, hold);
		}
	} else if (hold) {
		return refuseHeldLink(actor.userId, sub.id, hold);
	}

	if (!hold && ENDED_SUBSCRIPTION_STATUSES.has(sub.status)) {
		return refuseEndedLink(actor.userId, sub, input.orgId);
	}

	// The setup closer runs before the link answers (ADR 0002 §5.7): one a lost response left linked in
	// Stripe is adopted. Beside the org's other live plan it writes nothing (`linkRefuses`): the core
	// below refuses that X under a hold, and an X refused there must not be closed (I16).
	const setup = await pendingOrgSetupFor(actor.userId, sub.id);
	if (setup) await settleOpenSetup(setup, { sub, orgId: input.orgId, linkRefuses: true });

	const linked = await linkSetupToOrg({
		userId: actor.userId,
		orgId: input.orgId,
		sub,
		customerId: input.customerId,
		lease,
		payer: input.payer,
	});
	if (linked.kind === "refused") return { kind: "refused", clause: linked.clause };

	// What the sheet may say about the plan (#5522): read from the subscription just linked, never
	// assumed. Stripe keeps it `incomplete` while the first invoice settles, so "active" here would often
	// be false. Linked and deferred under an open hold: no payment link (C84).
	const report = await readNewOrgPlanState(linked.sub);
	return { kind: "linked", ...report, ...(hold ? { paymentUrl: null } : {}) };
}

/**
 * The link's refusal while an open payment hold names X (§5.6): the hold's clause (§5.5) when it is this
 * user's, else the generic one. A hold an earlier refusal of this link opened beside the team's other
 * live plan (`open_note = link_refused`) keeps that refusal's clause and reason: the live plan, not the
 * payment, is what holds X. Otherwise `refused_reason = 'held'`. A clause about this user's hold stamps
 * its `notice_last_sent_at`. The setup stays open either way (I16):
 * the hold's release closes it, or its adoption re-links it.
 */
async function refuseHeldLink(userId: string, subscriptionId: string, hold: PaymentHoldRow): Promise<NewOrgLinkResult> {
	if (hold.payer_key === userId && hold.open_note === LINK_REFUSED_NOTE) {
		await recordSetupRefusal({ userId, subscriptionId, refused: "org_has_plan", close: false });
		const alerted = hold.alerted_at !== null && hold.alerted_at >= hold.state_since;
		await stampCarriedClauses([hold.id]);
		return { kind: "refused", clause: `${LINK_REFUSED_ORG_HAS_PLAN}${alerted ? LINK_REFUSED_ALERTED : ""}` };
	}
	await recordSetupRefusal({ userId, subscriptionId, refused: "held", close: false });
	return { kind: "refused", clause: await heldNotice(hold, userId) };
}

/**
 * The link's refusal of an ENDED X with no open hold (§5.6, the first two rows; C86). The setup is
 * closed with `refused_reason = 'ended'` (`recordSetupRefusal`, which closes only while no hold is open).
 * The sentence is chosen by `endedSetupRead` and worded by `endedSetupClause` (lib/billing/new-org-setup.ts),
 * which the resume lookup also uses, with the team stated as existing: the link runs only once it does.
 *   - A hold already RELEASED as `refunded` or `already_refunded` names X (the newest released hold on
 *     X): the §5.5 refund clause, and no alert. That release read every covering refund `succeeded`.
 *   - Otherwise the payments are read as `readNewOrgPlanState` reads them: `not_charged` (no money moved)
 *     is the "not charged" clause and no alert; anything else — money may have moved, or the read failed
 *     — is the "contact support" clause and `alertEndedUnconfirmed`'s alert.
 * The `refunded` sentence is that released hold's clause, so it stamps the hold's `notice_last_sent_at`
 * (§4.1, `stampCarriedClauses`). It refunds nothing: only a hold may refund (I3).
 */
async function refuseEndedLink(userId: string, sub: Stripe.Subscription, orgId: string): Promise<NewOrgLinkResult> {
	const released = await latestReleasedHoldOn(sub.id);
	const releasedReason = released?.release_reason ?? null;
	const { planState } = await readNewOrgPlanState(sub);
	const read = endedSetupRead(releasedReason, planState);
	const closed = await recordSetupRefusal({ userId, subscriptionId: sub.id, refused: "ended", close: true });
	logBillingEvent("billing.new_org_link.refused", {
		subscription_id: sub.id,
		customer_id: subscriptionCustomerId(sub),
		org_id: orgId,
		x_read: sub.status,
		plan_state: read === "refunded" ? "refunded" : planState,
		setup_closed_now: closed ? "true" : "false",
	});
	const alerted =
		read === "unconfirmed" &&
		(await alertEndedUnconfirmed(sub, closed ?? (await pendingOrgSetupFor(userId, sub.id)), { link: orgId }));
	if (read === "refunded" && released) await stampCarriedClauses([released.id]);
	return { kind: "refused", clause: endedSetupClause(read, { alerted, teamExists: true }) };
}

/**
 * The alert for an ended X with no open hold whose money is NOT proven unmoved (§5.6 "The alert: the
 * link's, under the link's rule"), for the link (`{ link: orgId }`) and for the resume lookup
 * (`"resume"`), which stops the sheet before the link and so carries the same watch. Call it only for an
 * `unconfirmed` read. `record` is X's setup record as it stands now, or null when there is none.
 * `closedSince` replaces `record.closed_at` as the dedupe's start when the caller knows a database-clock
 * instant at or before the close (the lookup, when its own closer just closed the record).
 *
 * It raises nothing, and answers true, when an alert about X has already reached a channel since its
 * setup closed, or since X ended when the record is not closed (`alertedAboutSince`). An earlier close is
 * no reason by itself to stay quiet: the closer reads the payments at ITS moment, money can move on a
 * cancelled X's open invoice later (a stale tab), and the webhook opens no hold for it. So a close that
 * alerted nothing is followed by this alert, and a retry after a delivered alert is not — whatever the
 * alert rule's throttle is (its default is none). An alert the closer did deliver also silences this one,
 * even when money moved after it: nothing records what the closer's read saw, so that change cannot be
 * told from a repeat. Otherwise it alerts with X as the subject and answers whether the alert reached a
 * channel — so a clause built on the answer claims an alert only when one did (I8).
 */
async function alertEndedUnconfirmed(
	sub: Stripe.Subscription,
	record: PendingOrgSetupRow | null,
	trigger: { link: string } | "resume",
	closedSince: Date | null = null,
): Promise<boolean> {
	const endedAt = typeof sub.ended_at === "number" ? new Date(sub.ended_at * 1000) : null;
	if (await alertedAboutSince(sub.id, closedSince ?? record?.closed_at ?? endedAt)) return true;
	const who =
		trigger === "resume"
			? "a resume lookup of the setup reported it ended"
			: `the link to team ${trigger.link} was refused`;
	return alertPaymentNeedsSupport({
		subscriptionId: sub.id,
		customerId: subscriptionCustomerId(sub),
		paymentIntentId: null,
		context: "setup_closed",
		detail: `${who} because the subscription reads ${sub.status}, and its first payment is not proven unmoved. ${setupRecordLine(record)} No hold has refunded it; check the payment and refund it by hand if it was taken.`,
	});
}

/**
 * Whether an operator alert about `resourceId` — a subscription X, or a user for the create-a-team
 * over-cap alert (`system.platform.payment_needs_support`, `resource_id` = it) — has reached a channel at
 * or after `since`, or ever, when `since` is null: a delivery row exists, not dead. A delivery row is
 * written only for an alert routed to a channel, so an alert that reached none never silences a later one.
 */
async function alertedAboutSince(resourceId: string, since: Date | null): Promise<boolean> {
	const [hit] = await getServiceDb()
		.select({ id: alertDeliveries.id })
		.from(alertDeliveries)
		.where(
			and(
				eq(alertDeliveries.event_key, OPERATOR_ALERT_EVENT),
				sql`${alertDeliveries.context}->>'resource_id' = ${resourceId}`,
				ne(alertDeliveries.status, "dead"),
				since ? gte(alertDeliveries.created_at, since) : undefined,
			),
		)
		.limit(1);
	return hit !== undefined;
}

/**
 * What the ended-X alert says of the setup record, because its context's summary speaks of a closed
 * setup: true only when the record is closed, so every other case says what it is.
 */
function setupRecordLine(record: PendingOrgSetupRow | null): string {
	if (!record) return "No setup record names this subscription, so no setup was closed.";
	if (record.closed_at) return `Its setup record is closed (${record.closed_reason ?? "no reason"}).`;
	return record.linked_at ? "Its setup record is linked, not closed." : "Its setup record is still open.";
}

/**
 * What `linkSubscriptionToNewOrg` did (ADR 0002 §5.6): linked, with the plan state it read (#5539's
 * report, unchanged), or refused, with the sentence the sheet shows. The sheet treats a refusal as final
 * and offers no retry; the setup itself is closed only when X is ended and unheld, and otherwise stays
 * open for the hold that names X, whose release closes it or whose adoption re-links it (I16).
 */
export type NewOrgLinkResult =
	| ({ kind: "linked" } & NewOrgPlanReport)
	| { kind: "refused"; clause: string };

/**
 * The plan state of a create-a-team subscription (#5522): its status, plus — for `incomplete`,
 * `canceled` and `incomplete_expired` — what its first invoice's payments show. A failed payments
 * read is not an error here (the link and the resume must not fail over what they SAY): the state
 * is then decided without it (`unconfirmed` for an `incomplete` one), which claims least.
 *
 * For `action_needed` it also returns Stripe's hosted page for the open first invoice, where the
 * customer can complete the payment — Billing has no control that finishes a first payment, so the
 * sheet must not send them there.
 */
async function readNewOrgPlanState(sub: Stripe.Subscription): Promise<NewOrgPlanReport> {
	if (!PAYMENT_DEPENDENT_STATUSES.has(sub.status)) {
		return { planState: newOrgPlanState(sub.status, null), paymentUrl: null };
	}
	let payment: FirstPaymentRead | null = null;
	try {
		const read = await readPaymentAfterCancel(sub);
		payment =
			read.kind === "processing"
				? "in_flight"
				: read.kind === "took_money"
					? "succeeded"
					: read.kind === "no_money"
						? "none"
						: "unrecognised";
	} catch {
		payment = null;
	}
	const planState = newOrgPlanState(sub.status, payment);
	return {
		planState,
		paymentUrl: planState === "action_needed" ? await openInvoicePaymentUrl(sub) : null,
	};
}

/** True only for a parseable `https:` URL whose host is exactly `invoice.stripe.com`. */
function isStripeInvoiceUrl(raw: string): boolean {
	try {
		const url = new URL(raw);
		return url.protocol === "https:" && url.host === "invoice.stripe.com";
	} catch {
		return false;
	}
}

/**
 * Stripe's hosted page for a subscription's first invoice while that invoice is still `open` (so it
 * can be paid or its bank confirmation completed there), or null — when it is not open, has no page,
 * the read fails, or the URL is not `https://invoice.stripe.com/…` exactly (parsed, not prefix-matched):
 * the sheet renders it as a link, so nothing but Stripe's own invoice host may reach it.
 */
async function openInvoicePaymentUrl(sub: Stripe.Subscription): Promise<string | null> {
	const invoiceId =
		typeof sub.latest_invoice === "string" ? sub.latest_invoice : (sub.latest_invoice?.id ?? null);
	if (!invoiceId) return null;
	try {
		const invoice = await getStripe().invoices.retrieve(invoiceId);
		const url = invoice.hosted_invoice_url;
		return invoice.status === "open" && url && isStripeInvoiceUrl(url) ? url : null;
	} catch {
		return null;
	}
}

/**
 * The caller's record of a new-org subscription, BACKFILLED for one minted before the record existed
 * (#5445) — those have only Stripe's `created_by` to say whose they are. Null for a subscription that
 * was not minted for `userId`.
 */
async function setupRecordFor(
	sub: Stripe.Subscription,
	userId: string,
): Promise<PendingOrgSetupRow | null> {
	if (sub.metadata?.created_by !== userId) return null;
	const existing = await pendingOrgSetupFor(userId, sub.id);
	if (existing) return existing;
	const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
	const customer = typeof sub.customer === "string" ? null : sub.customer;
	const name = customer && !customer.deleted ? (customer.name ?? "") : "";
	await recordPendingOrgSetup({
		userId,
		subscriptionId: sub.id,
		customerId,
		name,
		slug: slugifyOrEmpty(name),
	});
	return pendingOrgSetupFor(userId, sub.id);
}

/**
 * The server's own answer to "how far has this paid create-a-team setup got?" (#5445), from the
 * subscription (Stripe) and the caller's setup record. Null when the subscription was not minted for
 * `userId`, or is linked to an organization `userId` is not an owner of — nothing of theirs to resume.
 *
 * The organization is the one the record names or the one carrying the server-stamped marker
 * (`findSetupOrg`, which does not depend on the owner member row and repairs a missing one), or the
 * one the subscription is already linked to.
 */
async function newOrgSetupStateFor(
	sub: Stripe.Subscription,
	userId: string,
): Promise<NewOrgSetupState | null> {
	const row = await setupRecordFor(sub, userId);
	if (!row) return null;
	const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
	const db = getServiceDb();

	const linkedTo = sub.metadata?.organization_id ?? null;
	let org = await findSetupOrg(row, userId);
	if (linkedTo && org?.id !== linkedTo) {
		const [owned] = await db
			.select({ id: organization.id, slug: organization.slug })
			.from(member)
			.innerJoin(organization, eq(member.organizationId, organization.id))
			.where(
				and(
					eq(member.organizationId, linkedTo),
					eq(member.userId, userId),
					eq(member.role, "owner"),
				),
			)
			.limit(1);
		if (!owned) return null;
		org = { id: owned.id, slug: owned.slug ?? "" };
	}

	// The setup closer runs before the lookup answers (ADR 0002 §5.6, §5.7): an open setup whose X
	// reads ended is closed, and one a lost response left linked in Stripe is adopted. The answer
	// below is about X and does not depend on it, so a closer that cannot read is logged, not thrown —
	// the setup stays open and the next reader tries again. When the closer may close it here, the
	// database's clock is read first: an alert the closer raises is dated by that clock, and the ended
	// report below must see that alert (`endedSetupFor`).
	const beforeClose =
		!row.closed_at && !row.linked_at && ENDED_SUBSCRIPTION_STATUSES.has(sub.status) ? await databaseNow(row.id) : null;
	await settleOpenSetupQuietly(row, sub, org?.id ?? null);

	let declared = false;
	if (org) {
		const [billing] = await db
			.select({
				payerCapacity: organizationBilling.payerCapacity,
				authorityAttestation: organizationBilling.authorityAttestation,
			})
			.from(organizationBilling)
			.where(eq(organizationBilling.organizationId, org.id))
			.limit(1);
		declared =
			!!billing?.payerCapacity &&
			(billing.payerCapacity !== "organization" || !!billing.authorityAttestation);
		// A declaration that landed but whose stamp did not (a lost response) is recorded now, so the
		// setup stops being reported as unfinished.
		if (declared && !row.declared_at && linkedTo === org.id) {
			await markPendingOrgSetupDeclared(userId, org.id, sub.id);
		}
	}
	// A setup an open payment hold names is reported WITH that hold, and with no payment link (§5.6,
	// C84): the hold may be voiding that invoice, or refunding a payment of it. The lookup does not take
	// the user's lease (§4.4 names its holders), so a hold can open between the first read and the
	// plan-state read — the purchase's E0, the sweeper, the link's refusal. When the first read found
	// none, holds are read AGAIN after the plan state, and a hold seen then is reported exactly as one
	// seen first (#6069): "a held setup is never reported as resumable" (§5.6). A hold that opens after
	// the second read was not open when the plan state, and its payment link, were read.
	const heldBefore = await openPaymentHoldOn(sub.id);
	const report = await readNewOrgPlanState(sub);
	const hold = heldBefore ?? (await openPaymentHoldOn(sub.id));
	// A setup is never offered for payment beside another live plan (ADR 0002 §5.6, C120): an X whose
	// first payment failed or was never made (`action_needed`, the only state with a payment link), and
	// whose team's row names another live plan Y (`namesOtherLivePlan`, the link's own predicate), could
	// only be linked into a refusal under a `needs_operator` hold. So the lookup reports it as not payable
	// here, with no payment link; left unpaid, Stripe ends it. `processing` (the payment succeeded),
	// `confirming` (in flight) and `unconfirmed` (the read failed) are not: in none of them is "it closes
	// on its own" known to be true. Those, and a paid X, are left to the link, whose refusal opens that
	// hold and alerts (C80).
	const teamRow = !hold && org && sub.status === "incomplete" && report.planState === "action_needed" ? await getOrgBilling(org.id) : null;
	const besideLivePlan = namesOtherLivePlan(teamRow, sub.id)
		? { clause: teamRow?.status === "past_due" ? NOT_PAYABLE_BESIDE_UNPAID_PLAN : NOT_PAYABLE_BESIDE_LIVE_PLAN }
		: null;
	return {
		subscriptionId: sub.id,
		customerId,
		paid: PAID_SUBSCRIPTION_STATUSES.has(sub.status),
		...report,
		...(hold || besideLivePlan ? { paymentUrl: null } : {}),
		hold: hold && hold.state !== "released" ? { state: hold.state, notice: await heldNotice(hold, userId) } : null,
		besideLivePlan,
		ended:
			hold && hold.state !== "released"
				? null
				: await endedSetupFor({ sub, userId, row, linked: !!linkedTo, beforeClose, planState: report.planState, teamExists: org !== null }),
		org,
		linked: !!linkedTo,
		declared,
		name: row.intended_name,
		slug: org?.slug || row.intended_slug,
		billing: row.billing ?? null,
		currency: sub.currency,
	};
}

/**
 * What a resume lookup reports about an ENDED X with no open hold (§5.6 "The lookup reports an ended
 * setup"): exactly the sentence the link would refuse it with (`refuseEndedLink`), so the sheet can stop
 * before the link. Call it only when no open hold names X: the link reads holds first, and so does the
 * lookup. Null:
 *   - for an X that has not ended. A `paused` one, or one of a status Stripe may add, is linked by the
 *     link, so the test is the link's own (`ENDED_SUBSCRIPTION_STATUSES`), never `planState`;
 *   - for a setup already LINKED: X's metadata names an organization (`linked`), or the setup record
 *     carries `linked_at`. The sheet does not call the link for a setup the server reports linked to its
 *     org, so it must not stop there either; a linked X that ended later is a plan that ran, not a
 *     checkout that was closed.
 *
 * For an `unconfirmed` read it raises the link's alert through `alertEndedUnconfirmed`, under the link's
 * dedupe. The setup record is read again for it, because the closer the lookup ran just before may have
 * closed it. When it did, the dedupe counts from `beforeClose`, the database's clock read before the
 * closer ran, rather than from `closed_at`, which the closer stamps with this server's clock: an alert
 * the closer raised is dated by the database, and must silence this one whatever the two clocks say.
 * A `refunded` read stamps the released hold's `notice_last_sent_at` (§4.1: the sentence is that hold's
 * clause). It writes nothing else.
 */
async function endedSetupFor(input: {
	sub: Stripe.Subscription;
	userId: string;
	/** The setup record as the lookup read it, before the closer ran. */
	row: PendingOrgSetupRow;
	linked: boolean;
	beforeClose: Date | null;
	planState: NewOrgPlanState;
	teamExists: boolean;
}): Promise<{ clause: string } | null> {
	const { sub } = input;
	if (!ENDED_SUBSCRIPTION_STATUSES.has(sub.status)) return null;
	const record = await pendingOrgSetupFor(input.userId, sub.id);
	if (input.linked || input.row.linked_at || record?.linked_at) return null;
	const released = await latestReleasedHoldOn(sub.id);
	const read = endedSetupRead(released?.release_reason ?? null, input.planState);
	const closedNow = !input.row.closed_at && !!record?.closed_at;
	const alerted =
		read === "unconfirmed" &&
		(await alertEndedUnconfirmed(sub, record, "resume", closedNow ? input.beforeClose : null));
	if (read === "refunded" && released) await stampCarriedClauses([released.id]);
	return { clause: endedSetupClause(read, { alerted, teamExists: input.teamExists }) };
}

/**
 * The database's clock now, read through the setup record `setupId` (a row that exists), or null when
 * the row is gone. What `alert_deliveries.created_at` is stamped by.
 */
async function databaseNow(setupId: string): Promise<Date | null> {
	const [hit] = await getServiceDb()
		.select({ now: sql<Date>`now()`.mapWith((v: string | Date) => new Date(v)) })
		.from(pendingOrgSetups)
		.where(eq(pendingOrgSetups.id, setupId))
		.limit(1);
	return hit?.now ?? null;
}

/**
 * What a resume lookup or the link tells `userId` about the open hold on their setup: the hold's clause
 * (§5.5) when the hold is theirs, which stamps its `notice_last_sent_at` (`stampCarriedClauses`), else
 * the generic one — another payer's hold is never described (S4's warning), and is not stamped.
 */
async function heldNotice(hold: PaymentHoldRow, userId: string): Promise<string> {
	const clause = hold.payer_key === userId ? holdClause(hold, { refusing: true }) : null;
	if (!clause) return NOT_CONFIRMED_CLOSED;
	await stampCarriedClauses([hold.id]);
	return clause;
}

/**
 * Runs the setup closer for a lookup, which must answer whether or not it could: a failure is logged
 * and the setup stays open for the next reader (the guard, which does fail closed, or another lookup).
 */
async function settleOpenSetupQuietly(
	row: PendingOrgSetupRow,
	sub: Stripe.Subscription,
	orgId: string | null,
): Promise<void> {
	if (row.closed_at || row.linked_at) return;
	try {
		await settleOpenSetup(row, { sub, orgId });
	} catch (e) {
		log.error(`[billing] setup closer could not check ${row.subscription_id}`, { err: e, subscription_id: row.subscription_id });
	}
}

/**
 * Where a paid create-a-team setup stands, read from Stripe and the caller's setup record (#5445). The
 * sheet asks this before every run of the post-payment steps, so the browser's copy of the setup is
 * only a hint: an organization created by a request whose response was lost is FOUND here and reused,
 * never created a second time.
 *
 * Returns null — never throws — when the subscription is not the caller's, so a stale or tampered
 * browser record cannot learn anything about someone else's subscription.
 */
export async function resolveNewOrgSetup(input: {
	subscriptionId: string;
	customerId: string;
}): Promise<NewOrgSetupState | null> {
	const actor = await currentActor();
	requireHostedBilling();
	let sub: Stripe.Subscription;
	try {
		sub = await getStripe().subscriptions.retrieve(input.subscriptionId, {
			expand: ["customer"],
		});
	} catch (e) {
		// A missing subscription is an answer ("not yours"); anything else is an outage the caller
		// must see as a failure, not as "there is nothing to resume".
		if (isStripeResourceMissing(e)) return null;
		throw e;
	}
	if (sub.metadata?.created_by !== actor.userId) return null;
	const subCustomerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
	if (subCustomerId !== input.customerId) return null;
	const state = await newOrgSetupStateFor(sub, actor.userId);
	return state ? localizeSetupState(state) : null;
}

/** How many setup records `findUnfinishedNewOrgSetup` reads per page. */
const UNFINISHED_PAGE = 10;

/**
 * The caller's paid create-a-team setup that never finished, found WITHOUT any browser record (#5445):
 * a closed tab, cleared site data, a crash a second after the charge. Without this the sheet offered a
 * new purchase to a customer already charged.
 *
 * Read from the caller's setup records (`declared_at IS NULL`, newest first, page by page), each checked
 * against Stripe by id — a direct read, so a subscription paid a second ago is found. A record is dropped
 * on the way only when Stripe says its subscription expired and its first payment never happened
 * (`forgetPendingOrgSetup`'s guard, on `readFirstPayment`'s verdict); one that
 * was cancelled, or that Stripe cannot find, is skipped and KEPT — a cancelled subscription may have
 * been paid first, and a missing one is not proof of anything. An expired one whose payments cannot be
 * read is skipped and kept as well (#5463): that one record could not be checked, which is no reason to
 * fail the whole lookup.
 *
 * The pages are KEYSET pages (after the last row's `created_at`, `id`), not OFFSET pages (#5463):
 * dropping a record shifted every later row back by one, so an OFFSET window skipped the row that
 * moved into the part already read.
 *
 * Subscriptions minted before the record existed have none. For those this falls back to Stripe's
 * search API (which indexes with a delay, irrelevant for a subscription that old) and backfills a
 * record for the newest PAID one that is linked to no organization. That covers a legacy charge whose
 * organization was never created or never linked. It does NOT cover a legacy organization that was
 * created but not linked: nothing marks it, so recovery creates a new one — the old organization is
 * left as it was, and when the derived slug collides with it the sheet asks for a new URL.
 */
export async function findUnfinishedNewOrgSetup(): Promise<NewOrgSetupState | null> {
	const actor = await currentActor();
	// A deployment without Stripe never took a payment, so there is nothing to finish — an answer,
	// not a failure (the sheet reports a failure as "couldn't check").
	if (!isStripeConfigured()) return null;
	const stripe = getStripe();
	// Read page by page until a live one is found or the records run out, so records that are dead for
	// good (a subscription cancelled after payment, or one Stripe cannot find — both kept) never fill
	// the window and hide an older unfinished paid one behind them.
	const seen = new Set<string>();
	let after: UnfinishedSetupCursor | undefined;
	for (;;) {
		const page = await unfinishedPendingOrgSetups(actor.userId, UNFINISHED_PAGE, after);
		for (const row of page.rows) {
			seen.add(row.subscription_id);
			let sub: Stripe.Subscription;
			try {
				sub = await stripe.subscriptions.retrieve(row.subscription_id, { expand: ["customer"] });
			} catch (e) {
				if (!isStripeResourceMissing(e)) throw e;
				continue;
			}
			if (!PAID_SUBSCRIPTION_STATUSES.has(sub.status)) {
				if (sub.status === "incomplete_expired") {
					let firstPayment: FirstPayment;
					try {
						firstPayment = await readFirstPayment(sub);
					} catch {
						continue;
					}
					await forgetPendingOrgSetup(actor.userId, sub, firstPayment);
				}
				// A record still there — it has an organization, or its payment is not proven unmoved, or it
				// was cancelled — is CLOSED once it reads ended (#5714), so it no longer blocks that
				// organization's plan purchases; it used to be skipped and kept open for good. One the line
				// above deleted matches nothing in the closer's compare-and-set, so nothing is logged twice.
				if (ENDED_SUBSCRIPTION_STATUSES.has(sub.status)) {
					await settleOpenSetupQuietly(row, sub, row.created_org_id);
				}
				continue;
			}
			const state = await newOrgSetupStateFor(sub, actor.userId);
			if (state && !(state.linked && state.declared)) return localizeSetupState(state);
		}
		if (!page.next) break;
		after = page.next;
	}
	const found = await stripe.subscriptions.search({
		query: `metadata['created_by']:'${actor.userId}'`,
		limit: 20,
		expand: ["data.customer"],
	});
	const newestFirst = [...found.data].sort((a, b) => b.created - a.created);
	for (const sub of newestFirst) {
		if (!PAID_SUBSCRIPTION_STATUSES.has(sub.status)) continue;
		if (sub.metadata?.organization_id || seen.has(sub.id)) continue;
		const state = await newOrgSetupStateFor(sub, actor.userId);
		if (state) return localizeSetupState(state);
	}
	return null;
}

/** True for Stripe's "No such subscription" error — the id names nothing. */
function isStripeResourceMissing(e: unknown): boolean {
	return (
		typeof e === "object" &&
		e !== null &&
		Reflect.get(e, "code") === "resource_missing"
	);
}

/**
 * Sets (or clears) a tax id on a standalone new-org customer — the create-org sheet's
 * inline "Tax ID (optional)" field, collected at the payment step before the org exists.
 * Verifies the customer was minted by this actor (created_by metadata, the same guard as
 * linkSubscriptionToNewOrg) so one user can't write tax ids onto another's customer.
 * Replaces any prior tax ids (one per customer in our UI).
 */
export async function attachTaxIdToCustomer(input: {
	customerId: string;
	type: TaxIdType;
	value: string;
}): Promise<{ ok: true }> {
	const actor = await currentActor();
	requireHostedBilling();

	const stripe = getStripe();
	const customer = await stripe.customers.retrieve(input.customerId);
	if (customer.deleted || customer.metadata?.created_by !== actor.userId) {
		throw new Error("Not allowed to set a tax id on this customer.");
	}
	// The tax-ID rule (#7324), judged on the country on the customer — the one the create-a-team sheet
	// wrote with `setCustomerBillingAddress` before this. No org exists yet, so there is no declared VAT
	// status to read; no country refuses an `eu_vat` (fail-closed).
	const verdict = taxIdRefusal({
		type: input.type,
		value: input.value,
		country: customer.address?.country ?? null,
		vatIdStatus: null,
		vatRegistered: sellerVatRegistered(),
	});
	if (!verdict.ok) throw new Error(verdict.message);

	const existing = await stripe.customers.listTaxIds(input.customerId, {
		limit: 5,
	});
	for (const t of existing.data) {
		await stripe.customers.deleteTaxId(input.customerId, t.id);
	}
	if (verdict.value) {
		await stripe.customers.createTaxId(input.customerId, {
			type: input.type,
			value: verdict.value,
		});
	}
	return { ok: true };
}

/**
 * Billing name + address on a standalone new-org customer (mirrors attachTaxIdToCustomer)
 * — the create-org sheet's Full Name / Country / Address line, collected before the org
 * exists. Guarded by the customer's `created_by` so it can't write onto another's
 * customer. Once the org is linked, updateBillingAddress is the org-scoped equivalent.
 */
export async function setCustomerBillingAddress(input: {
	customerId: string;
	address: BillingAddressInput;
}): Promise<{ ok: true }> {
	const actor = await currentActor();
	requireHostedBilling();

	const stripe = getStripe();
	const customer = await stripe.customers.retrieve(input.customerId);
	if (customer.deleted || customer.metadata?.created_by !== actor.userId) {
		throw new Error("Not allowed to set an address on this customer.");
	}
	await stripe.customers.update(input.customerId, {
		name: input.address.name,
		address: {
			line1: input.address.line1,
			line2: input.address.line2,
			city: input.address.city,
			state: input.address.state,
			postal_code: input.address.postalCode,
			country: input.address.country,
		},
	});
	return { ok: true };
}

/** A one-time credit-pack payment awaiting confirmation, for the embedded Payment Element. */
export interface CreditPackIntent {
	clientSecret: string;
	/** The Stripe invoice raised for this purchase (yields a compliant PDF). */
	invoiceId: string;
	/** The finalised invoice's net, VAT and total (lib/billing/checkout-quote.ts); null without totals. */
	quote: CheckoutQuote | null;
}

/**
 * Raises a one-time **invoice** for an AI credit pack (a top-up beyond the plan's
 * included usage) so every purchase yields a compliant, numbered PDF. Flow: add an
 * invoice item → create + finalize a `charge_automatically` invoice → return its
 * PaymentIntent client secret. The embedded <PaymentForm mode="payment"> confirms it
 * inline (unchanged — confirmPayment works the same for an invoice's PI); the webhook's
 * `invoice.payment_succeeded` branch grants the credits (idempotent on the invoice id)
 * and emails the receipt with the PDF attached. Owner-gated; org-scoped; hosted only;
 * PAID-tier only — packs top up a plan, they don't replace one (the free tier upgrades
 * instead; mirrors the client's upgrade-first panel).
 */
export async function createCreditPackIntent(
	packId: string,
	opts?: CreditPackIntentOpts,
): Promise<CreditPackIntent | { error: string }> {
	try {
		return await openCreditPackIntent(packId, opts);
	} catch (err) {
		// As `createAiSubscriptionIntent`: an unconfirmed currency is the buyer's sentence, not a throw.
		if (err instanceof CurrencyLockUnreadableError) return intentRefusal(err.message);
		throw err;
	}
}

/** `createCreditPackIntent`'s options. */
interface CreditPackIntentOpts {
	/** A consumer's immediate-start request and acknowledgement — required of a consumer, before the invoice. */
	immediateStart?: ImmediateStartConsent;
}

/** The body of `createCreditPackIntent`; a currency-lock refusal it throws becomes the typed result. */
async function openCreditPackIntent(packId: string, opts?: CreditPackIntentOpts): Promise<CreditPackIntent> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	// Stripe-direct card checkout is off until the NRA e-shop registration exists (direct-card.ts).
	assertDirectCardCheckoutEnabled();
	if (actor.orgId === actor.userId) {
		throw new Error("Create an organization before buying AI credits.");
	}
	const tier = await resolveAiTier(actor.orgId);
	if (tier === "ai_free") {
		throw new Error(
			"Credit packs are available on paid AI plans — upgrade to AI Plus or AI Max first.",
		);
	}
	const pack = creditPack(packId);
	if (!pack) throw new Error("Unknown credit pack.");
	// The pack is invoiced in the organization's billing currency: its live subscription's (a pack needs
	// a paid AI plan, and we keep one-off charges in the subscription's currency so the organization's
	// billing stays in one; Stripe itself would invoice another), else the declared billing country's —
	// EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere (lib/billing/sale-currency.ts). An unreadable lock refuses.
	const packRow = await getOrgBilling(actor.orgId);
	const currency = await orgSaleCurrency(packRow, packRow?.billingCountry);
	const amountMinor = packAmountMinor(pack, currency);
	await gatePaidConversion(actor, { amountMinor, currency });

	const customerId = await ensureCustomer(actor.orgId, actor.userId);
	const stripe = getStripe();
	// The payer's address on the customer before the invoice is finalised (#7324).
	const order = await preparePaidOrder({
		orgId: actor.orgId,
		userId: actor.userId,
		customerId,
		stripe,
	});
	// A consumer's immediate-start request and acknowledgement, before the invoice exists (immediate-start.ts).
	const performance = requireOrderPerformance(order.capacity, opts?.immediateStart);
	// Metadata identifies the purchase on the invoice.payment_succeeded event.
	const metadata = {
		organization_id: actor.orgId,
		user_id: actor.userId,
		product_type: "ai_credits",
		credits: String(pack.credits),
	};

	const description = `${pack.credits.toLocaleString("en-US")} AI credits`;
	// Create the draft first, in the decided currency (always explicit — the account's default currency
	// is EUR, so an omitted one would be guessed), then attach the line item directly to it. In the current API version a manual invoice
	// no longer auto-pulls pending items, so `invoice: draft.id` is required.
	// auto_advance:false keeps the invoice `open` (no auto-charge even with a default
	// card) so the customer always confirms via the embedded form.
	const draft = await stripe.invoices.create({
		customer: customerId,
		currency,
		collection_method: "charge_automatically",
		auto_advance: false,
		description,
		metadata,
		// Card only at launch (lib/billing/card-checkout.ts): the invoice's PaymentIntent offers nothing else.
		payment_settings: cardOnlyInvoicePaymentSettings(),
		// Stripe Tax on the pack's invoice, as on every subscription invoice (lib/billing/stripe-tax.ts).
		...invoiceTaxParams(),
	});
	if (!draft.id) throw new Error("Stripe did not return an invoice id.");
	await stripe.invoiceItems.create({
		customer: customerId,
		invoice: draft.id,
		amount: amountMinor,
		currency,
		description,
		metadata,
		// The pack amount excludes tax for every buyer; Stripe Tax adds VAT on top where it is due.
		...creditPackLineTaxParams(currency),
	});
	const invoice = await stripe.invoices.finalizeInvoice(draft.id, {
		expand: ["confirmation_secret"],
	});
	const clientSecret = invoice.confirmation_secret?.client_secret;
	if (!clientSecret) {
		throw new Error("Stripe did not return a payment client secret for the invoice.");
	}
	const invoiceId = invoice.id ?? draft.id;
	await recordOrderOrCancel(
		order,
		{
			productId: `ai_credits:${pack.id}`,
			totalMinorUnits: invoice.total,
			currency: invoice.currency,
			periodDays: 0,
			renewsAutomatically: false,
		},
		performance,
		() => stripe.invoices.voidInvoice(invoiceId),
	);
	return { clientSecret, invoiceId, quote: quoteFromInvoice(invoice, null) };
}

// ── Payment methods (embedded card management) ──────────────────────────────

/**
 * Creates a SetupIntent to add/save a card via the embedded Payment Element.
 *
 * NOT recorded in the Activity log when allowed (#6733): this only prepares the form, and nothing
 * about the account has changed until the card is confirmed. `authorize()` recorded the allow, so
 * opening and closing the dialog read "updated billing". The save itself is recorded by
 * {@link confirmCardSaved}, once Stripe says the SetupIntent succeeded. A DENIED attempt is still
 * recorded here (`authorizeDeferred`).
 */
export async function createSetupIntent(): Promise<{ clientSecret: string }> {
	const actor = await authorizeDeferred("manage_billing", { type: "billing" });
	requireHostedBilling();
	if (actor.orgId === actor.userId) {
		throw new ActionRefusal("conflict", sentence("createOrgBeforeCard"));
	}
	const customerId = await ensureCustomer(actor.orgId, actor.userId);
	const si = await getStripe().setupIntents.create({
		customer: customerId,
		usage: "off_session",
		payment_method_types: ["card"],
		// Require the billing address WITH the card, rather than hoping one is set elsewhere.
		//
		// A card saved with no address is not a usable default: Stripe Tax cannot determine the place
		// of supply, so the first invoice it backs either fails or is raised with the wrong tax — and
		// the customer discovers that at renewal, off-session, with nobody watching. Collecting it at
		// the moment the card is entered is also the only point where the user is present to type it.
		payment_method_options: {
			card: { request_three_d_secure: "automatic" },
		},
	});
	if (!si.client_secret) {
		throw new Error("Stripe did not return a setup client secret.");
	}
	return { clientSecret: si.client_secret };
}

/** The ledger `type` under which a saved card's SetupIntent is claimed (see {@link confirmCardSaved}). */
const SETUP_INTENT_RECORDED = "setup_intent.recorded";

/**
 * Records that a card was saved: the add-card form's SetupIntent was confirmed (#6733).
 *
 * The card is confirmed in the browser (Stripe's iframe), so nothing on the server sees the save
 * happen. This is that sighting, and it is checked against Stripe rather than taken on the
 * client's word: the SetupIntent must belong to THIS org's customer and must have `succeeded`. A
 * foreign or unconfirmed id records nothing and is refused. It writes nothing to Stripe.
 */
export async function confirmCardSaved(setupIntentId: string): Promise<{ ok: true }> {
	const actor = await authorizeDeferred("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) throw new ActionRefusal("conflict", sentence("noBillingAccount"));
	// An id Stripe does not know answers exactly as another org's does, so the reply cannot tell a
	// caller whether some SetupIntent exists on the account.
	const si = await getStripe()
		.setupIntents.retrieve(setupIntentId)
		.catch(() => null);
	const ownerId = typeof si?.customer === "string" ? si.customer : (si?.customer?.id ?? null);
	if (ownerId !== billing.stripeCustomerId) {
		throw new ActionRefusal("not-found", sentence("cardSetupNotFound"));
	}
	if (si?.status !== "succeeded") {
		throw new ActionRefusal("conflict", sentence("cardNotSavedYet"));
	}
	// Once per SetupIntent. Both the inline confirm and the 3-D Secure redirect landing call this, and
	// either can repeat (a reload of the landing URL, a retried request), so the SetupIntent id is
	// claimed in the Stripe exactly-once ledger the webhook already uses (`stripe_webhook_event`, PK
	// insert). A `seti_…` id cannot collide with an `evt_…` one. A second claim records nothing.
	const claim = await claimWebhookEvent("stripe", setupIntentId, SETUP_INTENT_RECORDED);
	if (!claim.claimed) return { ok: true };
	// Recorded under its own name so the feed can say what happened; emitted as `manage_billing`, so
	// an org's alert rule on billing changes still fires on a card being added.
	recordAllowed(actor, "manage_billing", { type: "billing" }, { recordAs: "add_payment_method" });
	await markWebhookEventDone("stripe", setupIntentId);
	return { ok: true };
}

/**
 * Sets the org's backup-card order (for dunning failover) — the given ids become the
 * ordered backups; every other card is cleared. Owner-gated; org-scoped.
 */
export async function setBackupCards(
	orderedPmIds: string[],
): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) throw new ActionRefusal("conflict", sentence("noBillingAccount"));
	await setBackupOrder(billing.stripeCustomerId, orderedPmIds);
	return { ok: true };
}

/** Makes a saved card the default for invoices + the active subscription. */
export async function setDefaultPaymentMethod(
	pmId: string,
): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) throw new ActionRefusal("conflict", sentence("noBillingAccount"));

	const stripe = getStripe();
	// A default payment method is what future off-session charges run on, so promoting one is the
	// point at which the account's OWN preconditions must hold — not the moment a charge is later
	// attempted with nobody present to fix anything.
	//
	// Two, and both are about the same thing: a renewal that cannot be justified. Without current
	// acceptance there is no agreement covering the charge; without a billing address Stripe Tax has
	// no place of supply, so the invoice is raised with the wrong tax or not at all. Verified against
	// the card ITSELF, not only the customer record — a card carrying its own billing address is a
	// perfectly good source, and requiring the customer-level one as well would refuse a setup that
	// is actually complete.
	if (!(await hasAcceptedCurrentDocuments(actor.userId))) {
		throw new ActionRefusal("conflict", sentence("defaultCardNeedsTerms"));
	}
	const pmForDefault = await stripe.paymentMethods.retrieve(pmId);
	const pmOwner =
		typeof pmForDefault.customer === "string"
			? pmForDefault.customer
			: (pmForDefault.customer?.id ?? null);
	if (pmOwner !== billing.stripeCustomerId) {
		// Same check detachPaymentMethod makes, and for the same reason: without it one org could
		// promote another org's card by id.
		throw new ActionRefusal("not-found", sentence("paymentMethodNotFound"));
	}
	const cardCountry = pmForDefault.billing_details?.address?.country ?? null;
	if (!cardCountry && !billing.billingCountry) {
		throw new ActionRefusal("conflict", sentence("defaultCardNeedsAddress"));
	}
	await stripe.customers.update(billing.stripeCustomerId, {
		invoice_settings: { default_payment_method: pmId },
	});
	if (billing.stripeSubscriptionId) {
		await stripe.subscriptions.update(billing.stripeSubscriptionId, {
			default_payment_method: pmId,
		});
	}
	return { ok: true };
}

/** Removes a saved card (after verifying it belongs to the active org's customer). */
export async function detachPaymentMethod(pmId: string): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) throw new ActionRefusal("conflict", sentence("noBillingAccount"));

	const stripe = getStripe();
	const pm = await stripe.paymentMethods.retrieve(pmId);
	const ownerId =
		typeof pm.customer === "string" ? pm.customer : (pm.customer?.id ?? null);
	if (ownerId !== billing.stripeCustomerId) {
		throw new ActionRefusal("not-found", sentence("paymentMethodNotFound"));
	}
	await stripe.paymentMethods.detach(pmId);
	return { ok: true };
}

// ── Subscription management (embedded — replaces the Customer Portal) ────────

/** Loads the active org's subscription, or throws if there isn't one. */
async function requireSubscriptionId(orgId: string): Promise<string> {
	const billing = await getOrgBilling(orgId);
	if (!billing?.stripeSubscriptionId) {
		throw new ActionRefusal("conflict", sentence("noActiveSubscription"));
	}
	return billing.stripeSubscriptionId;
}

/** Schedules cancellation at the end of the current paid period. */
export async function cancelSubscription(): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const subId = await requireSubscriptionId(actor.orgId);
	await getStripe().subscriptions.update(subId, { cancel_at_period_end: true });
	forgetSubscription(subId); // the plan card reads its own write back, not the cached state
	return { ok: true };
}

/** Un-schedules a pending cancellation. */
export async function resumeSubscription(): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const subId = await requireSubscriptionId(actor.orgId);
	await getStripe().subscriptions.update(subId, { cancel_at_period_end: false });
	forgetSubscription(subId); // the plan card reads its own write back, not the cached state
	return { ok: true };
}

/** The order of the paid plans: a move to a higher rank raises the bill. */
const STRIPE_PLAN_RANK: { readonly [P in PaidPlan]: number } = { pro: 1, enterprise: 2 };

/**
 * Whether moving a Stripe plan subscription from `current` to `next` raises the bill. An unrecognised
 * current price (null) ranks below every plan, so in trial it is treated as an upgrade and refused
 * rather than given away. Seats are not part of a Stripe plan change (this action sends no quantity);
 * they follow membership through `syncOrgSeats` (lib/billing/seats.ts).
 */
function isStripePlanUpgrade(current: PaidPlan | null, next: PaidPlan): boolean {
	return STRIPE_PLAN_RANK[next] > (current ? STRIPE_PLAN_RANK[current] : 0);
}

/**
 * The refusal for an upgrade on a Stripe subscription still in trial. Stripe's trials are the 30-day
 * Pro trial (no gift rides on Stripe; a kept-Pro gift is Paddle's, app/server/actions/checkout.ts), so
 * the copy says "trial". The date is the subscription's `trial_end`, in UTC.
 */
function stripeTrialUpgradeRefusalMessage(trialEnd: number | null, locale: Locale): string {
	if (!trialEnd) return sentenceIn("trialUpgradeAfter", locale);
	const date = formatDate(new Date(trialEnd * 1000), "date", "UTC", dateLocaleFor(locale));
	return sentenceIn("trialUpgradeAfterDate", locale, { date });
}

/**
 * Switches the active subscription to a different paid plan. Outside a trial the change is prorated
 * (`create_prorations`). While the Stripe subscription is `trialing` (read from Stripe, not our row),
 * an upgrade is refused with the trial's end date — it would otherwise be served free for the rest of
 * the trial — and any other change is made with `proration_behavior: "none"`, so the trial stays free
 * and the first invoice after it is at the new plan. The same rule as Paddle's
 * (lib/billing/paddle/subscriptions.ts).
 */
export async function changeSubscriptionPlan(
	plan: PaidPlan,
	/** The quote of the price the page showed for `plan`; see `bindQuote`. Required: a missing one is refused. */
	priceQuote: QuoteBinding,
): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	// A plan change is a paid conversion: it raises a prorated charge, and it is the path a user
	// takes OUT of a trial. Exempting it because "they already pay" is how the gate would come to
	// cover only the first purchase.
	await gatePaidConversion(actor);
	// The sale, resolved ONCE and bound to what the page showed, before the subscription is changed:
	// the seat and meter swap below both come from it.
	const sale = await resolvePlanSale(plan);
	bindQuote(priceQuote, sale);
	const subId = await requireSubscriptionId(actor.orgId);
	const stripe = getStripe();
	const sub = await stripe.subscriptions.retrieve(subId);

	// Distinguish the flat plan item from the metered runner-minutes item so a plan
	// change swaps both (their graduated included tiers differ per plan).
	const meterIds = configuredMeterPriceIds();
	let flatItemId: string | undefined;
	let meterItemId: string | undefined;
	for (const it of sub.items.data) {
		if (!isMeterPrice(it.price, meterIds)) flatItemId = it.id;
		// Two meter lines is not a shape the platform creates; swapping one would leave the other billing on
		// its old price, so the change is refused rather than half made.
		else if (meterItemId) throw new Error("Subscription has more than one runner-minutes line item.");
		else meterItemId = it.id;
	}
	if (!flatItemId) throw new Error("Subscription has no plan line item.");
	const trialing = sub.status === "trialing";
	if (trialing) {
		// The plan the subscription grants now, resolved as the webhook resolves it (metadata.plan, then
		// the price map) so a custom-priced Enterprise line still reads as Enterprise.
		const granted = planFromSubscription(sub, sub.items.data.find((it) => it.id === flatItemId)?.price);
		const currentPlan = granted === "pro" || granted === "enterprise" ? granted : null;
		if (isStripePlanUpgrade(currentPlan, plan)) {
			throw new ActionRefusal(
				"conflict",
				stripeTrialUpgradeRefusalMessage(sub.trial_end ?? null, await requestLocale()),
			);
		}
	}

	const items: Stripe.SubscriptionUpdateParams.Item[] = [{ id: flatItemId, price: sale.seat }];
	const meter = sale.meter;
	if (meter && meterItemId) items.push({ id: meterItemId, price: meter });
	else if (meter) items.push({ price: meter });
	else if (meterItemId) items.push({ id: meterItemId, deleted: true });

	await stripe.subscriptions.update(subId, {
		items,
		proration_behavior: trialing ? "none" : "create_prorations",
	});
	forgetSubscription(subId); // the plan card reads its own write back, not the cached state
	return { ok: true };
}

// ── The billing page's writes, through the mutation contract (ADR 0005 D4, #6127) ───────────────
// Each wraps the action above in `defineAction`, so the page gets an `ActionResult` it can route
// by kind — a refusal it can act on (no subscription, card not found, Terms not accepted) comes
// back as its own sentence and anything else as an error with a reference, never a raw message.
// The throwing functions above stay: other server code (consumer rights, the tests) calls them.

const noInput = z.object({});
const cardInput = z.object({ pmId: z.string().min(1).max(255) });
const backupsInput = z.object({ pmIds: z.array(z.string().min(1).max(255)).max(20) });

/** {@link createSetupIntent} through the mutation contract: opens the add-card form. */
export async function startAddCard(
	raw: z.input<typeof noInput>,
): Promise<ActionResult<{ clientSecret: string }>> {
	return defineAction({ input: noInput, run: () => createSetupIntent() })(raw);
}

/** A Stripe SetupIntent id, as Stripe mints them. */
const setupIntentInput = z.object({ setupIntentId: z.string().regex(/^seti_[A-Za-z0-9]+$/).max(255) });

/** {@link confirmCardSaved} through the mutation contract: records a confirmed card save. */
export async function recordCardSaved(
	raw: z.input<typeof setupIntentInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({ input: setupIntentInput, run: ({ input }) => confirmCardSaved(input.setupIntentId) })(raw);
}

/** {@link setDefaultPaymentMethod} through the mutation contract. */
export async function makeDefaultCard(
	raw: z.input<typeof cardInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({ input: cardInput, run: ({ input }) => setDefaultPaymentMethod(input.pmId) })(raw);
}

/** {@link setBackupCards} through the mutation contract. */
export async function saveBackupCards(
	raw: z.input<typeof backupsInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({ input: backupsInput, run: ({ input }) => setBackupCards(input.pmIds) })(raw);
}

/** {@link detachPaymentMethod} through the mutation contract. */
export async function removeCard(
	raw: z.input<typeof cardInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({ input: cardInput, run: ({ input }) => detachPaymentMethod(input.pmId) })(raw);
}

/** {@link cancelSubscription} through the mutation contract (only ever reached from the dialog). */
export async function cancelPlan(
	raw: z.input<typeof noInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({ input: noInput, run: () => cancelSubscription() })(raw);
}

/** {@link resumeSubscription} through the mutation contract. */
export async function resumePlan(
	raw: z.input<typeof noInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({ input: noInput, run: () => resumeSubscription() })(raw);
}

// ── Billing details / VAT ───────────────────────────────────────────────────

/** The active org's billing contact + address + VAT id (for Stripe Tax). */
export interface BillingDetails {
	name: string;
	email: string;
	line1: string;
	line2: string;
	city: string;
	state: string;
	postalCode: string;
	country: string;
	taxId: string | null;
}

/** Reads the active org's billing details, or null if there's no customer yet. */
export async function getBillingDetails(): Promise<BillingDetails | null> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) return null;

	const stripe = getStripe();
	const customer = await stripe.customers.retrieve(billing.stripeCustomerId);
	if ("deleted" in customer) return null;
	const addr = customer.address;
	const taxIds = await stripe.customers.listTaxIds(billing.stripeCustomerId, {
		limit: 1,
	});
	return {
		name: customer.name ?? "",
		email: customer.email ?? "",
		line1: addr?.line1 ?? "",
		line2: addr?.line2 ?? "",
		city: addr?.city ?? "",
		state: addr?.state ?? "",
		postalCode: addr?.postal_code ?? "",
		country: addr?.country ?? "",
		taxId: taxIds.data[0]?.value ?? null,
	};
}

/** Billing contact + address (required for Stripe Tax to compute VAT). */
export interface BillingAddressInput {
	name: string;
	line1: string;
	line2?: string;
	city: string;
	state?: string;
	postalCode: string;
	/** ISO 3166-1 alpha-2 (e.g. "DE", "EE"). */
	country: string;
}

/** Saves the active org's billing name + address on its Stripe customer. */
export async function updateBillingAddress(
	input: BillingAddressInput,
): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) throw new Error(sentence("noBillingAccount"));

	await getStripe().customers.update(billing.stripeCustomerId, {
		name: input.name,
		address: {
			line1: input.line1,
			line2: input.line2,
			city: input.city,
			state: input.state,
			postal_code: input.postalCode,
			country: input.country,
		},
	});
	return { ok: true };
}

/**
 * Sets (or clears) the active org's tax id — one per customer for our UI.
 *
 * Judged by the tax-ID rule first (#7324, `taxIdRefusal`): no EU VAT number for a non-BG EU
 * organization while the seller is not VAT-registered, none at all for an organization that declared
 * "no VAT number", and an `eu_vat` only in the billing country's format. Read from the org's declared
 * facts, not from the customer, so the declaration and the tax ids cannot disagree.
 */
export async function saveTaxId(
	type: TaxIdType,
	value: string,
): Promise<{ ok: true }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) throw new Error(sentence("noBillingAccount"));
	const verdict = taxIdRefusal({
		type,
		value,
		country: billing.billingCountry ?? null,
		vatIdStatus: billing.vatIdStatus ?? null,
		vatRegistered: sellerVatRegistered(),
	});
	if (!verdict.ok) throw new Error(verdict.message);

	const stripe = getStripe();
	const existing = await stripe.customers.listTaxIds(billing.stripeCustomerId, {
		limit: 5,
	});
	for (const t of existing.data) {
		await stripe.customers.deleteTaxId(billing.stripeCustomerId, t.id);
	}
	if (verdict.value) {
		await stripe.customers.createTaxId(billing.stripeCustomerId, {
			type,
			value: verdict.value,
		});
	}
	return { ok: true };
}

/**
 * Opens the Stripe Customer Portal for the active org (manage/cancel the subscription,
 * update payment method). Requires an existing Stripe customer. Returns the URL.
 * Retained as a fallback alongside the embedded flow.
 */
export async function createBillingPortalSession(): Promise<{ url: string }> {
	const actor = await authorize("manage_billing", { type: "billing" });
	requireHostedBilling();

	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) {
		throw new Error(sentence("noBillingAccountSubscribeFirst"));
	}
	const session = await getStripe().billingPortal.sessions.create({
		customer: billing.stripeCustomerId,
		locale: stripeLocaleFor(await getLocale()),
		return_url: `${getStripeConfig().appUrl}/dashboard/settings/billing`,
	});
	return { url: session.url };
}
