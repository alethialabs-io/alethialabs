// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { type Money, money } from "@repo/format";
import type Stripe from "stripe";
import { planMeta, type SupportedCurrency } from "@repo/plan-catalog";
import { and, count, desc, eq, notInArray } from "drizzle-orm";
import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { authorizeQuiet, authorizeRead, currentActor } from "@/lib/authz/guard";
import { storedRolesFor, toPdpRole } from "@/lib/authz/org-access-control";
import { deploymentMode, isBillingConfigured, isStripeConfigured } from "@/lib/billing/config";
import { CurrencyLockUnreadableError, displaySaleCurrency, lockedCurrency, orgSaleCurrency } from "@/lib/billing/currency";
import { INVOICE_DISPLAY_STATUSES, type InvoiceDisplayStatus, paddleInvoiceStatus } from "@/lib/billing/invoice-status";
import { paidSalesOpen } from "@/lib/billing/eligibility";
import { type InvoiceListFilters, listOrgInvoices } from "@/lib/billing/invoices";
import { backupRankOf } from "@/lib/billing/payment-methods";
import { hasPlanSubscription, isBillingActive, isManualGrantExpired, namedPlan, PAST_DUE_GRACE_MS } from "@/lib/billing/plan";
import { getAllAiPrices, getAllPlanPrices, getPlanPrice, type LiveAiPriceMap } from "@/lib/billing/pricing";
import { providerForOrg } from "@/lib/billing/provider/select";
import { getOrgBilling } from "@/lib/billing/queries";
import { getStripe } from "@/lib/billing/stripe";
import { readSubscription } from "@/lib/billing/subscription-cache";
import {
	listedAmountIn,
	saleSeatQuote,
	type PaddlePlanTransactionView,
	paddleSubscriptionUnitAmount,
	stripeSubscriptionUnitAmount,
} from "@/lib/billing/subscription-price";
import { mapStatus } from "@/lib/billing/sync";
import { getServiceDb } from "@/lib/db";
import { giftHistoryEntries, giftHoldsPlan, planHistoryWords, readCreditFacts } from "@/lib/gifts/plan-history";
import {
	type Invoice,
	member,
	type OrganizationBilling,
	organization,
	type PaddleTransaction,
	paddleTransaction,
	user,
} from "@/lib/db/schema";
import { type EnterpriseStanding, publicStanding, readEnterpriseStanding } from "@/lib/enterprise-plan/standing";
import type { BillingProviderId } from "@/lib/db/schema/billing-provider";
import type { BillingPlan, BillingStatus } from "@/lib/db/schema/enums";
import {
	type InvoiceFacets,
	type InvoiceListRow,
	queryInvoicesPage,
	queryTransactionsPage,
	type TransactionInfo,
} from "@/lib/queries/billing";
import {
	KEYSET_DEFAULT_LIMIT,
	type KeysetListPage,
	type KeysetPageRequest,
	keysetPageInput,
} from "@/lib/queries/keyset";
import { query } from "@/lib/rpc/base";
import {
	INVOICE_PAID_WITHIN,
	type InvoiceListParams,
	invoiceReaderFilters,
} from "@/lib/rpc/inputs/invoices";
import { requestLocale } from "@/lib/i18n/request-sentences";

// The billing domain's reads (#6127, ADR 0005 D1): the Billing settings page and its Invoices page.
// The bodies MOVED here from `app/server/actions/billing.ts`; they are plain functions, so other
// server code (the AI read tools, member invites, the CLI) calls them in-process. This file is the
// single owner of billing reads — the overview reads usage through `procedures/usage.ts`.

// ── Refusals ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Billing is a hosted-only surface: with no Stripe wired (self-managed, community) there are no
 * cards, charges or plan lifecycle to read. A read that needs Stripe REFUSES with a plan-gated
 * refusal (ENTITLEMENT_REQUIRED on the wire) — the page renders that as its own state, distinct
 * from an empty list and from a failure. It used to throw a plain Error, which a page could only
 * show as "something went wrong".
 */
function requireHostedRead(): void {
	if (!isStripeConfigured()) {
		throw new ActionRefusal(
			"entitlement",
			"Billing is not enabled on this deployment.",
			"hosted-billing",
		);
	}
}

// ── Summary ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The single, coherent plan lifecycle state the billing card renders off — derived from the
 * live subscription so the badge, period wording, "next charge" line, and CTA can never
 * disagree. `canceling` = live but set to cancel at period end (show "Cancels …" + "Resume");
 * the rest map straight from `BillingStatus`.
 */
export type PlanState =
	| "none"
	| "trialing"
	| "active"
	| "canceling"
	| "past_due"
	| "canceled";

/** Collapses status + the cancel-at-period-end flag into one coherent lifecycle state. */
function derivePlanState(
	status: BillingStatus,
	cancelAtPeriodEnd: boolean,
): PlanState {
	if (cancelAtPeriodEnd && (status === "active" || status === "trialing")) {
		return "canceling";
	}
	return status;
}

