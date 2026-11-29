// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Starting a Paddle checkout: the SERVER creates the transaction and the client only ever opens it by
// id in Paddle.js. Prices come from the configured catalog (or, for a credit pack, a non-catalog price
// on the configured credits product); custom_data is the contract `paddle/events.ts` parses. Nothing a
// browser sends can change what is charged or which org it is for.
//
// The customer, address and business records are pre-created so the overlay opens pre-filled with
// what the payer already declared to us. They are a convenience: Paddle, as merchant of record,
// re-collects and validates what its tax engine needs. A record that cannot be created never blocks
// the sale — the transaction is created without it and Paddle's checkout asks instead.
//
// A DEFERRED FIRST CHARGE (#8019, "keep Pro" while a gift or guest pass holds the org's Pro). Paddle has
// no "start billing on date X" for a new subscription; what it has is a TRIAL on the price: the
// checkout collects the payment method, charges nothing, and creates the subscription `trialing`,
// first billed when the trial ends. A catalog price's trial is fixed, so the line is a NON-CATALOG
// copy of the configured Pro price — read from Paddle at checkout time, so its amounts, currency
// overrides, cycle and tax mode are the catalog's own — plus a trial of whole days that ends at or
// just after the gift (`trialDaysUntil`, rounded UP: the first charge may land a few hours after the
// gift's last moment, never before it, so the two never overlap). The copy carries
// `DEFERRED_PRICE_MARKER` naming the catalog price, which is how ./events.ts recognises it as Pro.

import { z } from "zod";
import { PaddleApiError, type PaddleClient } from "@/lib/billing/paddle/api";
import type { PaddleConfig } from "@/lib/billing/paddle/config";
import { DEFERRED_PRICE_MARKER } from "@/lib/billing/paddle/events";
import type { PurchaseBuyer, PurchaseCustomerRefs, PurchaseItem } from "@/lib/billing/provider/types";
import type { PaddleTransactionCustomData } from "@/types/jsonb.types";

/** A credit pack as the checkout prices it: credits and the USD amount in cents. */
export interface CreditPackPrice {
	credits: number;
	amountCents: number;
}

/** Paddle's interval-and-frequency shape, for a billing cycle and a trial. */
export interface PaddleInterval {
	interval: "day" | "week" | "month" | "year";
	frequency: number;
}

/** A unit price in Paddle's shape: the amount in minor units, as a string. */
export interface PaddleUnitPrice {
	amount: string;
	currency_code: string;
}

/**
 * The deferred-start Pro line: a non-catalog, recurring copy of the configured Pro price with a trial
 * (see the header).
 */
export interface PaddleDeferredPlanItem {
	quantity: number;
	price: {
		name: string;
		description: string;
		product_id: string;
		unit_price: PaddleUnitPrice;
		unit_price_overrides: { country_codes: string[]; unit_price: PaddleUnitPrice }[];
		billing_cycle: PaddleInterval;
		trial_period: PaddleInterval;
		tax_mode: string;
		quantity?: { minimum: number; maximum: number };
		custom_data: { [DEFERRED_PRICE_MARKER]: string };
	};
}

/** One transaction line: a catalog price, or a non-catalog price on one of our products. */
export type PaddleTransactionItem =
	| { price_id: string; quantity: number }
	| PaddleDeferredPlanItem
	| {
			quantity: number;
			price: {
				name: string;
				description: string;
				product_id: string;
				unit_price: { amount: string; currency_code: string };
				tax_mode: "account_setting";
			};
	  };

/** Thrown when the configured catalog cannot price an item (a missing price or product id). */
export class PaddleCatalogError extends Error {
	/** Names what is missing — env var names only, never values. */
	constructor(message: string) {
		super(message);
		this.name = "PaddleCatalogError";
	}
}

/**
 * The transaction lines for a purchase. Plans and AI tiers are catalog prices; Pro is per seat, so
 * its quantity is the seat count (at least 1). A credit pack is one non-catalog line priced in USD
 * on the configured credits product, since the pack sizes live in code (`AI_CREDIT_PACKS`).
 */
