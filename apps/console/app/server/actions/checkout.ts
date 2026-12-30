"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Provider-neutral purchase and subscription actions (Paddle Billing, L4). Each routes through the
// billing-provider seam (lib/billing/provider/select.ts): a NEW sale follows the instance's sales
// provider, an EXISTING subscription follows the org's own row (`providerForOrg`).
//
//   startCheckout          Paddle: creates the checkout TRANSACTION server-side (prices from config,
//                          custom_data naming the org) and returns only its id, which the browser opens
//                          in Paddle.js. Stripe: refuses unless direct card checkout is switched on
//                          (lib/billing/provider/direct-card.ts), then answers `{ provider: "stripe" }` and
//                          does nothing else — the caller continues with its embedded card flow (billing.ts).
//                          Keep Pro (Pro bought while a gift holds the plan, first charged at the gift's
//                          end) is sold on Paddle only; Stripe refuses it with a typed reason (#8013).
//   openBillingPortal      Paddle's customer portal, or Stripe's billing portal.
//   cancelSubscriptionPlan / resumeSubscriptionPlan / changeSubscriptionPlanTo
//                          the plan card's lifecycle writes, on whichever provider holds the subscription.
//   checkoutRail           which provider a new sale goes to, for a sheet that has no org yet.
//
// THE PRE-CHECKOUT CONSENTS ARE OURS AND COME FIRST, as on the Stripe path (O5): the purchase gate
// (`assertOrgPaidConversionAllowed`: current Terms accepted, payer capacity and country declared, the
// market open) runs before Paddle is asked for anything, and the `commerce_order` row — capacity,
// attestation, address snapshot, documents in force — is written before the transaction exists, so
// its id rides in custom_data. A transaction that cannot be created marks that order `cancelled`.

import { and, eq } from "drizzle-orm";
import { formatDate } from "@repo/format";
import { aiPlanUnitAmountCents, planUnitAmountCents } from "@repo/plan-catalog";
import { z } from "zod";
import {
	cancelSubscription,
	changeSubscriptionPlan,
	createBillingPortalSession,
	resumeSubscription,
} from "@/app/server/actions/billing";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { authorize, authorizeInOrg, currentActor } from "@/lib/authz/guard";
import { creditPack } from "@/lib/billing/ai-credits";
import { resolveAiTier } from "@/lib/billing/ai-plan";
import type { PaidAiTier } from "@/lib/billing/config";
import { assertOrgPaidConversionAllowed, PaidConversionNotAllowedError } from "@/lib/billing/eligibility";
import { getPaddleConfig } from "@/lib/billing/paddle/config";
import { PaddleTrialUpgradeRefused } from "@/lib/billing/paddle/subscriptions";
import { NO_CONSUMER_PERFORMANCE } from "@/lib/billing/immediate-start";
import {
	attachPaddleTransaction,
	cancelUnopenedOrder,
	orderBillingAddressSchema,
	PaidOrderRefusedError,
	type PreparedOrder,
	prepareMorOrder,
	recordPaidOrder,
} from "@/lib/billing/paid-order";
import { DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE, directCardCheckoutStatus } from "@/lib/billing/provider/direct-card";
import { providerById, providerForOrg, salesProvider } from "@/lib/billing/provider/select";
import type {
	BillingProvider,
	BillingProviderId,
	PurchaseBuyer,
	PurchaseCustomerRefs,
	PurchaseItem,
} from "@/lib/billing/provider/types";
import { withPurchaseLock } from "@/lib/billing/purchase-lock";
import { getOrgBilling } from "@/lib/billing/queries";
import { SaleRefusedError } from "@/lib/billing/sale-prices";
import { countBillableSeats } from "@/lib/billing/seats";
import { isLiveSubscriptionStatus } from "@/lib/billing/subscription-status";
import { isLocalTrialRow } from "@/lib/billing/trial/local";
import { getServiceDb } from "@/lib/db";
import { giftHeldProEnd } from "@/lib/gifts/keep-pro";
import { type OrganizationBilling, organizationBilling, user } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import { sentence, sentenceIn } from "@/i18n/sentences";
import { requestLocale } from "@/lib/i18n/request-sentences";