/** Read-only billing state for the active org, for the /settings/billing page. */
export interface BillingSummary {
	/** Stripe is wired on this deployment (hosted). Self-managed → no upgrade UI. */
	hosted: boolean;
	/** The actor has a real workspace (org), not just their personal scope. */
	hasOrg: boolean;
	plan: BillingPlan;
	status: BillingStatus;
	/** The one coherent lifecycle state that drives every label + CTA on the plan card. */
	state: PlanState;
	/** ISO timestamp the current paid period ends, if subscribed. */
	currentPeriodEnd: string | null;
	/** A Stripe customer exists → cards/invoices are available. */
	canManage: boolean;
	/**
	 * The ACTOR holds `manage_billing` — the permission every card, charge, invoice and
	 * plan-history read requires. `canManage` above says whether the ORG has a billing account;
	 * this says whether this viewer may see it. The page shows the billing-admin sections only
	 * when both hold, so a member without the permission sees one plain note instead of four
	 * sections that each refuse.
	 */
	canManageBilling: boolean;
	/** The subscription is set to cancel at period end (show "resume"). */
	cancelAtPeriodEnd: boolean;
	/** Subscribed seat count (Team's per-seat quantity), or null for flat plans. */
	seats: number | null;
	/** Current members in the org — the "used" side of the seats meter. */
	memberCount: number;
	/**
	 * The actual per-seat (or flat) monthly amount the org is billed, in MINOR units WITH ITS
	 * CURRENCY, NET of tax (VAT or sales tax is added at checkout) — in the currency the
	 * SUBSCRIPTION bills in (`lib/billing/subscription-price.ts`): a Stripe subscription's own price
	 * in `subscription.currency`, a Paddle subscription's price in the currency its mirrored
	 * transactions are in. With no subscription, the live plan price in its base currency.
	 * null = custom/unknown. Never compute the displayed amount from the catalog.
	 *
	 * THIS WAS `unitAmountUsd: number` PLUS A SEPARATE `currency: string` (#4176 part b). The name
	 * was false from the day the live-subscription branch read the price's own currency — a EUR
	 * subscription put euros in a field called `Usd` — and the separate `currency` was a second
	 * field a renderer had to remember to read. It is one value now, because the two halves were
	 * only ever meaningful together.
	 *
	 * IT ALSO DROPPED A `/ 100`. The old field held MAJOR units, divided out of Stripe's
	 * `unit_amount` by a hardcoded 100 right here and multiplied back up by a hardcoded 100 three
	 * renders later in `billing-panel.tsx`. The two cancelled for a two-decimal currency and
	 * nothing else: a ¥124,000 subscription would have travelled as 1240 and rendered as ¥124,000
	 * only because the second 100 undid the first. Minor units all the way through means the
	 * conversion has no halves to keep in step.
	 */
	unitAmount: Money | null;
	/**
	 * Which provider this org's billing goes through (`providerForOrg`): its own row's, else the
	 * instance's sales provider. Null when billing is not wired. Decides where the plan card's
	 * "update the payment method" goes — Stripe's in-page cards, or Paddle's customer portal.
	 */
	provider: BillingProviderId | null;
	/**
	 * For a Paddle subscription that is `past_due`: the ISO instant its 7-day grace ends (O8,
	 * `PAST_DUE_GRACE_MS`) — the paid features stay on until then. Null otherwise.
	 */
	pastDueGraceEndsAt: string | null;
	/**
	 * A provider subscription (Stripe or Paddle) backs the plan (`hasPlanSubscription`). Without one the
	 * plan is an off-provider grant or a card-less trial: there is nothing to cancel or resume, and an
	 * `active` status is the grant's, not a renewing subscription's (org-settings design 2026-12-31,
	 * billing Δ1).
	 */
	subscribed: boolean;
	/**
	 * The viewer may redeem a plan code for this organization: an active owner or admin, the same rule
	 * `redeemPlanCode` (app/server/actions/gifts.ts) enforces. Decides whether "Redeem a code" shows.
	 */
	canRedeem: boolean;
	/**
	 * Who holds the paid seats (Δ3): the first {@link SEAT_NAMES_SHOWN} names of the active members
	 * whose role is not a free (viewer) one, owners first, then admins, then by joining date; and how
	 * many such members there are in all. Empty outside an organization.
	 */
	seatHolders: { names: string[]; total: number };
	/**
	 * While a payment is past due: the charge that failed — its amount, the day it failed, and the day
	 * the provider tries again (null when no retry is scheduled) — for the plan card's charge row
	 * ("€36 failed on 1 Apr 2028. Stripe tries again on 4 Apr."). Read from the Stripe subscription's
	 * latest invoice; null when it is not past due, or nothing readable says what failed.
	 */
	failedCharge: FailedCharge | null;
}

/** The charge a past-due subscription failed to collect (see {@link BillingSummary.failedCharge}). */
export interface FailedCharge {
	amount: Money;
	/** ISO instant the invoice was finalised and first attempted. */
	failedOn: string;
	/** ISO instant of the provider's next attempt, or null when none is scheduled. */
	retryOn: string | null;
}

/**
 * The failed charge on a past-due Stripe subscription, from its latest invoice (expanded by
 * `readSubscription`): an `open` invoice with an amount due is the one that failed. Null otherwise.
 */
export function failedChargeOf(sub: Pick<Stripe.Subscription, "latest_invoice">): FailedCharge | null {
	const invoice = sub.latest_invoice;
	// Unexpanded (a string) or absent (a cached read from before `latest_invoice` was expanded).
	if (!invoice || typeof invoice === "string") return null;
	if (invoice.status !== "open" || invoice.amount_due <= 0) return null;
	const finalized = invoice.status_transitions?.finalized_at ?? invoice.created;
	return {
		amount: money(invoice.amount_due, invoice.currency),
		failedOn: new Date(finalized * 1000).toISOString(),
		retryOn: invoice.next_payment_attempt ? new Date(invoice.next_payment_attempt * 1000).toISOString() : null,
	};
}

/** How many seat holders the plan card names before it says "and N more". */
const SEAT_NAMES_SHOWN = 3;

/** Sort weight of a role for the seats row: owners, then admins, then everyone else. */
function seatRoleRank(role: string): number {
	const pdp = toPdpRole(role);
	return pdp === "owner" ? 0 : pdp === "admin" ? 1 : 2;
}