export function transactionItems(
	item: PurchaseItem,
	config: Pick<PaddleConfig, "prices" | "products">,
	pack?: CreditPackPrice,
): PaddleTransactionItem[] {
	switch (item.kind) {
		case "plan": {
			const priceId = item.plan === "team" ? config.prices.team : config.prices.enterprise;
			if (!priceId) throw new PaddleCatalogError(`No Paddle price is configured for the ${item.plan} plan.`);
			return [{ price_id: priceId, quantity: item.plan === "team" ? Math.max(1, item.seats ?? 1) : 1 }];
		}
		case "ai_tier": {
			const priceId = item.tier === "ai_plus" ? config.prices.aiPlus : config.prices.aiMax;
			if (!priceId) throw new PaddleCatalogError(`No Paddle price is configured for ${item.tier}.`);
			return [{ price_id: priceId, quantity: 1 }];
		}
		case "credit_pack": {
			const productId = config.products.aiCredits;
			if (!productId) throw new PaddleCatalogError("PADDLE_PRODUCT_AI_CREDITS is not configured.");
			if (!pack || pack.credits !== item.credits) {
				throw new PaddleCatalogError("A credit pack needs its catalog price.");
			}
			const label = `${pack.credits.toLocaleString("en-US")} AI credits`;
			return [
				{
					quantity: 1,
					price: {
						name: label,
						description: `${label} — one-time top-up`,
						product_id: productId,
						unit_price: { amount: String(pack.amountCents), currency_code: "USD" },
						tax_mode: "account_setting",
					},
				},
			];
		}
	}
}

/** The longest trial Paddle accepts, in days (`trial_period.frequency` must be 999 or lower). */
export const MAX_TRIAL_DAYS = 999;

/** One day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The trial, in whole days, that ends at or after `firstChargeAt` counted from `now` — rounded UP, so
 * the first charge is never before `firstChargeAt` (see the header). Null when `firstChargeAt` is not
 * in the future (nothing to defer) or is further out than Paddle allows.
 */
export function trialDaysUntil(firstChargeAt: Date, now: Date): number | null {
	const ms = firstChargeAt.getTime() - now.getTime();
	if (ms <= 0) return null;
	const days = Math.ceil(ms / DAY_MS);
	return days > MAX_TRIAL_DAYS ? null : days;
}

const intervalSchema = z.looseObject({
	interval: z.enum(["day", "week", "month", "year"]),
	frequency: z.number().int().positive(),
});
const unitPriceSchema = z.looseObject({ amount: z.string().regex(/^\d+$/), currency_code: z.string().length(3) });

/** The part of Paddle's price entity the deferred-start line copies. */
const catalogPriceSchema = z.looseObject({
	id: z.string(),
	product_id: z.string().min(1),
	name: z.string().nullish(),
	description: z.string().nullish(),
	billing_cycle: intervalSchema.nullish(),
	trial_period: intervalSchema.nullish(),
	tax_mode: z.string().min(1),
	unit_price: unitPriceSchema,
	unit_price_overrides: z
		.array(z.looseObject({ country_codes: z.array(z.string()), unit_price: unitPriceSchema }))
		.nullish(),
	quantity: z.looseObject({ minimum: z.number().int(), maximum: z.number().int() }).nullish(),
	status: z.string().optional(),
});

/** Paddle's price entity, as the deferred-start line reads it. */
export type PaddleCatalogPrice = z.infer<typeof catalogPriceSchema>;

/**
 * The deferred-start line built from the configured Pro price `catalog` (as Paddle answered it), for
 * `seats` seats and a trial of `trialDays` days. Refuses a catalog price that is not a recurring,
 * trial-less price — copying a trial onto one, or a cycle onto a one-time price, would sell something
 * other than Pro.
 */
export function deferredPlanItem(catalog: PaddleCatalogPrice, seats: number, trialDays: number): PaddleDeferredPlanItem {
	if (!catalog.billing_cycle) throw new PaddleCatalogError("The configured Pro price is not recurring.");
	if (catalog.trial_period) throw new PaddleCatalogError("The configured Pro price already carries a trial.");
	if (catalog.status !== undefined && catalog.status !== "active") {
		throw new PaddleCatalogError("The configured Pro price is not active.");
	}
	const name = catalog.name?.trim() || "Alethia Pro";
	return {
		quantity: Math.max(1, seats),
		price: {
			name,
			description: `${name} — first charge deferred until a gift ends (copy of ${catalog.id})`,
			product_id: catalog.product_id,
			unit_price: { amount: catalog.unit_price.amount, currency_code: catalog.unit_price.currency_code },
			unit_price_overrides: (catalog.unit_price_overrides ?? []).map((o) => ({
				country_codes: [...o.country_codes],
				unit_price: { amount: o.unit_price.amount, currency_code: o.unit_price.currency_code },
			})),
			billing_cycle: { interval: catalog.billing_cycle.interval, frequency: catalog.billing_cycle.frequency },
			trial_period: { interval: "day", frequency: trialDays },
			tax_mode: catalog.tax_mode,
			...(catalog.quantity ? { quantity: { minimum: catalog.quantity.minimum, maximum: catalog.quantity.maximum } } : {}),
			custom_data: { [DEFERRED_PRICE_MARKER]: catalog.id },
		},
	};
}

/**
 * Reads the configured Pro price from Paddle and builds the deferred-start line for `seats` seats,
 * first charged at or just after `firstChargeAt` (see the header).
 */