// ── Inputs ──────────────────────────────────────────────────────────────────────────────────────

/** What a sheet may ask to buy. Only self-serve products; the price is never the client's. */
const checkoutItemInput = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("plan"), plan: z.literal("pro") }),
	z.object({ kind: z.literal("ai_tier"), tier: z.enum(["ai_plus", "ai_max"]) }),
	z.object({ kind: z.literal("credit_pack"), packId: z.string().min(1).max(16) }),
]);

const startCheckoutInput = z.object({
	item: checkoutItemInput,
	/**
	 * The org to buy FOR, when it is not the ambient one — the create-a-team sheet creates the org
	 * first (O2) from a page inside another org, as `startProTrial` and `declarePayer` take it.
	 */
	orgId: z.uuid().optional(),
	/** The billing address the sheet collected with the declaration (#7324). */
	billingAddress: orderBillingAddressSchema.optional(),
});

const noInput = z.object({});

const changePlanInput = z.object({
	item: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("plan"), plan: z.enum(["pro", "enterprise"]) }),
		z.object({ kind: z.literal("ai_tier"), tier: z.enum(["ai_plus", "ai_max"]) }),
	]),
	/**
	 * The quote of the price the page showed (`LivePlanPrice.priceQuote`); Stripe binds it (`bindQuote`).
	 * Required: `null` (a catalog figure was shown) is refused as a changed price.
	 */
	priceQuote: z.string().max(200).nullable(),
});

// ── Results ─────────────────────────────────────────────────────────────────────────────────────

/** How the client continues: open the Paddle transaction, or carry on with the Stripe card flow. */
export type CheckoutStart =
	| { provider: "paddle"; transactionId: string; clientToken: string; environment: "sandbox" | "live" }
	| { provider: "stripe" };

/** The lifecycle writes' success answer. */
const OK: { ok: true } = { ok: true };

/** The refusal when billing is not wired for the provider this org routes to. */
const NOT_CONFIGURED = sentence("billingNotEnabled");

/** The refusal when a purchase for this org is already being started. */
const IN_PROGRESS = sentence("checkoutInProgress");

/** The refusal when the org already holds what is being bought. */
const ALREADY_HAS_PLAN = sentence("alreadyHasPlan");
const ALREADY_HAS_AI = sentence("alreadyHasAi");
const CONTRACT_PLAN = sentence("contractPlan");

// ── Helpers ─────────────────────────────────────────────────────────────────────────────────────

/** The adapter for `id`, refusing when this build or deploy cannot drive it. */
function requireAdapter(id: BillingProviderId): BillingProvider {
	const provider = providerById(id);
	if (!provider?.isConfigured()) throw new ActionRefusal("conflict", NOT_CONFIGURED);
	return provider;
}

/** A purchase item and the catalog sale the gate judges (USD list price; tax is Paddle's to add). */
interface ResolvedPurchase {
	item: PurchaseItem;
	productId: string;
	amountMinor: number;
	periodDays: number;
	renewsAutomatically: boolean;
}

/**
 * Turns the requested item into what is sold, refusing what this org may not buy now: a plan beside
 * a live one (a local card-less trial is the exception — the checkout converts it — and so is Pro held
 * by a gift or guest pass, bought with its first charge deferred to the gift's end), an AI tier beside
 * a live AI subscription, a credit pack without a paid AI tier.
 */