/** The active org's paid-seat holders, for the plan card's Seats row (Δ3). */
async function readSeatHolders(orgId: string): Promise<{ names: string[]; total: number }> {
	const rows = await getServiceDb()
		.select({ name: user.name, email: user.email, role: member.role, createdAt: member.createdAt })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(
			and(
				eq(member.organizationId, orgId),
				eq(member.status, "active"),
				notInArray(member.role, storedRolesFor("viewer")),
			),
		);
	const ordered = rows.sort(
		(a, b) => seatRoleRank(a.role) - seatRoleRank(b.role) || a.createdAt.getTime() - b.createdAt.getTime(),
	);
	return {
		names: ordered.slice(0, SEAT_NAMES_SHOWN).map((r) => r.name?.trim() || r.email),
		total: ordered.length,
	};
}

/** Whether `userId` is an active owner or admin of `orgId` — who may redeem a plan code. */
async function readCanRedeem(orgId: string, userId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ role: member.role, status: member.status })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	if (!row || row.status !== "active") return false;
	const role = toPdpRole(row.role);
	return role === "owner" || role === "admin";
}

/** Resolves the active org's billing state for display (read-only; any member). */
export async function getBillingSummary(): Promise<BillingSummary> {
	const actor = await currentActor();
	const hasOrg = actor.orgId !== actor.userId;
	const billing = hasOrg ? await getOrgBilling(actor.orgId) : null;

	// Member count seeds the seats meter; only meaningful in a real org.
	let memberCount = 0;
	if (hasOrg) {
		const [c] = await getServiceDb()
			.select({ n: count() })
			.from(member)
			.where(eq(member.organizationId, actor.orgId));
		memberCount = c?.n ?? 0;
	}
	// A probe, not a gate: a refusal here is an answer ("this viewer may not"), never a failure of
	// the summary. Only meaningful in a real org — the personal scope has no billing to manage.
	const canManageBilling = hasOrg
		? await authorizeQuiet("manage_billing", { type: "billing" })
				.then(() => true)
				.catch(() => false)
		: false;

	// The plan as a person names it — the same function the org switcher's chip reads (`namedPlan`),
	// so the card and the chip can never name two plans: Pro stays Pro while a payment is past due.
	const plan = namedPlan(billing);
	// THE STORED ROW DECIDES THE PLAN'S STATE — the same row the shell's plan chip and every
	// entitlement read (`planStanding`), and the one the provider's webhook keeps. The card used to
	// take its status from a live Stripe read instead, so a row at `past_due` with a subscription
	// Stripe still called `active` drew "Pro · Active" with Next charge and no Payment failed notice
	// while the org switcher said HOBBY: two plans on one screen (page look, 31 Dec). A live Stripe
	// read now adds only what the row cannot say — the price, its currency, the period end and the
	// cancel flag — and only while the row AND Stripe both hold the plan live, so a past-due or
	// canceled row never shows a next charge. When Stripe cannot be read, the row alone answers.
	let status: BillingStatus = billing?.status ?? "none";
	let cancelAtPeriodEnd = false;
	let currentPeriodEnd: string | null =
		billing?.currentPeriodEnd?.toISOString() ?? null;
	// Authoritative price: the subscription's OWN flat (non-metered) Stripe price — this
	// reflects what the org is actually charged, including grandfathered amounts.
	let unitAmount: Money | null = null;
	// The currency the org's subscription bills in, once known — the fallback below looks the amount
	// up in THIS currency, never in the price list's base one.
	let billedCurrency: string | null = null;
	let failedCharge: FailedCharge | null = null;
	if (billing?.stripeSubscriptionId && isStripeConfigured()) {
		try {
			const sub = await readSubscription(
				billing.stripeSubscriptionId,
				billing.stripeSubscriptionEventAt,
			);
			const stripeStatus = mapStatus(sub.status);
			if (status === "past_due") failedCharge = failedChargeOf(sub);
			const flat = sub.items.data.find(
				(i) => i.price.recurring?.usage_type !== "metered",
			);
			billedCurrency = sub.currency;
			// Only a LIVE (active/trialing) plan reflects what the org is actually billed. A
			// canceled/past_due one has reverted to Hobby, so its old price must NOT leak
			// through (otherwise a canceled org shows "Hobby · $20/mo"). Same gate applies to
			// the period end — a lapsed plan shows no renewal/cancellation date.
			// Live only when both say so: the row (what the org holds) and Stripe (what it bills).
			const live = isBillingActive(status) && isBillingActive(stripeStatus);
			// A scheduled cancellation is Stripe's to say, and means something only on a live plan.
			cancelAtPeriodEnd = live && sub.cancel_at_period_end;
			if (live) {
				// Minor units straight from Stripe — no conversion (#4176 part b). In the currency the
				// SUBSCRIPTION bills in: a EUR subscription on a USD-based price bills
				// `currency_options.eur`, and the price's own `unit_amount` is the USD figure
				// (2026-12-01 — the card showed the base currency's amount).
				unitAmount = stripeSubscriptionUnitAmount(sub);
			}
			currentPeriodEnd =
				live && flat?.current_period_end
					? new Date(flat.current_period_end * 1000).toISOString()
					: null;
		} catch {
			// Subscription unreadable (deleted upstream) — fall back to the DB row.
		}
	}
	// A Paddle row is read from the row itself, which its webhook keeps (L3): a scheduled cancellation
	// is `cancel_effective_at`, a past-due subscription keeps its plan for the grace window, and a local
	// card-less trial past its end has lapsed to Hobby (`isManualGrantExpired`).
	const provider = providerForOrg(billing);
	let pastDueGraceEndsAt: string | null = null;
	let effectivePlan = plan;
	if (billing && provider === "paddle") {
		const paddle = paddleSummaryFields(billing);
		status = paddle.status;
		effectivePlan = paddle.plan;
		cancelAtPeriodEnd = paddle.cancelAtPeriodEnd;
		currentPeriodEnd = paddle.currentPeriodEnd;
		pastDueGraceEndsAt = paddle.pastDueGraceEndsAt;
	}
	// No live sub price (or no sub yet) → fall back to the plan's live Stripe price, in the
	// currency that price is denominated in. `amounts[currency]` rather than a `usd` field: the
	// fallback used to read `LivePlanPrice.unitAmountUsd` and label it `"usd"` by hand, which is
	// the same assumption one layer up. An org with no live sub sees the plan's base-currency
	// price; which currency it will actually be BILLED in is settled at checkout, not here.
	if (unitAmount === null && effectivePlan !== "community") {
		// Paddle's prices come from its pricing preview (getAllPlanPrices overlays them); Stripe's from
		// the plan's price as before.
		const price =
			provider === "paddle" ? (await getAllPlanPrices())[effectivePlan] : await getPlanPrice(effectivePlan);
		// A Paddle subscription bills in the currency of its mirrored transactions — €15 for a
		// eurozone buyer, where the list's base figure is $20 (2026-12-01: the card showed the base).
		const paddleUnit =
			provider === "paddle" && billing?.paddleSubscriptionId
				? paddleSubscriptionUnitAmount(
						await readPaddlePlanTransactions(billing.organizationId, billing.paddleSubscriptionId),
						price,
						billing.seats ?? Math.max(1, memberCount),
					)
				: undefined;
		if (paddleUnit !== undefined) {
			unitAmount = paddleUnit;
		} else if (billedCurrency !== null) {
			unitAmount = listedAmountIn(price, billedCurrency);
		} else {
			// No subscription to read a currency from (a card-less trial, a grant): what a purchase would
			// CHARGE — the currency the org is sold in (`displaySaleCurrency`) and `saleSeatQuote` in it, the
			// one call the Start Pro modal and the purchase quote from — so the card never shows $20 where
			// the modal said €18. Null (no price line) when nothing is chargeable in that currency. A
			// currency that cannot be decided here shows no price rather than the list's base one.
			const currency = await displaySaleCurrency(billing, billing?.billingCountry).catch(() => null);
			const stripeSells = isStripeConfigured() && provider !== "paddle";
			unitAmount = currency ? (saleSeatQuote(price, effectivePlan, currency, stripeSells)?.amount ?? null) : null;
		}
	}

	return {
		// Provider-neutral: is billing a surface on this instance (the sales provider is configured).
		hosted: isBillingConfigured(),
		hasOrg,
		plan: effectivePlan,
		status,
		state: derivePlanState(status, cancelAtPeriodEnd),
		currentPeriodEnd,
		canManage: Boolean(billing?.stripeCustomerId),
		canManageBilling,
		cancelAtPeriodEnd,
		seats: billing?.seats ?? null,
		memberCount,
		unitAmount,
		provider,
		pastDueGraceEndsAt,
		subscribed: billing ? hasPlanSubscription(billing) : false,
		canRedeem: hasOrg ? await readCanRedeem(actor.orgId, actor.userId) : false,
		seatHolders: hasOrg ? await readSeatHolders(actor.orgId) : { names: [], total: 0 },
		failedCharge,
	};
}

