// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Stripe webhook event dispatcher, extracted from app/api/webhooks/stripe/route.ts so it can be
// re-run by the break-glass "replay webhook" recovery action against the exact same idempotent code
// path. State writes here are idempotent (subscription sync is a guarded upsert carrying the
// event's `created` time, so a replayed event older than the row's watermark is refused; credit
// grants are idempotent on the invoice id) — the ONLY non-idempotent side effect is the branded
// emails, which is why the live webhook guards on stripe_webhook_event. A replay passes
// `suppressEmails: true` so re-dispatching an already-delivered event never re-mails the customer.
//
// THE ORG-PLAN ROW (ADR 0004 D4, D6, lib/billing/org-plan-row.ts). After a deletion applies to the row,
// R1 names a live org-plan sibling; after a sync of a subscription read fresh from Stripe, R2 re-reads
// the subscription the row names when a live write was refused, and D6b′ reads a replaced stored-`none`
// one. Their writes go through the same guarded sync. R1's list and R2's retrieve run before any of
// their writes and throw on failure, so the event fails and is redelivered, and the re-run is safe.
// R1's re-read of its successor and D6b′'s retrieve run after a write has applied, so they are caught
// and alert the operator instead: a redelivery would be refused before reaching them. None of them
// cancels, refunds or voids anything.
//
// PAYMENT HOLDS (ADR 0002 §5.3, S7). The webhook never moves a hold and makes no Stripe call for one:
// it never calls `advanceHold`, whose callers are the sweeper (payment-holds/sweeper.ts `visitHold`) and
// the operator command (scripts/payment-holds.ts), each under the payer's lease. For holds the dispatcher
// only READS `payment_holds` and makes the HINT WRITE (`nudgeHold`: `nudged_at` only, no `version`), and
// it returns how many holds it nudged so the route can wake the sweeper AFTER it has answered Stripe.
// Four rules read holds:
//   1. No backup-card retry on an invoice a hold names (open or released), or on a create-a-team
//      subscription's invoice when that subscription is not live (§5.3 (1), C41, C83).
//   2. No receipt for a held invoice whose subscription reads ended: that payment is being refunded
//      (§5.3 (2), C9, C64). Every invoice no hold names keeps its receipt whatever the status.
//   3. A deletion the machine or the close-out made (stamped in `cancellation_details.comment`) still
//      writes the row, but sends no email and no revenue event (§5.3 (4), C63, C67).
//   4. `invoice.payment_*`, `customer.subscription.updated|deleted` and `charge.refund.updated` nudge the
//      open holds they name (§5.3 (3), C53, C66). A failed nudge is logged and never fails the event:
//      every open hold is also scheduled (I10), so a lost hint only delays the sweeper to its schedule.
// WHAT EACH LOOKUP IS KEYED ON (the live port, `liveWebhookHolds`):
//   heldInvoice            subscription + invoice (the event's own invoice and the subscription it names)
//                          + that subscription's customer.
//   holdNamesSubscription  hold id (from the stamp) + the event's own subscription.
//   nudgeSubscription      the event's own subscription + its customer.
//   nudgeRefund            the hold id in the refund's `alethia_payment_hold` metadata (and, when both the
//                          refund and the hold carry a PaymentIntent, the two must agree), or the refund's
//                          PaymentIntent. A Refund carries no customer, so this one has no customer key.
// Refund metadata is trusted as far as a NUDGE: the event is signature-verified, so the refund is one in
// our own Stripe account, and only our API key or a dashboard user can create a refund or write its
// metadata — a customer cannot. Even a wrong id reaches only `nudged_at`: the sweeper then re-reads Stripe
// for that hold under its own payer's lease and moves it only on what Stripe says. Every other lookup is
// keyed on the event's own subscription, so it cannot read or silence another payer's hold.