async function resolvePurchase(
	orgId: string,
	requested: z.output<typeof checkoutItemInput>,
	row: OrganizationBilling | null,
): Promise<ResolvedPurchase> {
	switch (requested.kind) {
		case "plan": {
			// Keep Pro (#8019): Pro held by a gift or guest pass is not a contract. It may buy Pro now,
			// first charged when the gifted time ends — so the two never overlap. Asked before the local-
			// trial rule, so a gift queued behind a trial is not charged away at checkout either.
			const firstChargeAt = await giftHeldProEnd(orgId, row);
			if (firstChargeAt) {
				const seats = Math.max(1, await countBillableSeats(orgId));
				return {
					item: { kind: "plan", plan: "pro", seats, firstChargeAt },
					productId: "pro",
					amountMinor: planUnitAmountCents("pro", "usd") * seats,
					periodDays: 30,
					renewsAutomatically: true,
				};
			}
			if (row && !isLocalTrialRow(row)) {
				const hasSub = row.stripeSubscriptionId != null || row.paddleSubscriptionId != null;
				if (hasSub && isLiveSubscriptionStatus(row.status)) throw new ActionRefusal("conflict", ALREADY_HAS_PLAN);
				if (!hasSub && row.plan !== "community" && (row.status === "active" || row.status === "trialing")) {
					throw new ActionRefusal("conflict", CONTRACT_PLAN);
				}
			}
			const seats = Math.max(1, await countBillableSeats(orgId));
			return {
				item: { kind: "plan", plan: "pro", seats },
				productId: "pro",
				amountMinor: planUnitAmountCents("pro", "usd") * seats,
				periodDays: 30,
				renewsAutomatically: true,
			};
		}
		case "ai_tier": {
			const hasAiSub = row?.aiStripeSubscriptionId != null || row?.aiPaddleSubscriptionId != null;
			if (row && hasAiSub && isLiveSubscriptionStatus(row.aiSubscriptionStatus)) {
				throw new ActionRefusal("conflict", ALREADY_HAS_AI);
			}
			const tier: PaidAiTier = requested.tier;
			return {
				item: { kind: "ai_tier", tier },
				productId: tier,
				amountMinor: aiPlanUnitAmountCents(tier, "usd"),
				periodDays: 30,
				renewsAutomatically: true,
			};
		}
		case "credit_pack": {
			const pack = creditPack(requested.packId);
			if (!pack) throw new ActionRefusal("not-found", sentence("unknownCreditPack"));
			if ((await resolveAiTier(orgId)) === "ai_free") {
				throw new ActionRefusal(
					"conflict",
					sentence("creditPacksNeedPaidAi"),
				);
			}
			return {
				item: { kind: "credit_pack", credits: pack.credits },
				productId: `ai_credits:${pack.id}`,
				// The Paddle rail's order record, in the USD it records (`currency: "usd"` below).
				amountMinor: pack.amount.usd,
				periodDays: 0,
				renewsAutomatically: false,
			};
		}
	}
}

/** The buyer facts Paddle's checkout is pre-filled with, from our order and the org's row. */
function buyerOf(email: string, order: PreparedOrder, row: OrganizationBilling | null): PurchaseBuyer {
	return {
		email,
		name: order.billingName || null,
		address: {
			countryCode: order.billingAddress.country,
			postalCode: order.billingAddress.postalCode || null,
			city: order.billingAddress.city || null,
			line1: order.billingAddress.line1 || null,
			line2: order.billingAddress.line2,
			region: order.billingAddress.region,
		},
		business:
			order.capacity === "organization" && order.billingName
				? { name: order.billingName, taxIdentifier: order.vatId }
				: null,
		existing: {
			customerId: row?.paddleCustomerId ?? null,
			addressId: row?.paddleAddressId ?? null,
			businessId: row?.paddleBusinessId ?? null,
		},
	};
}

/**
 * Keeps the Paddle customer records on the org's row for the next checkout and the portal. Best
 * effort: the webhook writes the same ids once the subscription exists, so a failure here costs a
 * pre-fill, never a sale.
 */