/**
 * The Paddle subscription's mirrored transactions, newest first — the currency it bills in and what
 * it billed, read from the local mirror the webhook keeps (never a Paddle call on page render). A
 * handful is enough: the newest gives the currency, and a full-period one is never far behind it.
 */
async function readPaddlePlanTransactions(
	organizationId: string,
	subscriptionId: string,
): Promise<PaddlePlanTransactionView[]> {
	return getServiceDb()
		.select({
			currency: paddleTransaction.currency,
			subtotalMinor: paddleTransaction.subtotalMinor,
			origin: paddleTransaction.origin,
			status: paddleTransaction.status,
		})
		.from(paddleTransaction)
		.where(
			and(
				eq(paddleTransaction.organizationId, organizationId),
				eq(paddleTransaction.paddleSubscriptionId, subscriptionId),
			),
		)
		.orderBy(desc(paddleTransaction.createdAt))
		.limit(10);
}

/** The plan-card fields of a Paddle-routed billing row (pure; `now` for the grace and lapse checks). */
export function paddleSummaryFields(
	billing: Pick<
		OrganizationBilling,
		| "plan"
		| "status"
		| "currentPeriodStart"
		| "currentPeriodEnd"
		| "cancelEffectiveAt"
		| "stripeSubscriptionId"
		| "paddleSubscriptionId"
	>,
	now: Date = new Date(),
): {
	plan: BillingPlan;
	status: BillingStatus;
	cancelAtPeriodEnd: boolean;
	currentPeriodEnd: string | null;
	pastDueGraceEndsAt: string | null;
} {
	if (isManualGrantExpired(billing, now)) {
		return { plan: "community", status: "none", cancelAtPeriodEnd: false, currentPeriodEnd: null, pastDueGraceEndsAt: null };
	}
	const live = billing.status === "active" || billing.status === "trialing";
	const cancelAtPeriodEnd = live && billing.cancelEffectiveAt != null;
	const end = cancelAtPeriodEnd ? billing.cancelEffectiveAt : live ? billing.currentPeriodEnd : null;
	const graceEnd =
		billing.status === "past_due" && billing.currentPeriodStart
			? new Date(billing.currentPeriodStart.getTime() + PAST_DUE_GRACE_MS)
			: null;
	return {
		plan: billing.plan,
		status: billing.status,
		cancelAtPeriodEnd,
		currentPeriodEnd: end?.toISOString() ?? null,
		pastDueGraceEndsAt: graceEnd && graceEnd.getTime() > now.getTime() ? graceEnd.toISOString() : null,
	};
}

// ── Payment methods ───────────────────────────────────────────────────────────────────────────────