import type { RefundSource } from "@alethia/billing-api";
import type Stripe from "stripe";
import { captureServer } from "@/lib/analytics/server";
import type { AnalyticsEvent } from "@/lib/analytics/events";
import { grantAiCredits } from "@/lib/billing/ai-quota";
// Registers the hosted фактура implementation of the invoice document port on Alethia's hosted
// instance (lib/billing/factura/register.ts says why each caller imports it).
import "@/lib/billing/factura/register";
import { markRefundedInvoice, recordInvoiceFacts } from "@/lib/billing/invoice-facts";
import { sendOrderConfirmationForInvoice } from "@/lib/billing/order-confirmation";
import { getInvoiceDocuments } from "@/lib/billing/invoice-documents";
import { mirrorPaidInvoice, setInvoiceStatus } from "@/lib/billing/invoices";
import { scheduleShadowCreditNotes } from "@/lib/billing/shadow/schedule";
import {
	type CheckoutCountryDeps,
	liveCheckoutCountryDeps,
	refuseMismatchedCheckout,
} from "@/lib/billing/checkout-country";
import {
	bindEventToOrg,
	type CustomerBindingPort,
	isBound,
	liveCustomerBinding,
	recordNotApplied,
} from "@/lib/billing/customer-binding";
import { attemptBackupPayment } from "@/lib/billing/payment-methods";
import { HOLD_REFUND_METADATA_KEY } from "@/lib/billing/payment-holds/observe";
import { nudgeHold } from "@/lib/billing/payment-holds/store";
import { isPaidStatus, reconcileAfterSync, repointAfterEnd } from "@/lib/billing/org-plan-row";
import type { PlanSlotWrite } from "@/lib/billing/queries";
import { getStripe } from "@/lib/billing/stripe";
import { isLiveSubscriptionStatus } from "@/lib/billing/subscription-status";
import { syncSubscriptionToBilling } from "@/lib/billing/sync";
import {
	sendCreditPackReceiptEmail,
	sendPaymentFailedEmail,
	sendReceiptEmail,
	sendSubscriptionCanceledEmail,
	sendTrialEndedEmail,
	sendTrialEndingEmail,
} from "@/lib/email/billing-email";
import { isCardlessTrialEnd } from "@/lib/billing/trial/end";
import { and, eq, isNull, ne, or, type SQL } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { paymentHolds } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { emitSetupBillingHint } from "@/lib/realtime/setup-hint";

/** Options controlling side effects of a dispatch. */
export interface HandleEventOptions {
	/** When true, skip all branded emails (used by break-glass replay so a re-run never re-mails). */
	suppressEmails?: boolean;
	/**
	 * When true, skip the OUTWARD payment retry (attemptBackupPayment) on invoice.payment_failed. A
	 * break-glass REPLAY re-processes a stored event's STATE — it must not re-attempt a live charge on
	 * a customer's backup card. Default-on for replay; an operator can explicitly opt back in.
	 */
	suppressPaymentRetry?: boolean;
	/** The payment-hold reads and hint write; the live store unless a test injects one. */
	holds?: WebhookHoldPort;
	/**
	 * Announces a handled event's subscription to its create-a-team payer (#7004); the live
	 * `emitSetupBillingHint` unless a test injects one.
	 */
	setupHint?: (subscriptionId: string) => void;
	/** The checkout-country check's reads and writes; the live ones unless a test injects them. */
	checkoutCountry?: CheckoutCountryDeps;
	/**
	 * The reads that bind an event to the org it names through the org's own stored customer
	 * (lib/billing/customer-binding.ts); the live ones unless a test injects its own.
	 */
	customers?: CustomerBindingPort;
}

/** What a dispatch did that its caller acts on after responding. */
export interface HandleEventResult {
	/** Open payment holds this event nudged; the route wakes the sweeper when it is above zero. */
	nudged: number;
}

/**
 * Everything the webhook does to `payment_holds` (ADR 0002 §5.3): reads, and the hint write. There is
 * deliberately no state write here — no `version` bump, no lease, no Stripe call.
 */