async function rememberPaddleCustomer(orgId: string, refs: PurchaseCustomerRefs): Promise<void> {
	try {
		await getServiceDb()
			.update(organizationBilling)
			.set({
				paddleCustomerId: refs.customerId,
				...(refs.addressId ? { paddleAddressId: refs.addressId } : {}),
				...(refs.businessId ? { paddleBusinessId: refs.businessId } : {}),
				updatedAt: new Date(),
			})
			.where(eq(organizationBilling.organizationId, orgId));
	} catch (err) {
		log.warn("[billing] could not keep the Paddle customer records on the org", { err, organization_id: orgId });
	}
}

/** The gate and the order's refusals carry sentences the customer can act on; anything else does not. */
function asRefusal(err: unknown): never {
	if (err instanceof PaidConversionNotAllowedError || err instanceof PaidOrderRefusedError) {
		throw new ActionRefusal("conflict", err.message);
	}
	throw err;
}

/** The machine-readable reason on the Stripe rail's Keep Pro refusal, for a client that branches on it. */
export type CheckoutRefusalCode = "keep_pro_unavailable_on_provider";

/** The Keep Pro refusal's code (`CheckoutRefusalCode`). Not exported: a "use server" module exports only actions. */
const KEEP_PRO_UNAVAILABLE: CheckoutRefusalCode = "keep_pro_unavailable_on_provider";

/** The words of the Stripe rail's Keep Pro refusal, naming the gift's end day in UTC. */
function keepProUnavailableMessage(giftEnd: Date, locale: Locale): string {
	const date = formatDate(giftEnd, "date", "UTC", dateLocaleFor(locale));
	return sentenceIn("keepProUnavailable", locale, { date });
}

/**
 * KEEP PRO ON THE STRIPE RAIL (#8013): refused, honestly, before the embedded card flow starts.
 *
 * The Paddle rail sells Pro to a gift-held org with its first charge on the gift's end (a trial on the
 * checkout's price, lib/billing/paddle/checkout.ts): Paddle creates the subscription only once the
 * buyer completes its checkout. The Stripe rail has no such path yet. Its embedded flow
 * (`createSubscriptionIntent`, app/server/actions/billing.ts) mints a subscription BEFORE the card is
 * confirmed and pays its first invoice at once; a deferred start there needs a `trial_end`
 * subscription confirmed through a SetupIntent, and a sweep for a trialing subscription whose card was
 * never added. Until that lands, the flow would answer this org with the contract-plan refusal, which
 * is false: a gift is not a contract. So a plan purchase for an org whose Pro is held by a gift or
 * guest pass is refused here with what is true and when the person can act, and nothing is minted or
 * charged. Every other Stripe purchase passes through untouched.
 */
async function refuseKeepProOnStripe(
	orgId: string,
	item: z.output<typeof checkoutItemInput>,
	row: OrganizationBilling | null,
): Promise<void> {
	if (item.kind !== "plan") return;
	const giftEnd = await giftHeldProEnd(orgId, row);
	if (giftEnd) {
		throw new ActionRefusal(
			"conflict",
			keepProUnavailableMessage(giftEnd, await requestLocale()),
			undefined,
			KEEP_PRO_UNAVAILABLE,
		);
	}
}

// ── startCheckout ───────────────────────────────────────────────────────────────────────────────

/**
 * Starts a self-serve purchase (a plan, an AI tier or a credit pack) for the org — see the header.
 * Owner-gated (`manage_billing`), never on the personal scope.
 */
