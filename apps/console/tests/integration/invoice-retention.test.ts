// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #9138, Наредба Н-18 Прил. 29 т. 2: the e-shop's order and payment record is complete and intact.
// Against real Postgres, because every guarantee here is a trigger in programmables.sql and binds the
// BYPASSRLS service role too — the role every billing writer uses:
//
//   1. RETENTION. Deleting an organization leaves its `invoice` and `commerce_order` rows; neither
//      table admits DELETE or TRUNCATE; an INSERT must still name an existing organization.
//   2. FIXED ONCE PAID. A paid invoice's organization, Stripe ids, amount, currency and paid time
//      never change; the фактура number and the tax snapshot are written once. An order's terms never
//      change. The writes the billing code performs today (фактура bookkeeping, the snapshot, status
//      flips, an order's cancellation) still succeed.
//   3. RECORDED STATUS. Every status an invoice holds is in `invoice_status_event`, forward only, and
//      that history is append-only and written by the trigger alone.
//
// Teardown removes the fixtures with the triggers off (purgeRetainedRows), the one exemption.

import { randomUUID } from "node:crypto";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { setInvoiceStatus } from "@/lib/billing/invoices";
import { getServiceDb, withOwnerScope } from "@/lib/db";
import {
	commerceOrder,
	type InvoiceInsert,
	invoice,
	invoiceStatusEvent,
	organization,
	user,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, purgeRetainedRows, refusalText } from "./db";