export async function deferredPlanItems(
	client: PaddleClient,
	config: Pick<PaddleConfig, "prices">,
	input: { seats: number; firstChargeAt: Date; now: Date },
): Promise<PaddleTransactionItem[]> {
	const priceId = config.prices.team;
	if (!priceId) throw new PaddleCatalogError("No Paddle price is configured for the team plan.");
	const trialDays = trialDaysUntil(input.firstChargeAt, input.now);
	if (trialDays === null) throw new PaddleCatalogError("The first charge cannot be deferred to that date.");
	const catalog = await client.request(
		{ method: "GET", path: `/prices/${encodeURIComponent(priceId)}` },
		catalogPriceSchema,
	);
	if (catalog.id !== priceId) throw new PaddleCatalogError("Paddle answered a different price than the configured one.");
	return [deferredPlanItem(catalog, input.seats, trialDays)];
}

/**
 * The custom_data written on a checkout transaction (camelCase, the contract `paddle/events.ts`
 * parses). `plan` names the plan or tier; a credit pack carries `credits` and the buying `userId`,
 * which the webhook needs to grant the pack.
 */
export function checkoutCustomData(input: {
	organizationId: string;
	userId: string;
	item: PurchaseItem;
	commerceOrderId?: string;
}): PaddleTransactionCustomData {
	const base = {
		organizationId: input.organizationId,
		userId: input.userId,
		...(input.commerceOrderId ? { commerceOrderId: input.commerceOrderId } : {}),
	};
	switch (input.item.kind) {
		case "plan":
			return { ...base, kind: "plan", plan: input.item.plan };
		case "ai_tier":
			return { ...base, kind: "ai_tier", plan: input.item.tier };
		case "credit_pack":
			return { ...base, kind: "credit_pack", credits: input.item.credits };
	}
}

const idOnly = z.looseObject({ id: z.string().min(1) });

/** Paddle's 409 detail for an existing customer names its id; the id, or null. */
function existingCustomerIdFrom(err: PaddleApiError): string | null {
	if (err.code !== "customer_already_exists") return null;
	const match = /\bctm_[a-z0-9]+\b/.exec(err.message);
	return match ? match[0] : null;
}

/**
 * The Paddle customer for `email`: the one already on file for the org, else a new one, else (Paddle
 * customers are per e-mail address, so another org's checkout may have made it) the existing one
 * Paddle names in its conflict answer.
 */
export async function ensurePaddleCustomer(
	client: PaddleClient,
	buyer: Pick<PurchaseBuyer, "email" | "name" | "existing">,
): Promise<string> {
	const known = buyer.existing?.customerId;
	if (known) return known;
	try {
		const created = await client.request(
			{
				method: "POST",
				path: "/customers",
				body: { email: buyer.email, ...(buyer.name ? { name: buyer.name } : {}) },
			},
			idOnly,
		);
		return created.id;
	} catch (err) {
		if (err instanceof PaddleApiError) {
			const existing = existingCustomerIdFrom(err);
			if (existing) return existing;
		}
		throw err;
	}
}

/** The address body Paddle takes, from our buyer address. */
function addressBody(address: NonNullable<PurchaseBuyer["address"]>): Record<string, string> {
	const body: Record<string, string> = { country_code: address.countryCode.toUpperCase() };
	if (address.postalCode) body.postal_code = address.postalCode;
	if (address.city) body.city = address.city;
	if (address.line1) body.first_line = address.line1;
	if (address.line2) body.second_line = address.line2;
	if (address.region) body.region = address.region;
	return body;
}

/**
 * The customer's address record: the org's existing one updated to what was just declared, or a new
 * one. Null when the buyer gave no address.
 */
async function ensurePaddleAddress(
	client: PaddleClient,
	customerId: string,
	buyer: Pick<PurchaseBuyer, "address" | "existing">,
): Promise<string | null> {
	if (!buyer.address) return null;
	const body = addressBody(buyer.address);
	const known = buyer.existing?.addressId;
	if (known) {
		const updated = await client.request(
			{ method: "PATCH", path: `/customers/${encodeURIComponent(customerId)}/addresses/${encodeURIComponent(known)}`, body },
			idOnly,
		);
		return updated.id;
	}
	const created = await client.request(
		{ method: "POST", path: `/customers/${encodeURIComponent(customerId)}/addresses`, body },
		idOnly,
	);
	return created.id;
}

/** The customer's business record for an organization buyer; null for a consumer. */
async function ensurePaddleBusiness(
	client: PaddleClient,
	customerId: string,
	buyer: Pick<PurchaseBuyer, "business" | "existing">,
): Promise<string | null> {
	if (!buyer.business) return null;
	const body: Record<string, string> = { name: buyer.business.name };
	if (buyer.business.taxIdentifier) body.tax_identifier = buyer.business.taxIdentifier;
	const known = buyer.existing?.businessId;
	if (known) {
		const updated = await client.request(
			{ method: "PATCH", path: `/customers/${encodeURIComponent(customerId)}/businesses/${encodeURIComponent(known)}`, body },
			idOnly,
		);
		return updated.id;
	}
	const created = await client.request(
		{ method: "POST", path: `/customers/${encodeURIComponent(customerId)}/businesses`, body },
		idOnly,
	);
	return created.id;
}