export async function startCheckout(
	raw: z.input<typeof startCheckoutInput>,
): Promise<ActionResult<CheckoutStart>> {
	return defineAction({
		input: startCheckoutInput,
		run: async ({ input }): Promise<CheckoutStart> => {
			const actor = input.orgId
				? await authorizeInOrg("manage_billing", { type: "billing" }, input.orgId)
				: await authorize("manage_billing", { type: "billing" });
			if (actor.orgId === actor.userId) {
				throw new ActionRefusal("conflict", sentence("createOrgBeforePlan"));
			}
			const row = await getOrgBilling(actor.orgId);
			const routed = providerForOrg(row);
			if (routed === null) throw new ActionRefusal("conflict", NOT_CONFIGURED);
			// Stripe keeps its own embedded card flow (billing.ts) — but only while direct card checkout is
			// switched on (direct-card.ts: STRIPE_CARD_CHECKOUT=1 and the NRA e-shop number), so the sheet
			// is told now rather than after the customer has typed a card; billing.ts asks again. Keep Pro
			// it cannot sell yet (see `refuseKeepProOnStripe`).
			if (routed === "stripe") {
				const card = directCardCheckoutStatus();
				if (!card.enabled) {
					throw new ActionRefusal("conflict", DIRECT_CARD_CHECKOUT_REFUSED_MESSAGE, undefined, card.reason);
				}
				await refuseKeepProOnStripe(actor.orgId, input.item, row);
				return { provider: "stripe" };
			}
			const provider = requireAdapter(routed);

			const locked = await withPurchaseLock(`paddle-checkout:${actor.orgId}`, () =>
				startPaddleCheckout(provider, actor, input, row),
			);
			if (!locked.acquired) throw new ActionRefusal("conflict", IN_PROGRESS);
			return locked.value;
		},
	})(raw);
}

/** The Paddle half of `startCheckout`, under the org's checkout lock. */
async function startPaddleCheckout(
	provider: BillingProvider,
	actor: { userId: string; orgId: string },
	input: z.output<typeof startCheckoutInput>,
	row: OrganizationBilling | null,
): Promise<CheckoutStart> {
	const purchase = await resolvePurchase(actor.orgId, input.item, row);
	// Our consents first (O5): Terms, capacity, country and the market — before Paddle is asked anything.
	// The market is Paddle's (MOR_MARKETS), the seller of record on this rail.
	await assertOrgPaidConversionAllowed(
		actor.userId,
		actor.orgId,
		{ amountMinor: purchase.amountMinor, currency: "usd" },
		"paddle",
	).catch(asRefusal);
	const order = await prepareMorOrder({
		orgId: actor.orgId,
		userId: actor.userId,
		billingAddress: input.billingAddress ?? null,
	}).catch(asRefusal);
	const [buyer] = await getServiceDb()
		.select({ email: user.email })
		.from(user)
		.where(eq(user.id, actor.userId))
		.limit(1);
	if (!buyer) throw new ActionRefusal("not-found", sentence("accountNotFound"));

	// The order record BEFORE the transaction, so its id rides in custom_data. The amount is the list
	// price, before the tax Paddle adds at checkout; Paddle's own total lands in the transaction mirror.
	const orderId = await recordPaidOrder(order, {
		productId: purchase.productId,
		totalMinorUnits: purchase.amountMinor,
		currency: "usd",
		periodDays: purchase.periodDays,
		renewsAutomatically: purchase.renewsAutomatically,
		provider: "paddle",
		// Paddle, the merchant of record, is the seller a consumer withdraws from on this rail (a stopped
		// rail since 2026-12-01); the record states no immediate-start facts here, as it never did.
	}, NO_CONSUMER_PERFORMANCE);

	let start: Awaited<ReturnType<BillingProvider["startPurchase"]>>;
	try {
		start = await provider.startPurchase({
			organizationId: actor.orgId,
			userId: actor.userId,
			item: purchase.item,
			commerceOrderId: orderId,
			returnUrl: `${getPaddleConfig().appUrl}/dashboard/settings/billing`,
			buyer: buyerOf(buyer.email, order, row),
		});
	} catch (err) {
		await cancelUnopenedOrder(orderId);
		throw err;
	}
	if (start.kind !== "paddle_checkout") {
		await cancelUnopenedOrder(orderId);
		throw new Error(`The Paddle adapter answered a ${start.kind} start.`);
	}
	await attachPaddleTransaction(orderId, start.transactionId, start.deferredPriceId ?? null);
	if (start.customer) await rememberPaddleCustomer(actor.orgId, start.customer);
	return {
		provider: "paddle",
		transactionId: start.transactionId,
		clientToken: start.clientToken,
		environment: start.environment,
	};
}

