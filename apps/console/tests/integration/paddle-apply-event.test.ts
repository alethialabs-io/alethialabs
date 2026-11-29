// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (real Postgres): applyBillingEvent over the Postgres store (lib/billing/events/store.ts).
// The unit suite (tests/lib/billing/apply-billing-event.test.ts) proves the rules over an in-memory
// store; this proves the real store gives them the same answers against the real schema, its CHECK
// constraints (a Paddle id requires billing_provider = 'paddle'; one subscription per slot) and its
// unique keys:
//  1. A first subscription inserts the row; an out-of-order older event is refused; cancel drops the plan.
//  2. A row left by a dead Stripe subscription is switched to Paddle (its Stripe id cleared) without
//     violating organization_billing_stripe_sub_is_stripe.
//  3. The transaction mirror upserts under its own watermark and never moves to another org.
//  4. A credit pack is granted once per transaction and zeroed by a full refund.
//  5. A business id another org holds is never written to a second row (the column is unique).
//  6. A deferred-start line applies only for the order that recorded its price, which the checkout
//     transaction's subscription is then linked to.
//
// Needs `pnpm db:up` (or any migrated Postgres on ALETHIA_DATABASE_URL); skips when unreachable.

import { randomUUID } from "node:crypto";
import { money } from "@repo/format";
import { eq, inArray } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";
import { type ApplyDeps, applyBillingEvent } from "@/lib/billing/events/apply";
import { postgresBillingEventStore } from "@/lib/billing/events/store";
import type {
	AdjustmentEvent,
	SubscriptionUpsertedEvent,
	TransactionCompletedEvent,
} from "@/lib/billing/provider/types";
import { getServiceDb } from "@/lib/db";
import { aiCreditGrant, commerceOrder, organization, organizationBilling, paddleTransaction, user } from "@/lib/db/schema";
import type { PaddleTransactionCustomData } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

const touchedOrgs: string[] = [];
const touchedTxns: string[] = [];
const touchedUsers: string[] = [];

/**
 * Inserts a fresh organization (tracked for teardown). Unless `customer` is null it also gets a
 * billing row holding that Paddle customer — the record that ties an org named only by custom_data
 * to the fixtures' events (`ctm_it`).
 */
async function seedOrg(customer: string | null = "ctm_it"): Promise<string> {
	const id = randomUUID();
	touchedOrgs.push(id);
	await getServiceDb().insert(organization).values({ id, name: `paddle-it-${id.slice(0, 8)}` });
	if (customer) await getServiceDb().insert(organizationBilling).values({ organizationId: id, paddleCustomerId: customer });
	return id;
}

/** A Paddle `commerce_order` of `orgId` naming `transactionId` (and a deferred-start price), as the checkout records one. */
async function seedPaddleOrder(orgId: string, transactionId: string, deferredPriceId: string | null = null): Promise<string> {
	const placedBy = randomUUID();
	touchedUsers.push(placedBy);
	const db = getServiceDb();
	await db.insert(user).values({ id: placedBy, email: `paddle-it-${placedBy}@example.test` });
	const [row] = await db.insert(commerceOrder).values({
		organizationId: orgId,
		placedByUserId: placedBy,
		capacity: "organization",
		authorityAttestation: "owner",
		billingCountry: "DE",
		billingAddress: { line1: "1 Str.", line2: null, city: "Berlin", postalCode: "10115", region: null, country: "DE" },
		vatIdCommunicated: false,
		totalMinorUnits: 1900,
		currency: "usd",
		productId: "team",
		periodDays: 30,
		renewsAutomatically: true,
		cancellationNoticeDays: 0,
		documentVersions: { documents: [] },
		provider: "paddle",
		paddleTransactionId: transactionId,
		paddleDeferredPriceId: deferredPriceId,
	}).returning({ id: commerceOrder.id });
	if (!row) throw new Error("order not seeded");
	return row.id;
}