export interface WebhookHoldPort {
	/**
	 * The hold of `subscriptionId` on `customerId` whose held invoice is `invoiceId`: `open` when an open
	 * hold names it, `released` when only a released one does, null when none does.
	 */
	heldInvoice(subscriptionId: string, invoiceId: string, customerId: string): Promise<HeldInvoice>;
	/** Whether the hold `holdId`, open or released, is the hold of `subscriptionId`. */
	holdNamesSubscription(holdId: string, subscriptionId: string): Promise<boolean>;
	/** Nudges the open holds of `subscriptionId` on `customerId`; returns how many it nudged. */
	nudgeSubscription(subscriptionId: string, customerId: string): Promise<number>;
	/** Nudges the open hold a refund names (its metadata's hold id, or its PaymentIntent); returns the count. */
	nudgeRefund(holdId: string | null, paymentIntentId: string | null): Promise<number>;
}

/** Which hold, if any, names an invoice (see {@link WebhookHoldPort.heldInvoice}). */
export type HeldInvoice = "open" | "released" | null;

/** A hold id is a uuid; anything else names no hold and is never sent to Postgres as one. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The open-hold predicate (`state <> 'released'`). */
function openHold(): SQL {
	return ne(paymentHolds.state, "released");
}

/** The live port: one read on `payment_holds` per question, and the store's `nudgeHold` as the only write. */
export const liveWebhookHolds: WebhookHoldPort = {
	async heldInvoice(subscriptionId, invoiceId, customerId) {
		const rows = await getServiceDb()
			.select({ state: paymentHolds.state })
			.from(paymentHolds)
			.where(
				and(
					eq(paymentHolds.subscription_id, subscriptionId),
					eq(paymentHolds.invoice_id, invoiceId),
					eq(paymentHolds.customer_id, customerId),
				),
			);
		if (rows.length === 0) return null;
		return rows.some((r) => r.state !== "released") ? "open" : "released";
	},
	async holdNamesSubscription(holdId, subscriptionId) {
		if (!UUID_RE.test(holdId)) return false;
		const rows = await getServiceDb()
			.select({ id: paymentHolds.id })
			.from(paymentHolds)
			.where(and(eq(paymentHolds.id, holdId), eq(paymentHolds.subscription_id, subscriptionId)))
			.limit(1);
		return rows.length > 0;
	},
	async nudgeSubscription(subscriptionId, customerId) {
		const rows = await getServiceDb()
			.select({ id: paymentHolds.id })
			.from(paymentHolds)
			.where(
				and(
					eq(paymentHolds.subscription_id, subscriptionId),
					eq(paymentHolds.customer_id, customerId),
					openHold(),
				),
			)
			.limit(1);
		return rows.length > 0 ? nudgeHold(subscriptionId) : 0;
	},
	async nudgeRefund(holdId, paymentIntentId) {
		const keys: SQL[] = [];
		if (holdId && UUID_RE.test(holdId)) {
			// A hold that knows its PaymentIntent must agree with the refund's.
			const piAgrees = paymentIntentId
				? or(isNull(paymentHolds.payment_intent_id), eq(paymentHolds.payment_intent_id, paymentIntentId))
				: undefined;
			const byId = and(eq(paymentHolds.id, holdId), piAgrees);
			if (byId) keys.push(byId);
		}
		if (paymentIntentId) keys.push(eq(paymentHolds.payment_intent_id, paymentIntentId));
		if (keys.length === 0) return 0;
		const rows = await getServiceDb()
			.select({ subscriptionId: paymentHolds.subscription_id })
			.from(paymentHolds)
			.where(and(openHold(), or(...keys)));
		let nudged = 0;
		for (const subscriptionId of new Set(rows.map((r) => r.subscriptionId))) {
			nudged += await nudgeHold(subscriptionId);
		}
		return nudged;
	},
};

/** Subscription statuses that are ended (ADR 0002 §2): a payment on one of them is refunded by its hold. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

/** The stamp of a close-out's cancel (`closeOutMintedSubscription`, app/server/actions/billing.ts). */
const CLOSEOUT_STAMP = "alethia:closeout";

/** The prefix of the payment-hold machine's cancel stamp, `alethia:checkout_closed:<hold id>` (machine.ts). */
const CHECKOUT_CLOSED_STAMP_PREFIX = "alethia:checkout_closed:";

/**
 * Whether `sub` is a create-a-team subscription (ADR 0002 §2: its own metadata has `created_by` and no
 * `organization_id`) that is not live.
 */