// ── checkoutRail ────────────────────────────────────────────────────────────────────────────────

/**
 * Which provider a NEW sale goes to on this instance — for the create-a-team sheet, which has no org
 * (and so no row) to route by until it creates one. Signed-in only. Null when billing is not wired.
 */
export async function checkoutRail(): Promise<{ provider: BillingProviderId | null }> {
	await currentActor();
	return { provider: salesProvider() };
}

// ── Portal ──────────────────────────────────────────────────────────────────────────────────────

/** A link to manage the org's payment method and subscriptions on the provider that holds them. */
export async function openBillingPortal(raw: z.input<typeof noInput>): Promise<ActionResult<{ url: string }>> {
	return defineAction({
		input: noInput,
		run: async () => {
			const actor = await authorize("manage_billing", { type: "billing" });
			const row = await getOrgBilling(actor.orgId);
			const routed = providerForOrg(row);
			if (routed === "stripe") return createBillingPortalSession();
			if (routed === null) throw new ActionRefusal("conflict", NOT_CONFIGURED);
			const url = await requireAdapter(routed).managementUrl(
				actor.orgId,
				`${getPaddleConfig().appUrl}/dashboard/settings/billing`,
			);
			if (!url) throw new ActionRefusal("conflict", sentence("noBillingAccountSubscribeFirst"));
			return { url };
		},
	})(raw);
}

// ── Lifecycle ───────────────────────────────────────────────────────────────────────────────────

/** The org's Paddle plan subscription id, or a refusal when it has none. */
function paddlePlanSubscription(row: OrganizationBilling | null): string {
	if (!row?.paddleSubscriptionId) throw new ActionRefusal("conflict", sentence("noActiveSubscription"));
	return row.paddleSubscriptionId;
}

/**
 * Records a scheduled cancellation (or its withdrawal, with null) on the row the plan card reads, so
 * the card shows its own write at once. Only on the row still naming this subscription; the webhook
 * then writes the same value under its watermark.
 */
async function writeCancelEffectiveAt(orgId: string, subscriptionId: string, at: Date | null): Promise<void> {
	await getServiceDb()
		.update(organizationBilling)
		.set({ cancelEffectiveAt: at, updatedAt: new Date() })
		.where(
			and(
				eq(organizationBilling.organizationId, orgId),
				eq(organizationBilling.paddleSubscriptionId, subscriptionId),
			),
		);
}

/**
 * Schedules the org's plan to cancel at the end of the current period. Never gated: a closed market
 * must not trap a customer in a subscription they want to end (the same exemption Stripe's has).
 */
export async function cancelSubscriptionPlan(raw: z.input<typeof noInput>): Promise<ActionResult<{ ok: true }>> {
	return defineAction({
		input: noInput,
		run: async () => {
			const actor = await authorize("manage_billing", { type: "billing" });
			const row = await getOrgBilling(actor.orgId);
			const routed = providerForOrg(row);
			if (routed !== "paddle") return cancelSubscription();
			const subscriptionId = paddlePlanSubscription(row);
			await requireAdapter("paddle").cancelAtPeriodEnd({
				organizationId: actor.orgId,
				subscriptionId,
				slot: "plan",
			});
			// `next_billing_period` takes effect at the current period's end.
			await writeCancelEffectiveAt(actor.orgId, subscriptionId, row?.currentPeriodEnd ?? null);
			return OK;
		},
	})(raw);
}