/** A unique Paddle-style id. */
function pid(prefix: string): string {
	return `${prefix}_it${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

/** The org's billing row. */
async function rowOf(orgId: string) {
	const [row] = await getServiceDb()
		.select()
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, orgId))
		.limit(1);
	return row;
}

/** A time `s` seconds after a fixed origin. */
function at(s: number): Date {
	return new Date(Date.UTC(2026, 10, 25, 10, 0, s));
}

/** Deps over the real store, with the alert sink recorded. */
function deps(): ApplyDeps {
	return { store: postgresBillingEventStore, alert: vi.fn(async () => true), warn: vi.fn() };
}

/** A plan-slot upsert. */
function upsert(orgId: string | null, subscriptionId: string, over: Partial<SubscriptionUpsertedEvent> = {}): SubscriptionUpsertedEvent {
	return {
		provider: "paddle",
		eventId: pid("evt"),
		eventType: "subscription.updated",
		occurredAt: at(0),
		organizationId: orgId,
		kind: "subscription_upserted",
		slot: "plan",
		subscriptionId,
		customerId: "ctm_it",
		plan: "team",
		aiTier: null,
		status: "active",
		seats: 2,
		currentPeriodStart: at(0),
		currentPeriodEnd: at(30 * 86400),
		cancelEffectiveAt: null,
		businessId: null,
		addressId: null,
		...over,
	};
}

/** A completed transaction. */
function completed(transactionId: string, custom: PaddleTransactionCustomData, occurredAt = at(0)): TransactionCompletedEvent {
	touchedTxns.push(transactionId);
	return {
		provider: "paddle",
		eventId: pid("evt"),
		eventType: "transaction.completed",
		occurredAt,
		organizationId: custom.organizationId,
		kind: "transaction_completed",
		transactionId,
		subscriptionId: null,
		customerId: "ctm_it",
		item: custom.kind === "credit_pack" ? { kind: "credit_pack", credits: custom.credits ?? 0 } : null,
		total: money(1900, "EUR"),
		tax: money(0, "EUR"),
		billingPeriodStart: null,
		billingPeriodEnd: null,
		transaction: {
			status: "completed",
			origin: "web",
			subtotal: money(1900, "EUR"),
			tax: money(0, "EUR"),
			total: money(1900, "EUR"),
			invoiceNumber: null,
			billedAt: occurredAt,
			billingPeriodStart: null,
			billingPeriodEnd: null,
			customData: custom,
		},
	};
}

describeIfDb("applyBillingEvent over Postgres", () => {
	afterAll(async () => {
		const db = getServiceDb();
		if (touchedTxns.length > 0) {
			await db.delete(aiCreditGrant).where(inArray(aiCreditGrant.paddle_transaction_id, touchedTxns));
		}
		if (touchedOrgs.length > 0) {
			await db.delete(commerceOrder).where(inArray(commerceOrder.organizationId, touchedOrgs));
			await db.delete(organization).where(inArray(organization.id, touchedOrgs));
		}
		if (touchedUsers.length > 0) await db.delete(user).where(inArray(user.id, touchedUsers));
	});

	it("inserts, refuses an older event, and cancels", async () => {
		const org = await seedOrg();
		const sub = pid("sub");
		const d = deps();
		expect(await applyBillingEvent(upsert(org, sub, { occurredAt: at(10), status: "past_due" }), d)).toEqual({
			outcome: "applied",
		});
		expect((await applyBillingEvent(upsert(org, sub, { occurredAt: at(5) }), d)).outcome).toBe("refused");
		expect(await rowOf(org)).toMatchObject({
			billingProvider: "paddle",
			paddleSubscriptionId: sub,
			status: "past_due",
			plan: "team",
			paddleSubscriptionEventAt: at(10),
		});
		await applyBillingEvent(
			{ provider: "paddle", eventId: pid("evt"), eventType: "subscription.canceled", occurredAt: at(20), organizationId: null, kind: "subscription_canceled", slot: "plan", subscriptionId: sub },
			d,
		);
		expect(await rowOf(org)).toMatchObject({ status: "canceled", plan: "community", currentPeriodEnd: null });
	});

	it("switches a row left by a dead Stripe subscription to Paddle", async () => {
		const org = await seedOrg(null);
		const stripeSub = `sub_stripe_${randomUUID()}`;
		await getServiceDb().insert(organizationBilling).values({
			organizationId: org,
			plan: "community",
			status: "canceled",
			stripeSubscriptionId: stripeSub,
			paddleCustomerId: "ctm_it",
		});
		const sub = pid("sub");
		expect((await applyBillingEvent(upsert(org, sub), deps())).outcome).toBe("applied");
		expect(await rowOf(org)).toMatchObject({
			billingProvider: "paddle",
			stripeSubscriptionId: null,
			paddleSubscriptionId: sub,
			status: "active",
		});
	});

	it("keeps the transaction mirror on its watermark and its org", async () => {
		const org = await seedOrg();
		const other = await seedOrg();
		const txn = pid("txn");
		const d = deps();
		await applyBillingEvent(completed(txn, { organizationId: org, kind: "plan" }, at(10)), d);
		const older = completed(txn, { organizationId: org, kind: "plan" }, at(5));
		expect((await applyBillingEvent({ ...older, kind: "transaction_updated", transaction: { ...older.transaction, status: "paid" } }, d)).outcome).toBe(
			"refused",
		);
		expect((await applyBillingEvent(completed(txn, { organizationId: other, kind: "plan" }, at(20)), d)).outcome).toBe(
			"refused",
		);
		const [row] = await getServiceDb()
			.select()
			.from(paddleTransaction)
			.where(eq(paddleTransaction.paddleTransactionId, txn));
		expect(row).toMatchObject({ organizationId: org, status: "completed", totalMinor: 1900, eventOccurredAt: at(10) });
	});

	it("grants a credit pack once and zeroes it on a full refund", async () => {
		const org = await seedOrg();
		const txn = pid("txn");
		const d = deps();
		const pack: PaddleTransactionCustomData = { organizationId: org, kind: "credit_pack", credits: 5000, userId: randomUUID() };
		await applyBillingEvent(completed(txn, pack), d);
		await applyBillingEvent(completed(txn, pack), d);
		const grants = () => getServiceDb().select().from(aiCreditGrant).where(eq(aiCreditGrant.paddle_transaction_id, txn));
		expect((await grants()).map((g) => g.credits)).toEqual([5000]);
		const refund: AdjustmentEvent = {
			provider: "paddle",
			eventId: pid("evt"),
			eventType: "adjustment.updated",
			occurredAt: at(100),
			organizationId: null,
			kind: "adjustment",
			adjustmentId: pid("adj"),
			transactionId: txn,
			action: "refund",
			status: "approved",
			total: money(1900, "EUR"),
			full: true,
		};
		await applyBillingEvent(refund, d);
		expect((await grants()).map((g) => g.credits)).toEqual([0]);
		const [mirror] = await getServiceDb().select().from(paddleTransaction).where(eq(paddleTransaction.paddleTransactionId, txn));
		expect(mirror?.refundedAt).toEqual(at(100));
	});

	it("mirrors a custom_data org's transaction only when its customer or a Paddle order of its own names it", async () => {
		const bare = await seedOrg(null);
		const ordered = await seedOrg(null);
		const elsewhere = await seedOrg(null);
		const d = deps();
		const unrecorded = pid("txn");
		expect(await applyBillingEvent(completed(unrecorded, { organizationId: bare, kind: "plan" }), d)).toEqual({
			outcome: "refused",
			reason: "unrecorded_org",
		});
		const viaOrder = pid("txn");
		await seedPaddleOrder(ordered, viaOrder);
		expect((await applyBillingEvent(completed(viaOrder, { organizationId: ordered, kind: "plan" }), d)).outcome).toBe("applied");
		// Another org's order for the transaction is not a record of this org.
		const theirs = pid("txn");
		await seedPaddleOrder(ordered, theirs);
		expect((await applyBillingEvent(completed(theirs, { organizationId: elsewhere, kind: "plan" }), d)).outcome).toBe("refused");
		const mirrored = await getServiceDb()
			.select({ id: paddleTransaction.paddleTransactionId, org: paddleTransaction.organizationId })
			.from(paddleTransaction)
			.where(inArray(paddleTransaction.paddleTransactionId, [unrecorded, viaOrder, theirs]));
		expect(mirrored).toEqual([{ id: viaOrder, org: ordered }]);
	});

	it("never writes a business id another org already holds", async () => {
		const a = await seedOrg();
		const b = await seedOrg();
		const biz = pid("biz");
		await applyBillingEvent(upsert(a, pid("sub"), { businessId: biz }), deps());
		expect((await applyBillingEvent(upsert(b, pid("sub"), { businessId: biz }), deps())).outcome).toBe("applied");
		expect((await rowOf(a))?.paddleBusinessId).toBe(biz);
		expect((await rowOf(b))?.paddleBusinessId).toBeNull();
	});

	it("applies a deferred-start line only for the order that recorded its price, and links the subscription", async () => {
		const org = await seedOrg();
		const other = await seedOrg();
		const price = pid("pri");
		const checkout = pid("txn");
		const orderId = await seedPaddleOrder(org, checkout, price);
		const deferred = (o: string | null, sub: string, txn: string) =>
			upsert(o, sub, { eventType: "subscription.created", status: "trialing", transactionId: txn, deferredPriceId: price });

		expect((await applyBillingEvent(deferred(other, pid("sub"), checkout), deps())).outcome).toBe("refused");
		expect((await applyBillingEvent(deferred(org, pid("sub"), pid("txn")), deps())).outcome).toBe("refused");
		const sub = pid("sub");
		expect((await applyBillingEvent(deferred(org, sub, checkout), deps())).outcome).toBe("applied");
		expect(await rowOf(org)).toMatchObject({ plan: "team", status: "trialing", paddleSubscriptionId: sub });
		const [order] = await getServiceDb()
			.select({ sub: commerceOrder.paddleSubscriptionId })
			.from(commerceOrder)
			.where(eq(commerceOrder.id, orderId));
		expect(order?.sub).toBe(sub);
	});
});