function isUnliveCreateATeamSubscription(sub: Stripe.Subscription): boolean {
	const isCreateATeam = Boolean(sub.metadata?.created_by) && !sub.metadata?.organization_id;
	return isCreateATeam && !isLiveSubscriptionStatus(sub.status);
}

/** The id of the customer a subscription belongs to. */
function customerIdOf(sub: Stripe.Subscription): string {
	return typeof sub.customer === "string" ? sub.customer : sub.customer.id;
}

/**
 * Whether a deletion was made by Alethia itself, not by the customer: the close-out's stamp, or the hold
 * machine's stamp naming a hold that IS this subscription's. The hold-stamp is checked against the table
 * so a comment a customer typed into a cancellation form cannot borrow it; the close-out stamp only ever
 * silences that customer's own email.
 */
async function isAlethiaCancel(sub: Stripe.Subscription, holds: WebhookHoldPort): Promise<boolean> {
	const stamp = sub.cancellation_details?.comment ?? null;
	if (stamp === CLOSEOUT_STAMP) return true;
	if (!stamp?.startsWith(CHECKOUT_CLOSED_STAMP_PREFIX)) return false;
	return holds.holdNamesSubscription(stamp.slice(CHECKOUT_CLOSED_STAMP_PREFIX.length), sub.id);
}

/** The id of the customer an invoice or checkout session belongs to, or null. */
function customerRefId(ref: string | { id: string } | null | undefined): string | null {
	if (!ref) return null;
	return typeof ref === "string" ? ref : ref.id;
}

/** The default payment method id on an invoice (the card that was charged), or null. */
function paymentMethodIdOf(invoice: Stripe.Invoice): string | null {
	const ref = invoice.default_payment_method;
	if (!ref) return null;
	return typeof ref === "string" ? ref : ref.id;
}

/**
 * The id of the subscription a handled event is about, or null: the subscription itself, the one a
 * subscription invoice belongs to, or the one a checkout session started. A credit-pack invoice and a
 * refund name none.
 */
export function subscriptionIdOfEvent(event: Stripe.Event): string | null {
	switch (event.type) {
		case "customer.subscription.created":
		case "customer.subscription.updated":
		case "customer.subscription.deleted":
			return event.data.object.id;
		case "checkout.session.completed": {
			const ref = event.data.object.subscription;
			return typeof ref === "string" ? ref : (ref?.id ?? null);
		}
		case "invoice.payment_succeeded":
		case "invoice.payment_failed": {
			const ref = event.data.object.parent?.subscription_details?.subscription;
			return typeof ref === "string" ? ref : (ref?.id ?? null);
		}
		default:
			return null;
	}
}

/** Retrieves the subscription an invoice belongs to, or null (e.g. one-off invoices). */
async function subForInvoice(
	invoice: Stripe.Invoice,
): Promise<Stripe.Subscription | null> {
	const subRef = invoice.parent?.subscription_details?.subscription;
	const subId = typeof subRef === "string" ? subRef : subRef?.id;
	return subId ? await getStripe().subscriptions.retrieve(subId) : null;
}

/**
 * Fires a revenue event to PostHog on the org group (best-effort). distinct_id = the person who set
 * up billing (`created_by` on the sub/customer metadata) when known, else the org id so it still
 * lands on the org group. Only fires for org-scoped subscriptions.
 */
async function trackRevenue(
	sub: Stripe.Subscription,
	event: AnalyticsEvent,
	props?: Record<string, string | number | boolean | null | undefined>,
): Promise<void> {
	const orgId = sub.metadata?.organization_id;
	if (!orgId) return;
	const distinctId = sub.metadata?.created_by || orgId;
	await captureServer(distinctId, event, orgId, props);
}

/**
 * Dispatches a single verified Stripe event: syncs billing state and (unless suppressed) sends the
 * matching branded email. Email sends are wrapped so a mail failure logs but never fails the caller;
 * the state write has already committed.
 */