/** Withdraws a scheduled cancellation of the org's plan. Never gated (restores a paid state). */
export async function resumeSubscriptionPlan(raw: z.input<typeof noInput>): Promise<ActionResult<{ ok: true }>> {
	return defineAction({
		input: noInput,
		run: async () => {
			const actor = await authorize("manage_billing", { type: "billing" });
			const row = await getOrgBilling(actor.orgId);
			const routed = providerForOrg(row);
			if (routed !== "paddle") return resumeSubscription();
			const subscriptionId = paddlePlanSubscription(row);
			await requireAdapter("paddle").resume({ organizationId: actor.orgId, subscriptionId, slot: "plan" });
			await writeCancelEffectiveAt(actor.orgId, subscriptionId, null);
			return OK;
		},
	})(raw);
}

/**
 * The refusal for a change Paddle does not make on a subscription still in trial — a kept-Pro
 * subscription is until the gift ends (lib/billing/paddle/subscriptions.ts): an upgrade or more
 * seats, or another plan or tier (an item swap). The date is the trial's end in UTC, the zone the
 * gift's end is kept in.
 */
function trialUpgradeRefusalMessage(err: PaddleTrialUpgradeRefused, locale: Locale): string {
	const upgrade = err.change === "upgrade";
	if (!err.trialEndsAt) return sentenceIn(upgrade ? "giftUpgradeAfter" : "giftChangeAfter", locale);
	const date = formatDate(err.trialEndsAt, "date", "UTC", dateLocaleFor(locale));
	return sentenceIn(upgrade ? "giftUpgradeAfterDate" : "giftChangeAfterDate", locale, { date });
}

/**
 * Moves the org's plan or AI subscription to another plan or tier. A paid conversion, so gated like
 * a purchase. Paddle prorates an upgrade immediately and a downgrade at the next renewal
 * (lib/billing/paddle/subscriptions.ts); Stripe prorates with `create_prorations`
 * (`changeSubscriptionPlan`, app/server/actions/billing.ts). On either provider, while the
 * subscription is in trial an upgrade or more seats is refused with the trial's end date. On Paddle
 * only fewer seats go through in trial, unbilled: another plan or tier is refused until it ends.
 */
export async function changeSubscriptionPlanTo(
	raw: z.input<typeof changePlanInput>,
): Promise<ActionResult<{ ok: true }>> {
	return defineAction({
		input: changePlanInput,
		run: async ({ input }) => {
			const actor = await authorize("manage_billing", { type: "billing" });
			const row = await getOrgBilling(actor.orgId);
			const routed = providerForOrg(row);
			if (routed === "stripe") {
				if (input.item.kind !== "plan") {
					throw new ActionRefusal("conflict", sentence("changeAiFromSheet"));
				}
				return changeSubscriptionPlan(input.item.plan, input.priceQuote).catch((err: unknown) => {
					// The price changed since the page loaded: nothing was changed, and the page shows the new one.
					if (err instanceof SaleRefusedError) throw new ActionRefusal("conflict", err.message);
					throw err;
				});
			}
			if (routed === null) throw new ActionRefusal("conflict", NOT_CONFIGURED);
			const subscriptionId = input.item.kind === "plan" ? row?.paddleSubscriptionId : row?.aiPaddleSubscriptionId;
			if (!subscriptionId) throw new ActionRefusal("conflict", sentence("noActiveSubscription"));
			const item: PurchaseItem =
				input.item.kind === "plan"
					? input.item.plan === "pro"
						? { kind: "plan", plan: "pro", seats: Math.max(1, await countBillableSeats(actor.orgId)) }
						: { kind: "plan", plan: "enterprise" }
					: { kind: "ai_tier", tier: input.item.tier };
			await assertOrgPaidConversionAllowed(actor.userId, actor.orgId, null, routed).catch(asRefusal);
			await requireAdapter(routed)
				.changePlan(
					{ organizationId: actor.orgId, subscriptionId, slot: input.item.kind === "plan" ? "plan" : "ai" },
					item,
				)
				.catch(async (err: unknown) => {
					if (err instanceof PaddleTrialUpgradeRefused) {
						throw new ActionRefusal("conflict", trialUpgradeRefusalMessage(err, await requestLocale()));
					}
					throw err;
				});
			return OK;
		},
	})(raw);
}