/** A saved card for the active org's billing UI. */
export interface PaymentMethodInfo {
	id: string;
	brand: string;
	last4: string;
	expMonth: number;
	expYear: number;
	isDefault: boolean;
	/** Backup order (0-based) for dunning failover; null when this card isn't a backup. */
	backupRank: number | null;
}

/** Lists the active org's saved cards (with which one is the default). */
export async function listPaymentMethods(): Promise<PaymentMethodInfo[]> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	requireHostedRead();
	const billing = await getOrgBilling(actor.orgId);
	if (!billing?.stripeCustomerId) return [];

	const stripe = getStripe();
	const customer = await stripe.customers.retrieve(billing.stripeCustomerId);
	const defaultRef =
		"deleted" in customer
			? null
			: customer.invoice_settings.default_payment_method;
	const defaultId =
		typeof defaultRef === "string" ? defaultRef : (defaultRef?.id ?? null);

	const pms = await stripe.paymentMethods.list({
		customer: billing.stripeCustomerId,
		type: "card",
	});
	return pms.data
		.map((pm) => ({
			id: pm.id,
			brand: pm.card?.brand ?? "card",
			last4: pm.card?.last4 ?? "••••",
			expMonth: pm.card?.exp_month ?? 0,
			expYear: pm.card?.exp_year ?? 0,
			isDefault: pm.id === defaultId,
			backupRank: backupRankOf(pm),
		}))
		// Default (primary) first, then ranked backups ascending, then any unranked cards.
		.sort((a, b) => {
			if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
			const ar = a.backupRank ?? Number.MAX_SAFE_INTEGER;
			const br = b.backupRank ?? Number.MAX_SAFE_INTEGER;
			return ar - br;
		});
}

// ── Invoices ──────────────────────────────────────────────────────────────────────────────────────

/** An invoice row for the billing UI — sourced from our locally-mirrored `invoice` table
 *  (only invoices for which money moved), never a live Stripe API call; for a Paddle customer,
 *  also Paddle's invoices from the `paddle_transaction` mirror (`paddleTransactionToInvoiceInfo`). */
export interface InvoiceInfo {
	/** Our invoice id, or a Paddle transaction id (`txn_…`) — either way the preview + PDF-download route's key. */
	id: string;
	/** The фактура's number — null until `facturaIssued`, never Stripe's invoice number. */
	number: string | null;
	/** Total in the smallest currency unit (e.g. cents). */
	total: number;
	currency: string;
	/**
	 * What the invoice's badge says: the stored status for a Stripe-era invoice; for a Paddle one,
	 * also `open` (billed, not yet paid) or `overdue` (past due) — `paddleInvoiceStatus`.
	 */
	status: InvoiceDisplayStatus;
	/**
	 * The primary display/sort date (ISO): when a Stripe-era invoice was paid; when Paddle billed
	 * (issued) a Paddle invoice, which for an open or overdue one is not a payment date.
	 */
	paidAt: string;
	/** Billing period the invoice covers (ISO), if known. */
	periodStart: string | null;
	periodEnd: string | null;
	description: string | null;
	/**
	 * Our фактура is issued and its PDF is stored, so the PDF route can serve it. False means the
	 * invoice is still being issued (EA-7c, #7341): pending, failed and awaiting an operator, or a
	 * row mirrored before the фактура pipeline existed.
	 */
	facturaIssued: boolean;
	/**
	 * What the Invoice column says and the preview shows: `issued` (the number, and the PDF), `being_issued`
	 * (paid; our фактура is pending, awaiting an operator, or missing its PDF), `none` (paid; this deployment
	 * issues no document for it, or it was mirrored before the фактура pipeline — none will come, so it
	 * never reads "being issued"), or `unpaid` (Stripe's open invoice whose charge failed: nothing was
	 * paid, and it has no document until it is).
	 */
	document: InvoiceDocumentState;
}

/** See {@link InvoiceInfo.document}. */
export type InvoiceDocumentState = "issued" | "being_issued" | "none" | "unpaid";

/**
 * Whether a mirrored row carries OUR issued фактура. Both halves are required: `factura_status`
 * is `issued` only when the console issued the document (lib/billing/invoices.ts), and a row
 * mirrored before that pipeline (status NULL) may still hold a `pdf_key` to a captured Stripe PDF
 * or only Stripe's hosted URL — neither is the customer's invoice, so such a row reads as being
 * issued. `hostedInvoiceUrl` is deliberately not read and not returned.
 */
function isFacturaIssued(row: Invoice): boolean {
	return row.facturaStatus === "issued" && Boolean(row.pdfKey);
}

/** Maps a mirrored invoice row to the UI shape. */
function toInvoiceInfo(row: Invoice): InvoiceInfo {
	const facturaIssued = isFacturaIssued(row);
	return {
		id: row.id,
		number: facturaIssued ? row.number : null,
		total: row.amountTotal,
		currency: row.currency,
		status: row.status,
		paidAt: (row.paidAt ?? row.createdAt).toISOString(),
		periodStart: row.periodStart?.toISOString() ?? null,
		periodEnd: row.periodEnd?.toISOString() ?? null,
		description: row.description,
		facturaIssued,
		document: facturaIssued
			? "issued"
			: // Pending, failed (awaiting an operator) or marked issued without its PDF: on its way. No
				// status at all: this deployment issued nothing for it, or it predates the pipeline.
				row.facturaStatus !== null
				? "being_issued"
				: "none",
	};
}

export type { InvoiceListParams } from "@/lib/rpc/inputs/invoices";

// NO hosted-billing guard on this read, and its absence is the fix for the HTTP 500 the UI
// conformance audit recorded on `~/settings/billing/invoices` (#3731).
//
// It reads the MIRRORED `invoice` table this deployment already owns and makes no Stripe call.
// Refusing to READ mirrored history because Stripe is not wired is wrong on its own terms — an
// org that once paid keeps its invoices, and an org that never did simply has none, which is an
// empty list, not an error.