export async function handleStripeEvent(
	event: Stripe.Event,
	opts: HandleEventOptions = {},
): Promise<HandleEventResult> {
	const holds = opts.holds ?? liveWebhookHolds;
	const customers = opts.customers ?? liveCustomerBinding;
	let nudged = 0;
	// THE ORG BINDING (lib/billing/customer-binding.ts). Every branch below that acts for the org an
	// object's metadata names asks this first, before any write, email, revenue event or payment: the
	// event acts on the org only when its customer is the org's own stored one (or the server's own
	// create-a-team record links it for the first time). Otherwise nothing is done for the org, the
	// refusal is recorded, and the event is still acknowledged like any other it does not apply.
	const actsFor = async (
		orgId: string,
		customerId: string | null,
		subscriptionId: string | null,
		objectId: string,
	): Promise<boolean> => {
		const binding = await bindEventToOrg(customers, { orgId, customerId, subscriptionId });
		if (isBound(binding)) return true;
		await recordNotApplied({
			eventId: event.id,
			eventType: event.type,
			livemode: event.livemode === true,
			orgId,
			customerId,
			objectId,
			binding,
		});
		return false;
	};
	// A subscription naming no org is not bound here: every write for it is already ignored by the sync,
	// which resolves no org for it (lib/billing/sync.ts), so its handling is unchanged.
	const actsForSubscription = async (sub: Stripe.Subscription): Promise<boolean> => {
		const orgId = sub.metadata?.organization_id;
		if (!orgId) return true;
		return actsFor(orgId, customerIdOf(sub), sub.id, sub.id);
	};
	// The hint write (§5.3 (3)): logged, never thrown — no event is ever failed because of a hold.
	const nudge = async (fn: () => Promise<number>): Promise<void> => {
		try {
			nudged += await fn();
		} catch (err) {
			log.error(`[stripe] payment-hold nudge failed for ${event.type}`, { err });
		}
	};
	// Runs an email send, swallowing (logging) failures; a no-op when suppressed (replay path).
	const safeEmail = async (label: string, fn: () => Promise<void>): Promise<void> => {
		if (opts.suppressEmails) return;
		try {
			await fn();
		} catch (err) {
			log.error(`[stripe] ${label} email failed`, { err });
		}
	};
	// Mirrors a paid invoice locally and records its tax facts, swallowing (logging) failures — the
	// entitlement sync has already committed, so a mirror/PDF hiccup must never fail the caller.
	const safeMirror = async (
		invoice: Stripe.Invoice,
		orgId: string,
	): Promise<void> => {
		try {
			await mirrorPaidInvoice(invoice, orgId);
		} catch (err) {
			log.error(`[stripe] invoice mirror failed for ${invoice.id}`, { err });
			return;
		}
		// The tax facts the turnover thresholds sum (#7327, EA-5), written onto the row just mirrored.
		// Logged, never thrown, like the mirror: a replay records them (recordInvoiceFacts is
		// idempotent). Until then the row is UNATTRIBUTED: billed in EUR it counts toward the EU and
		// BG totals (high), otherwise the admin /turnover page reports it (@repo/legal/turnover).
		try {
			await recordInvoiceFacts(invoice, orgId);
		} catch (err) {
			log.error(`[stripe] invoice facts failed for ${invoice.id}`, { err });
		}
	};

	// Every subscription sync carries the event's own time. For a subscription.* event it is the
	// time of the snapshot in `data.object`; for an event that RETRIEVES the subscription it is a
	// lower bound on the retrieved state's age — so a stale or redelivered event (including a
	// break-glass replay) is refused rather than regressing the row (#5514).
	const sync = { eventAt: new Date(event.created * 1000) };
	// Syncs a subscription the dispatcher has just READ from Stripe, then runs the org-plan row's
	// reconciliations on what the guarded write reported (ADR 0004 D4 R2, D6a, D6b′,
	// lib/billing/org-plan-row.ts). A failed Stripe read in R2 throws, failing the event before any email.
	// Tells the customer an org-plan subscription that the row named has ended: the revenue event and the
	// "subscription canceled" email, unless Alethia made the cancel (a hold closing a checkout, or a
	// close-out): the row still records that, but there was never a plan to tell them about (§5.3 (4)).
	// A card-less trial that ran out with no payment method (REL-L19, #6907) is not a cancellation the
	// customer made: the org is on Hobby now with its data kept, and it is told its TRIAL ended.
	const reportCancellation = async (sub: Stripe.Subscription): Promise<void> => {
		if (await isAlethiaCancel(sub, holds)) return;
		await trackRevenue(sub, "subscription_canceled");
		if (isCardlessTrialEnd(sub)) {
			await safeEmail("trial ended", () => sendTrialEndedEmail(sub));
			return;
		}
		await safeEmail("subscription canceled", () => sendSubscriptionCanceledEmail(sub));
	};
	// Syncs a subscription the dispatcher has just READ from Stripe, then runs the org-plan row's
	// reconciliations on what the guarded write reported (ADR 0004 D4 R2, D6a, D6b′,
	// lib/billing/org-plan-row.ts). A failed Stripe read in R2 throws, failing the event before any email.
	// When R2 wrote the end of the row's subscription Y and no paid successor took the row, Y's own
	// deletion will be refused, so Y's cancellation is reported here instead (see `reconcileAfterSync`
	// for the one race in which Y's deletion lands between R2's two writes and both report it).
	const syncFresh = async (sub: Stripe.Subscription): Promise<void> => {
		const seen: { write: PlanSlotWrite | null } = { write: null };
		const outcome = await syncSubscriptionToBilling(sub, {
			...sync,
			onPlanWrite: (write) => {
				seen.write = write;
			},
		});
		const endedPlan = await reconcileAfterSync(getStripe(), sub, outcome, seen.write, sync);
		if (endedPlan) await reportCancellation(endedPlan);
	};

	switch (event.type) {
		case "customer.subscription.created":
		case "customer.subscription.updated": {
			// Synced from a FRESH retrieve, not the event's snapshot. The row guard can only refuse a
			// stale snapshot of the subscription it already names; a redelivered `active` snapshot of a
			// DIFFERENT, since-cancelled subscription would otherwise claim a row holding nothing live,
			// and stick — every later event for the org's real subscription is then refused. Retrieved,
			// a dead subscription reads `canceled` and claims nothing (#5518 review).
			const fresh = await getStripe().subscriptions.retrieve(event.data.object.id);
			if (await actsForSubscription(fresh)) await syncFresh(fresh);
			if (event.type === "customer.subscription.updated") {
				const snapshot = event.data.object;
				await nudge(() => holds.nudgeSubscription(snapshot.id, customerIdOf(snapshot)));
			}
			break;
		}
		case "customer.subscription.deleted": {
			const sub = event.data.object;
			await nudge(() => holds.nudgeSubscription(sub.id, customerIdOf(sub)));
			if (!(await actsForSubscription(sub))) break;
			// A deletion the row refused is a subscription the org is NOT on (an `incomplete` attempt
			// the purchase sweep cancelled, or a second subscription beside the live one). Telling the
			// customer "your subscription was canceled" then would be false, so only the applied
			// deletion reports and mails.
			if ((await syncSubscriptionToBilling(sub, sync)) !== "applied") break;
			// R1 (ADR 0004 D4): the row's subscription ended, so name a live org-plan sibling, if any. A
			// failed list throws here, before any email, and Stripe redelivers the event.
			const successor = await repointAfterEnd(getStripe(), sub);
			// R1 named a PAID sibling: the org's plan did not end, so there is no cancellation to report.
			// A `past_due` successor is not paid, and the email still goes.
			if (successor && isPaidStatus(successor.status)) break;
			await reportCancellation(sub);
			break;
		}
		case "customer.subscription.trial_will_end":
			if (!(await actsForSubscription(event.data.object))) break;
			await safeEmail("trial will end", () =>
				sendTrialEndingEmail(event.data.object),
			);
			break;
		case "checkout.session.completed": {
			// First purchase: pull the full subscription, then apply — unless the buyer entered a billing
			// country other than the declared one, which is refused and cancelled, never granted
			// (lib/billing/checkout-country.ts).
			const session = event.data.object;
			if (typeof session.subscription === "string") {
				const orgId = session.metadata?.organization_id;
				// Bound before the country check, which may cancel the subscription.
				if (orgId && !(await actsFor(orgId, customerRefId(session.customer), session.subscription, session.id))) {
					break;
				}
				const refused =
					Boolean(orgId) &&
					(await refuseMismatchedCheckout(
						{ session, orgId: orgId ?? "", subscriptionId: session.subscription },
						opts.checkoutCountry ?? liveCheckoutCountryDeps(getStripe()),
					));
				if (!refused) {
					const started = await getStripe().subscriptions.retrieve(session.subscription);
					if (await actsForSubscription(started)) await syncFresh(started);
				}
			}
			break;
		}
		case "invoice.payment_succeeded": {
			const invoice = event.data.object;
			// One-time AI credit-pack invoice → grant rollover credits (idempotent on the invoice id)
			// + a branded receipt with the compliant invoice PDF attached.
			if (invoice.metadata?.product_type === "ai_credits" && invoice.id) {
				const orgId = invoice.metadata.organization_id;
				const userId = invoice.metadata.user_id;
				const credits = Number(invoice.metadata.credits ?? 0);
				if (orgId && userId && credits > 0) {
					if (!(await actsFor(orgId, customerRefId(invoice.customer), null, invoice.id))) break;
					await grantAiCredits({ orgId, userId, credits, stripeRef: invoice.id });
					await safeMirror(invoice, orgId);
					await safeEmail("credit pack receipt", () =>
						sendCreditPackReceiptEmail(invoice),
					);
				}
				break;
			}
			// Subscription renewal / first payment: re-sync (status active) + receipt w/ PDF.
			const sub = await subForInvoice(invoice);
			if (sub && (await actsForSubscription(sub))) {
				// A held invoice paid on a subscription that reads ended landed after our cancel, and its
				// hold refunds it (T5): the refund is what the customer is told about, so no receipt and no
				// revenue event. Every other invoice keeps its receipt whatever the status (§5.3 (2)).
				const refundedByHold =
					ENDED_STATUSES.has(sub.status) &&
					Boolean(invoice.id) &&
					(await holds.heldInvoice(sub.id, invoice.id ?? "", customerIdOf(sub))) !== null;
				await syncFresh(sub);
				const orgId = sub.metadata?.organization_id;
				if (orgId) await safeMirror(invoice, orgId);
				if (!refundedByHold) {
					await trackRevenue(sub, "subscription_active", {
						amount: invoice.amount_paid,
						currency: invoice.currency,
						billing_reason: invoice.billing_reason,
					});
					await safeEmail("receipt", () => sendReceiptEmail(sub, invoice));
					// A consumer's first paid invoice is the moment their order is paid: the durable
					// confirmation (CRD art. 8(7)) goes once, beside the receipt (lib/billing/order-confirmation.ts).
					await safeEmail("order confirmation", () => sendOrderConfirmationForInvoice(sub, invoice));
				}
				await nudge(() => holds.nudgeSubscription(sub.id, customerIdOf(sub)));
			}
			break;
		}
		case "invoice.payment_failed": {
			// Re-sync (status past_due), then try failing over to a backup card BEFORE dunning —
			// only if no backup pays do we email the "update your card" prompt.
			const invoice = event.data.object;
			const sub = await subForInvoice(invoice);
			if (sub && (await actsForSubscription(sub))) {
				// Read BEFORE any write (§5.3 (1)). A held invoice is one a hold is closing or has closed, so
				// paying it with a backup card is us charging a checkout we are cancelling. A create-a-team
				// subscription that is not live is either ended (we or Stripe cancelled it; its invoice may
				// still be open, S1) or still `incomplete` — a first payment the customer is confirming in the
				// sheet with the card THEY chose, which may also be about to get a hold. Neither is ours to
				// pay with another card. A read that throws fails the event before any charge, and Stripe
				// redelivers it.
				const held: HeldInvoice = invoice.id
					? await holds.heldInvoice(sub.id, invoice.id, customerIdOf(sub))
					: null;
				const noRetry = isUnliveCreateATeamSubscription(sub) || held !== null;
				await syncFresh(sub);
				const customerId = customerIdOf(sub);
				const failedPm = paymentMethodIdOf(invoice);
				// A replay must not re-attempt a live charge (suppressPaymentRetry); treat it as
				// unpaid so the state re-syncs without touching the customer's backup card.
				const paid =
					invoice.id && !opts.suppressPaymentRetry && !noRetry
						? await attemptBackupPayment(customerId, invoice.id, failedPm).catch(
								() => null,
							)
						: null;
				if (!paid) {
					await trackRevenue(sub, "payment_failed", {
						amount: invoice.amount_due,
						currency: invoice.currency,
					});
					// Not for an invoice an OPEN hold names (maintainer ruling on #5807): "update your card"
					// invites a retry while the hold is still deciding whether the first payment went through,
					// and the hold's own emails (the sweeper's, Q3) speak for that subscription. An invoice no
					// open hold names keeps the email exactly as before.
					if (held !== "open") {
						await safeEmail("payment failed", () =>
							sendPaymentFailedEmail(sub, invoice),
						);
					}
				}
				await nudge(() => holds.nudgeSubscription(sub.id, customerId));
			}
			break;
		}
		case "invoice.voided": {
			const invoice = event.data.object;
			if (invoice.id) await setInvoiceStatus(invoice.id, "void");
			break;
		}
		case "charge.refunded": {
			// A FULL refund takes the invoice out of the turnover totals (#7327, EA-5); a partial one
			// changes nothing (lib/billing/invoice-facts.ts). A Stripe error fails the event, and the
			// redelivery re-runs an idempotent status write.
			await markRefundedInvoice(event.data.object, getStripe());
			// Every succeeded refund of the charge, full or partial, gets its credit note (кредитно
			// известие, Art. 115 ЗДДС; #7369) from the invoice document port, one per refund, so a
			// replay issues none twice. No refund id: the port documents every refund of the charge.
			const refunded: RefundSource = { providerChargeId: event.data.object.id, raw: event.data.object };
			await getInvoiceDocuments().issueForRefund(refunded);
			// The shadow experiment (lib/billing/shadow/, ALETHIA_HOSTED_SHADOW=1): fire-and-forget after the
			// port in effect issued; it never waits, never throws, and is a no-op without a shadow candidate.
			scheduleShadowCreditNotes(refunded);
			break;
		}
		case "charge.refund.updated": {
			// A hold's refund changed (e.g. failed, or went `requires_action`): the hold's next observe
			// should see it within minutes rather than at its schedule. The refunds a hold makes carry
			// its id in their metadata (machine.ts); the PaymentIntent matches a hold opened with one.
			const refund = event.data.object;
			const piRef = refund.payment_intent;
			const paymentIntentId = typeof piRef === "string" ? piRef : (piRef?.id ?? null);
			const holdId = refund.metadata?.[HOLD_REFUND_METADATA_KEY] ?? null;
			await nudge(() => holds.nudgeRefund(holdId, paymentIntentId));
			// A refund that was still pending when charge.refunded fired gets its credit note when it
			// succeeds (#7369). Idempotent per refund, like the charge.refunded path.
			const chargeRef = refund.charge;
			const updated: RefundSource = {
				providerChargeId: typeof chargeRef === "string" ? chargeRef : (chargeRef?.id ?? ""),
				providerRefundId: refund.id,
				raw: refund,
			};
			await getInvoiceDocuments().issueForRefund(updated);
			// As for charge.refunded: the shadow experiment, after the live credit note, never in its way.
			scheduleShadowCreditNotes(updated);
			break;
		}
		default:
			// Unhandled event types are acknowledged so Stripe stops retrying.
			break;
	}
	// A create-a-team payer's sheet waits on the `billing` topic for its first invoice to settle, from
	// a page of another org that the new org's billing triggers never reach (lib/realtime/setup-hint.ts).
	// After the event's writes, so the re-read it prompts sees them; a no-op for a subscription with no
	// setup record, and it never throws.
	const settledSubscription = subscriptionIdOfEvent(event);
	if (settledSubscription) (opts.setupHint ?? emitSetupBillingHint)(settledSubscription);
	return { nudged };
}