describeIfDb("invoice and commerce_order: retained and fixed once paid (#9138)", () => {
	const orgs: string[] = [];
	const users: string[] = [];

	/** A fresh organization. */
	async function seedOrg(): Promise<string> {
		const id = randomUUID();
		orgs.push(id);
		await getServiceDb().insert(organization).values({ id, name: `retention-it-${id.slice(0, 8)}` });
		return id;
	}

	/** A paid invoice of `orgId`, as the Stripe mirror writes one; returns the row. */
	async function seedInvoice(orgId: string, over: Partial<InvoiceInsert> = {}) {
		const [row] = await getServiceDb()
			.insert(invoice)
			.values({
				organizationId: orgId,
				stripeInvoiceId: `in_it9138_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
				stripeCustomerId: "cus_it9138",
				status: "paid",
				amountTotal: 2900,
				currency: "eur",
				paidAt: new Date("2027-01-10T09:00:00Z"),
				facturaStatus: "pending",
				...over,
			})
			.returning();
		if (!row) throw new Error("invoice not seeded");
		return row;
	}

	/** A Stripe order of `orgId`, as the checkout records one; returns its id. */
	async function seedOrder(orgId: string): Promise<string> {
		const placedBy = randomUUID();
		users.push(placedBy);
		await getServiceDb().insert(user).values({ id: placedBy, email: `retention-it-${placedBy}@example.test` });
		const [row] = await getServiceDb()
			.insert(commerceOrder)
			.values({
				organizationId: orgId,
				placedByUserId: placedBy,
				capacity: "organization",
				authorityAttestation: "owner",
				billingCountry: "DE",
				billingAddress: { line1: "1 Str.", line2: null, city: "Berlin", postalCode: "10115", region: null, country: "DE" },
				vatIdCommunicated: false,
				totalMinorUnits: 2900,
				currency: "eur",
				productId: "pro",
				periodDays: 30,
				renewsAutomatically: true,
				cancellationNoticeDays: 0,
				documentVersions: { documents: [] },
			})
			.returning({ id: commerceOrder.id });
		if (!row) throw new Error("order not seeded");
		return row.id;
	}

	/** The invoice's status history, oldest first. */
	async function history(invoiceId: string) {
		return getServiceDb()
			.select({ from: invoiceStatusEvent.fromStatus, to: invoiceStatusEvent.toStatus })
			.from(invoiceStatusEvent)
			.where(eq(invoiceStatusEvent.invoiceId, invoiceId))
			.orderBy(asc(invoiceStatusEvent.id));
	}

	let ORG = "";
	beforeAll(async () => {
		ORG = await seedOrg();
	});

	afterAll(async () => {
		await purgeRetainedRows(orgs);
		await getServiceDb().delete(organization).where(inArray(organization.id, orgs));
		if (users.length) await getServiceDb().delete(user).where(inArray(user.id, users));
	});

	// ── 1. Retention ─────────────────────────────────────────────────────────────────────────────
	it("keeps a paid invoice and its order when the organization is deleted", async () => {
		const doomed = await seedOrg();
		const inv = await seedInvoice(doomed);
		const orderId = await seedOrder(doomed);

		await getServiceDb().delete(organization).where(eq(organization.id, doomed));

		const [gone] = await getServiceDb().select().from(organization).where(eq(organization.id, doomed));
		expect(gone).toBeUndefined();
		const [kept] = await getServiceDb().select().from(invoice).where(eq(invoice.id, inv.id));
		expect(kept).toMatchObject({
			organizationId: doomed,
			stripeInvoiceId: inv.stripeInvoiceId,
			amountTotal: 2900,
			currency: "eur",
			status: "paid",
		});
		const [order] = await getServiceDb()
			.select({ id: commerceOrder.id, org: commerceOrder.organizationId })
			.from(commerceOrder)
			.where(eq(commerceOrder.id, orderId));
		expect(order).toEqual({ id: orderId, org: doomed });
	});

	it("refuses an invoice or an order for an organization that does not exist", async () => {
		const ghost = randomUUID();
		expect(await refusalText(() => seedInvoice(ghost))).toMatch(
			/invoice names organization .* which does not exist/,
		);
		expect(await refusalText(() => seedOrder(ghost))).toMatch(
			/commerce_order names organization .* which does not exist/,
		);
	});

	it("refuses a DELETE of a paid invoice, even from the service role", async () => {
		const inv = await seedInvoice(ORG);
		expect(
			await refusalText(() => getServiceDb().delete(invoice).where(eq(invoice.id, inv.id))),
		).toMatch(/invoice is a retained payment record: DELETE is not permitted/);
		const [still] = await getServiceDb().select({ id: invoice.id }).from(invoice).where(eq(invoice.id, inv.id));
		expect(still?.id).toBe(inv.id);
	});

	it("refuses a TRUNCATE of invoice and of commerce_order", async () => {
		expect(await refusalText(() => getServiceDb().execute(sql`truncate table public.invoice cascade`))).toMatch(
			/TRUNCATE is not permitted/,
		);
		expect(
			await refusalText(() => getServiceDb().execute(sql`truncate table public.commerce_order`)),
		).toMatch(/commerce_order is a retained order record: TRUNCATE is not permitted/);
	});

	// ── 2. Fixed once paid ───────────────────────────────────────────────────────────────────────
	const FIXED: [string, Partial<InvoiceInsert>, RegExp][] = [
		["amount", { amountTotal: 1 }, /amount_total cannot be changed/],
		["currency", { currency: "usd" }, /currency cannot be changed/],
		["paid time", { paidAt: new Date("2027-02-01T00:00:00Z") }, /paid_at cannot be changed/],
		["Stripe invoice id", { stripeInvoiceId: "in_it9138_rewritten" }, /stripe_invoice_id cannot be changed/],
		["Stripe customer id", { stripeCustomerId: "cus_other" }, /stripe_customer_id cannot be changed/],
		["organization", { organizationId: randomUUID() }, /organization_id cannot be changed/],
	];
	for (const [what, patch, message] of FIXED) {
		it(`refuses an UPDATE of a paid invoice's ${what}, even from the service role`, async () => {
			const inv = await seedInvoice(ORG);
			const text = await refusalText(() =>
				getServiceDb().update(invoice).set(patch).where(eq(invoice.id, inv.id)),
			);
			expect(text).toMatch(message);
			expect(text).toMatch(/corrected by a credit note/);
		});
	}

	it("admits the writes the billing code makes: фактура bookkeeping and the tax snapshot, once", async () => {
		const inv = await seedInvoice(ORG);
		const db = getServiceDb();
		// The sweeper's alert claim, then markIssued (number, PDF, status) — as lib/billing/factura/sweeper.ts.
		await db.update(invoice).set({ facturaAlertedAt: new Date() }).where(eq(invoice.id, inv.id));
		await db
			.update(invoice)
			.set({ number: "0000000042", pdfKey: "invoices/x.pdf", facturaStatus: "issued", updatedAt: new Date() })
			.where(eq(invoice.id, inv.id));
		// The snapshot, as lib/billing/invoice-facts.ts writes it, and a replay writing the same values.
		const snapshot: Partial<InvoiceInsert> = { customerCountry: "DE", payerCapacity: "organization", vatIdGiven: false };
		await db.update(invoice).set(snapshot).where(eq(invoice.id, inv.id));
		await db.update(invoice).set({ ...snapshot, number: "0000000042" }).where(eq(invoice.id, inv.id));
		// A replayed mirror re-derives the service period and re-sets the document pointers.
		await db
			.update(invoice)
			.set({ periodStart: new Date("2027-01-01T00:00:00Z"), hostedInvoiceUrl: "https://stripe.test/h" })
			.where(eq(invoice.id, inv.id));

		expect(
			await refusalText(() => db.update(invoice).set({ number: "0000000043" }).where(eq(invoice.id, inv.id))),
		).toMatch(/number cannot be changed/);
		expect(
			await refusalText(() => db.update(invoice).set({ customerCountry: "FR" }).where(eq(invoice.id, inv.id))),
		).toMatch(/customer_country cannot be changed/);
	});

	// ── 3. The recorded, forward-only status ─────────────────────────────────────────────────────
	it("records the mirrored status and each transition setInvoiceStatus makes, and only forward", async () => {
		const inv = await seedInvoice(ORG);
		expect(await history(inv.id)).toEqual([{ from: null, to: "paid" }]);

		await setInvoiceStatus(inv.stripeInvoiceId, "refunded");
		await setInvoiceStatus(inv.stripeInvoiceId, "refunded"); // a replayed refund: no second event
		await setInvoiceStatus(inv.stripeInvoiceId, "void");
		// A late refund event for an invoice already void moves nothing.
		await setInvoiceStatus(inv.stripeInvoiceId, "refunded");

		const [row] = await getServiceDb().select({ status: invoice.status }).from(invoice).where(eq(invoice.id, inv.id));
		expect(row?.status).toBe("void");
		expect(await history(inv.id)).toEqual([
			{ from: null, to: "paid" },
			{ from: "paid", to: "refunded" },
			{ from: "refunded", to: "void" },
		]);
	});

	it("refuses moving a status backwards, even from the service role", async () => {
		const inv = await seedInvoice(ORG);
		await getServiceDb().update(invoice).set({ status: "refunded" }).where(eq(invoice.id, inv.id));
		expect(
			await refusalText(() =>
				getServiceDb().update(invoice).set({ status: "paid" }).where(eq(invoice.id, inv.id)),
			),
		).toMatch(/status refunded → paid is not permitted/);
	});

	it("keeps the status history append-only and written by the trigger alone", async () => {
		const inv = await seedInvoice(ORG);
		const db = getServiceDb();
		expect(
			await refusalText(() =>
				db.insert(invoiceStatusEvent).values({ invoiceId: inv.id, fromStatus: "paid", toStatus: "refunded" }),
			),
		).toMatch(/invoice_status_event is append-only .*: INSERT is not permitted/);
		expect(
			await refusalText(() =>
				db.update(invoiceStatusEvent).set({ toStatus: "void" }).where(eq(invoiceStatusEvent.invoiceId, inv.id)),
			),
		).toMatch(/UPDATE is not permitted/);
		expect(
			await refusalText(() => db.delete(invoiceStatusEvent).where(eq(invoiceStatusEvent.invoiceId, inv.id))),
		).toMatch(/DELETE is not permitted/);
		expect(await history(inv.id)).toEqual([{ from: null, to: "paid" }]);
	});

	// ── The order ────────────────────────────────────────────────────────────────────────────────
	it("fixes an order's terms but admits its cancellation and a provider id written once", async () => {
		const orderId = await seedOrder(ORG);
		const db = getServiceDb();
		expect(
			await refusalText(() =>
				db.update(commerceOrder).set({ totalMinorUnits: 1 }).where(eq(commerceOrder.id, orderId)),
			),
		).toMatch(/total_minor_units cannot be changed/);
		expect(
			await refusalText(() =>
				db.update(commerceOrder).set({ billingCountry: "FR" }).where(eq(commerceOrder.id, orderId)),
			),
		).toMatch(/billing_country cannot be changed/);

		// As lib/billing/paid-order.ts and app/server/actions/consumer-rights.ts write them.
		await db
			.update(commerceOrder)
			.set({ stripeSubscriptionId: "sub_it9138", updatedAt: new Date() })
			.where(eq(commerceOrder.id, orderId));
		const now = new Date();
		await db
			.update(commerceOrder)
			.set({ state: "cancelled", cancelledAt: now, accessEndsAt: now, updatedAt: now })
			.where(eq(commerceOrder.id, orderId));
		expect(
			await refusalText(() =>
				db.update(commerceOrder).set({ stripeSubscriptionId: "sub_other" }).where(eq(commerceOrder.id, orderId)),
			),
		).toMatch(/stripe_subscription_id cannot be changed/);
		expect(
			await refusalText(() => db.delete(commerceOrder).where(eq(commerceOrder.id, orderId))),
		).toMatch(/commerce_order is a retained order record: DELETE is not permitted/);
	});

	// ── The app role ─────────────────────────────────────────────────────────────────────────────
	it.skipIf(!APP_ROLE_DISTINCT)("the app role cannot write an invoice or read its history", async () => {
		const inv = await seedInvoice(ORG);
		expect(
			await refusalText(() =>
				withOwnerScope(ORG, (tx) => tx.update(invoice).set({ description: "x" }).where(eq(invoice.id, inv.id))),
			),
		).toMatch(/permission denied/);
		expect(
			await refusalText(() =>
				withOwnerScope(ORG, (tx) => tx.select().from(invoiceStatusEvent).where(eq(invoiceStatusEvent.invoiceId, inv.id))),
			),
		).toMatch(/permission denied/);
	});
});