/**
 * Lists the active org's Stripe-era invoices (newest paid first) from the local `invoice` mirror — no
 * Stripe call, so only real paid invoices — filterable by period range + status and bounded by
 * `limit`. It does NOT list Paddle invoices: the billing UI reads {@link readInvoicesPage}, which
 * pages this mirror and the `paddle_transaction` mirror together in SQL. (It used to add Paddle's
 * invoices from a LIVE Paddle read; nothing in the UI called that after #7528, so it went, #7672.)
 */
export async function listInvoices(
	params: InvoiceListParams = {},
): Promise<InvoiceInfo[]> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	const rows = await listOrgInvoices(actor.orgId, invoiceReaderFilters(params));
	return rows.map(toInvoiceInfo);
}

/**
 * A mirrored Paddle invoice (`paddle_transaction`, open, overdue, paid or void — Paddle is the
 * merchant of record) in the list's shape, its status read by `paddleInvoiceStatus`. Its id is Paddle's (`txn_…`), the PDF route's key for Paddle's own
 * PDF; the row's uuid only orders the list. With an invoice number it is downloadable, as an issued
 * фактура is.
 */
export function paddleTransactionToInvoiceInfo(row: PaddleTransaction): InvoiceInfo {
	return {
		id: row.paddleTransactionId,
		number: row.invoiceNumber,
		total: row.totalMinor,
		currency: row.currency.toLowerCase(),
		status: paddleInvoiceStatus(row),
		paidAt: (row.billedAt ?? row.createdAt).toISOString(),
		periodStart: row.billingPeriodStart?.toISOString() ?? null,
		periodEnd: row.billingPeriodEnd?.toISOString() ?? null,
		description: null,
		facturaIssued: row.invoiceNumber !== null,
		document: row.invoiceNumber !== null ? "issued" : "being_issued",
	};
}

/** One invoices-list row, of either source, in the UI shape. */
function invoiceListRowToInfo(row: InvoiceListRow): InvoiceInfo {
	return row.source === "invoice" ? toInvoiceInfo(row.invoice) : paddleTransactionToInvoiceInfo(row.transaction);
}

/**
 * One page of the active org's invoices — the Stripe-era mirror plus the mirrored Paddle invoices —
 * newest first, filtered by status and paid-date range SERVER-SIDE (`queryInvoicesPage`), with the
 * status facet over both sources' unfiltered invoices on the first page. The Invoices page reads
 * this; it used to read up to 500 rows in one go and page them in the browser (#7493). Both sources
 * are local mirrors kept by their webhooks; the one live read is the past-due organization's open
 * Stripe invoice on the first page (`openFailedInvoice`, through the cached subscription read).
 */
export async function readInvoicesPage(
	params: Omit<InvoiceListParams, "limit">,
	request: KeysetPageRequest,
): Promise<KeysetListPage<InvoiceInfo, InvoiceFacets>> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	const filters = invoiceReaderFilters(params);
	const page = await queryInvoicesPage(actor.orgId, filters, request);
	const rows = page.rows.map(invoiceListRowToInfo);
	// The failed charge the Billing card names is an invoice too — Stripe's open one, which the mirror
	// (paid invoices only) never holds. It heads the FIRST page, with its own state, so the table and the
	// card above it tell one story. Later pages never repeat it; it is not in the keyset, so no cursor
	// moves. Like every facet, its `overdue` count is the UNFILTERED universe's: counted whether or not
	// the filter admits the row, so picking another status never makes the option vanish.
	if (request.cursor !== undefined) return { ...page, rows };
	const failed = await openFailedInvoice(actor.orgId);
	if (!failed) return { ...page, rows };
	return {
		...page,
		rows: admits(filters, failed) ? [failed, ...rows] : rows,
		facets: page.facets ? withOverdue(page.facets) : null,
		universeEmpty: page.universeEmpty === null ? null : false,
	};
}

/** Whether the list's filters admit a row: its status, and its date inside the paid-date range. */
function admits(filters: InvoiceListFilters, row: InvoiceInfo): boolean {
	if (filters.status?.length && !filters.status.includes(row.status)) return false;
	const at = Date.parse(row.paidAt);
	if (filters.paidFrom && at < Date.parse(filters.paidFrom)) return false;
	if (filters.paidTo && at > Date.parse(filters.paidTo)) return false;
	return true;
}

/** The facets with the failed charge counted under `overdue`. */
function withOverdue(facets: InvoiceFacets): InvoiceFacets {
	const has = facets.status.some((o) => o.value === "overdue");
	return {
		status: has
			? facets.status.map((o) => (o.value === "overdue" ? { ...o, count: o.count + 1 } : o))
			: [...facets.status, { value: "overdue", label: null, count: 1 }],
	};
}

/**
 * The organization's open Stripe invoice whose charge failed, as a list row (`document: "unpaid"`,
 * status `overdue`), when its plan is past due; null otherwise, and null when Stripe cannot be read
 * (the card's notice still says what happened). Read through the same cached subscription read as the
 * card, whose `latest_invoice` is expanded (`failedChargeOf`).
 */
async function openFailedInvoice(orgId: string): Promise<InvoiceInfo | null> {
	if (!isStripeConfigured()) return null;
	const billing = await getOrgBilling(orgId);
	if (billing?.status !== "past_due" || !billing.stripeSubscriptionId) return null;
	let sub: Awaited<ReturnType<typeof readSubscription>>;
	try {
		sub = await readSubscription(billing.stripeSubscriptionId, billing.stripeSubscriptionEventAt);
	} catch {
		return null;
	}
	const charge = failedChargeOf(sub);
	const inv = sub.latest_invoice;
	if (!charge || !inv || typeof inv === "string" || !inv.id) return null;
	return {
		id: inv.id,
		number: null,
		total: charge.amount.minor,
		currency: charge.amount.currency,
		status: "overdue",
		paidAt: charge.failedOn,
		periodStart: inv.period_start ? new Date(inv.period_start * 1000).toISOString() : null,
		periodEnd: inv.period_end ? new Date(inv.period_end * 1000).toISOString() : null,
		description: null,
		facturaIssued: false,
		document: "unpaid",
	};
}