/**
 * The customer records for a checkout, best effort: each step that fails is logged by the caller's
 * `onSkip` and the checkout continues without it (Paddle's overlay then asks for it). A customer
 * that cannot be created means no address or business either, since both hang off it.
 */
export async function preparePaddleCustomer(
	client: PaddleClient,
	buyer: PurchaseBuyer | undefined,
	onSkip: (step: "customer" | "address" | "business", err: unknown) => void,
): Promise<PurchaseCustomerRefs | null> {
	if (!buyer?.email) return null;
	let customerId: string;
	try {
		customerId = await ensurePaddleCustomer(client, buyer);
	} catch (err) {
		onSkip("customer", err);
		return null;
	}
	let addressId: string | null = null;
	try {
		addressId = await ensurePaddleAddress(client, customerId, buyer);
	} catch (err) {
		onSkip("address", err);
	}
	let businessId: string | null = null;
	// A business without an address cannot be put on a transaction, so it is only made with one.
	if (addressId) {
		try {
			businessId = await ensurePaddleBusiness(client, customerId, buyer);
		} catch (err) {
			onSkip("business", err);
		}
	}
	return { customerId, addressId, businessId };
}

/** The part of Paddle's transaction entity a checkout needs. */
const transactionSchema = z.looseObject({
	id: z.string().regex(/^txn_[a-z0-9]+$/),
	status: z.string(),
	items: z
		.array(z.looseObject({ price: z.looseObject({ id: z.string().min(1), custom_data: z.unknown().optional() }).nullish() }))
		.optional(),
});

/** A checkout transaction as created: its id, and the deferred-start price Paddle made for it, if any. */
export interface CreatedCheckoutTransaction {
	transactionId: string;
	/**
	 * The id Paddle gave the deferred-start line's non-catalog price (see the header); null when the
	 * transaction sold no such line. The order records it, and the webhook accepts that price only for
	 * this order (lib/billing/events/apply.ts, "Deferred").
	 */
	deferredPriceId: string | null;
}

/** Whether a requested line is the deferred-start copy (a non-catalog price carrying the marker). */
function isDeferredItem(item: PaddleTransactionItem): item is PaddleDeferredPlanItem {
	return "price" in item && "trial_period" in item.price;
}

/**
 * The deferred-start price id on a created transaction: the one line whose price carries
 * `DEFERRED_PRICE_MARKER` naming `catalogPriceId`. Throws when Paddle answered none, or more than one,
 * so an order is never left unable to recognise the line it sold.
 */
function deferredPriceIdOf(txn: z.infer<typeof transactionSchema>, catalogPriceId: string): string {
	const marked = z.looseObject({ [DEFERRED_PRICE_MARKER]: z.literal(catalogPriceId) });
	const ids: string[] = [];
	for (const line of txn.items ?? []) {
		const price = line.price;
		if (price && price.id !== catalogPriceId && marked.safeParse(price.custom_data).success) ids.push(price.id);
	}
	const [only] = ids;
	if (ids.length !== 1 || only === undefined) {
		throw new PaddleCatalogError("Paddle did not answer exactly one deferred-start price for the checkout.");
	}
	return only;
}

/**
 * `POST /transactions` for a checkout. Collected automatically (a card in the overlay); the customer
 * records are attached when we have them. Returns the transaction id — the only thing the browser
 * gets — and, for a deferred-start line, the price id Paddle created for it (server-side only).
 */
export async function createCheckoutTransaction(
	client: PaddleClient,
	input: {
		items: PaddleTransactionItem[];
		customData: PaddleTransactionCustomData;
		customer: PurchaseCustomerRefs | null;
	},
): Promise<CreatedCheckoutTransaction> {
	const body: Record<string, unknown> = {
		items: input.items,
		custom_data: input.customData,
		collection_mode: "automatic",
	};
	if (input.customer) {
		body.customer_id = input.customer.customerId;
		if (input.customer.addressId) body.address_id = input.customer.addressId;
		if (input.customer.addressId && input.customer.businessId) body.business_id = input.customer.businessId;
	}
	const txn = await client.request({ method: "POST", path: "/transactions", body }, transactionSchema);
	const deferred = input.items.find(isDeferredItem);
	return {
		transactionId: txn.id,
		deferredPriceId: deferred ? deferredPriceIdOf(txn, deferred.price.custom_data[DEFERRED_PRICE_MARKER]) : null,
	};
}