// ── Transactions (Stripe charges) ─────────────────────────────────────────────────────────────────

export type { TransactionInfo } from "@/lib/queries/billing";

/**
 * One page of the active org's charges (paid / failed / refunded) for the ledger, newest first,
 * through Stripe's own cursor (`queryTransactionsPage`). Every charge is reachable: this used to
 * read `limit: 24` and nothing after it (#7493).
 */
export async function readTransactionsPage(
	request: KeysetPageRequest = { limit: KEYSET_DEFAULT_LIMIT },
): Promise<KeysetListPage<TransactionInfo, null>> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	requireHostedRead();
	const billing = await getOrgBilling(actor.orgId);
	return queryTransactionsPage(billing?.stripeCustomerId ?? null, request);
}

/**
 * The active org's NEWEST charges — the first page of {@link readTransactionsPage}, for an
 * in-process caller that wants a glance rather than the ledger. The ledger itself pages.
 */
export async function listTransactions(): Promise<TransactionInfo[]> {
	return (await readTransactionsPage()).rows;
}

// ── Plan history (minimal — derived, no event log yet) ────────────────────────────────────────────

/** A plan-history timeline entry. */
export interface PlanHistoryEntry {
	when: string;
	title: string;
	detail: string;
	/** The current (most recent) entry — rendered as the active node. */
	current: boolean;
}

/**
 * A best-effort plan-history timeline for the active org. We don't keep a billing
 * event log yet, so this is derived honestly from what we know: when the org was
 * created, each gift or guest pass it redeemed (lib/gifts/plan-history.ts, #8095), and
 * the plan it's on now. (A real ledger is future work.) Newest first; the newest row is
 * the current one. The rows are written in the request's interface language; the plan's
 * own name and tagline are the catalog's, which has no translation.
 */
export async function getPlanHistory(): Promise<PlanHistoryEntry[]> {
	const actor = await authorizeRead("manage_billing", { type: "billing" });
	// No Stripe call below: any hosted rail (Stripe, or a Paddle sales provider) may read it.
	if (!isBillingConfigured()) requireHostedRead();
	if (actor.orgId === actor.userId) return [];

	const [org] = await getServiceDb()
		.select({ name: organization.name, createdAt: organization.createdAt })
		.from(organization)
		.where(eq(organization.id, actor.orgId))
		.limit(1);
	if (!org) return [];

	const [billing, credits, locale] = await Promise.all([
		getOrgBilling(actor.orgId),
		readCreditFacts(actor.orgId),
		requestLocale(),
	]);
	const words = planHistoryWords(locale);
	const now = new Date();
	const billingFact = billing
		? {
				subscribed: Boolean(billing.stripeSubscriptionId || billing.paddleSubscriptionId),
				welcomedAt: billing.welcomedAt ?? null,
			}
		: null;
	const entries: Omit<PlanHistoryEntry, "current">[] = [
		{
			when: org.createdAt.toISOString(),
			title: words.text("organizationCreated"),
			detail: words.text("startedOnHobby", { org: org.name }),
		},
		...giftHistoryEntries(credits, billingFact, now, words),
	];
	// The plan as the card and the chip name it (`namedPlan`): a past-due Pro keeps its "On the Pro
	// plan" entry, as it keeps its name (page look 31 Dec: the entry vanished during past due).
	const held = namedPlan(billing, now);
	// A plan held by a gift is the gift's row; "On the Pro plan" would say it twice.
	if (billing && held !== "community" && !giftHoldsPlan(credits, billingFact, now)) {
		const meta = planMeta(held);
		// Dated when the current period STARTED, never at its end: a history lists what happened, and
		// the period end is in the future (it read "21 Jan 2027 · On the Pro plan" on 31 Dec 2026). Never
		// before the organization existed either: nothing can be held before it was created (page look
		// r3 listed "On the Pro plan, 13 Dec" under "Organization created, 31 Dec").
		const start = billing.currentPeriodStart ?? billing.welcomedAt ?? now;
		const clamped = Math.max(org.createdAt.getTime(), Math.min(start.getTime(), now.getTime()));
		const since = new Date(clamped).toISOString();
		entries.push({
			when: since,
			title: words.text("onPlan", { plan: meta.name }),
			detail: meta.tagline,
		});
	}
	// Newest first, and the newest is where the org stands now. On the same instant the entry added
	// later wins (the plan entry clamped to the creation instant is newer than the creation).
	return entries
		.map((e, order) => ({ e, order }))
		.sort((a, b) => Date.parse(b.e.when) - Date.parse(a.e.when) || b.order - a.order)
		.map(({ e }, i) => ({ ...e, current: i === 0 }));
}

// ── Live AI prices ────────────────────────────────────────────────────────────────────────────────

/**
 * Live prices for every standalone AI tier (Stripe-authoritative, catalog fallback). The AI
 * section's tier price line reads this over GET so its first paint carries the live figure.
 * Signed-in only (the route handler resolved the actor): each call is several Stripe price reads,
 * so an anonymous caller could spend the rate limit checkout depends on (#5219).
 */
async function readLiveAiPrices(): Promise<LiveAiPriceMap> {
	return getAllAiPrices();
}

// ── Is Pro on sale ────────────────────────────────────────────────────────────────────────────────

/** The purchase sheets' opening read: whether Pro is on sale, and the currency this organization is priced in. */
export interface SalesOpenView {
	open: boolean;
	/**
	 * The currency the organization is sold to and billed in, decided by the server
	 * (`orgSaleCurrency`, lib/billing/sale-currency.ts): a live subscription's, else the declared
	 * billing country's (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere), else — before any country is declared —
	 * the request's. The sheets price their plan in it until the payer declares a country, and until
	 * the intent says what it was actually minted in. There is no toggle: the buyer does not choose.
	 */
	currency: SupportedCurrency;
	/** `currency` is a live subscription's: Stripe locked it, and a declared country does not change it. */
	currencyLocked: boolean;
}

/**
 * Whether Pro is on sale anywhere — the upgrade sheet's first question (#6132, F030). The answer is
 * the same for every org (the market is a property of the product, not the tenant); it is a read
 * procedure so the sheet asks it over GET like every other read, signed-in only because the route
 * handler resolved the actor before this runs. It also carries the organization's billing currency,
 * so a price never starts in a currency the buyer will not be charged in. In the personal scope (no
 * organization yet) that is the request's.
 */
async function readSalesOpen(): Promise<SalesOpenView> {
	const actor = await currentActor();
	let billing: Awaited<ReturnType<typeof getOrgBilling>> = null;
	if (actor.orgId !== actor.userId) {
		try {
			billing = await getOrgBilling(actor.orgId);
		} catch {
			// Unreadable: the currency falls back to the request's, and the sheets still open.
			billing = null;
		}
	}
	// A display answer: when Stripe cannot be read, the sheets start from the declared country, and the
	// charge path itself refuses until the lock can be read (lib/billing/currency.ts).
	let locked: Awaited<ReturnType<typeof lockedCurrency>> = null;
	try {
		locked = await lockedCurrency(billing);
	} catch (err) {
		if (!(err instanceof CurrencyLockUnreadableError)) throw err;
	}
	return {
		open: paidSalesOpen(),
		currency: locked ?? (await orgSaleCurrency(null, billing?.billingCountry)),
		currencyLocked: locked !== null,
	};
}

/** The Enterprise screens' read (#8255): where the org stands, and who the contact-sales form is from. */
export interface EnterpriseView {
	/** Hosted only: a self-managed deployment has no Alethia sales queue. */
	hosted: boolean;
	standing: EnterpriseStanding;
	/** The viewer holds the billing permission (the contract's private facts are theirs). */
	canManageBilling: boolean;
	/** The form's prefill and its reply address: the account's own, never typed. */
	requester: { name: string; email: string; emailVerified: boolean };
	/** The organization the form is for; null in the personal scope. */
	orgName: string | null;
}

/**
 * The Enterprise card, the contract section and the Talk to sales sheet's read, for the active org.
 * Any member reads the standing; the order form and admin contact are the billing permission's.
 */
async function readEnterpriseView(): Promise<EnterpriseView> {
	const actor = await currentActor();
	const hasOrg = actor.orgId !== actor.userId;
	const hosted = deploymentMode() === "hosted";
	const db = getServiceDb();
	const [person] = await db
		.select({ name: user.name, email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, actor.userId))
		.limit(1);
	const [org] = hasOrg
		? await db.select({ name: organization.name }).from(organization).where(eq(organization.id, actor.orgId)).limit(1)
		: [];
	const canManageBilling = hasOrg
		? await authorizeQuiet("manage_billing", { type: "billing" })
				.then(() => true)
				.catch(() => false)
		: false;
	const standing: EnterpriseStanding = hosted && hasOrg ? await readEnterpriseStanding(actor.orgId) : { kind: "none" };
	return {
		hosted,
		standing: canManageBilling ? standing : publicStanding(standing),
		canManageBilling,
		requester: { name: person?.name ?? "", email: person?.email ?? "", emailVerified: person?.emailVerified ?? false },
		orgName: org?.name ?? null,
	};
}

// ── Inputs + router ───────────────────────────────────────────────────────────────────────────────

/** The invoices list's filters, as the page builds them (`normalizeInvoiceQuery`). */
const invoiceFilterFields = {
	status: z.array(z.enum(INVOICE_DISPLAY_STATUSES)).max(10).optional(),
	paidWithin: z.enum(INVOICE_PAID_WITHIN).optional(),
	paidFrom: z.iso.datetime().optional(),
	paidTo: z.iso.datetime().optional(),
};

/**
 * The invoices read: the filters plus the paging contract (`keysetPageInput`: an opaque cursor,
 * a malformed one a 400; `limit` defaulting to 50 and refused above 100). The Billing page's
 * five-row preview reads the first page with `limit: 5`; the Invoices page walks every page.
 */
const invoicesInput = z.object({ ...invoiceFilterFields, ...keysetPageInput("uuid") });

/**
 * The transaction history's input: only the paging contract (the cursor's id is a Stripe charge
 * id, so text-kind). Optional as a whole, so a caller that names nothing reads the first page.
 */
const transactionsInput = z.object(keysetPageInput("text")).optional();

/** The billing domain's read procedures (ADR 0005 D1). */
export const billingRouter = {
	summary: query.handler(() => getBillingSummary()),
	paymentMethods: query.handler(() => listPaymentMethods()),
	invoices: query
		.input(invoicesInput)
		.handler(({ input: { cursor, limit, ...filters } }) => readInvoicesPage(filters, { cursor, limit })),
	transactions: query.input(transactionsInput).handler(({ input }) => readTransactionsPage(input)),
	planHistory: query.handler(() => getPlanHistory()),
	liveAiPrices: query.handler(() => readLiveAiPrices()),
	salesOpen: query.handler(() => readSalesOpen()),
	enterprise: query.handler(() => readEnterpriseView()),
};
