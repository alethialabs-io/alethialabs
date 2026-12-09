// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Contract formation and consumer-rights records (#2372).
//
// These two tables are EVIDENCE, not application state. They answer the questions that arrive
// months later from a customer, an auditor or a consumer-protection authority — "what exactly did
// this person agree to, when, and as whom?" — and they answer them without depending on Stripe
// still holding a session or on the marketing site still rendering the same words.
//
// Two design rules follow from that, and both are load-bearing:
//
//  1. **Everything is snapshotted, nothing is joined for the facts that mattered at the time.** The
//     document version AND its content hash are copied in; the price, currency, country and
//     capacity are copied in. A record that resolves `LEGAL_DOCUMENTS` at read time would silently
//     re-describe the past every time the copy changes.
//  2. **Rows are append-only in spirit.** Nothing here is updated to erase what it said; an order's
//     lifecycle moves forward through `state` and the withdrawal/cancellation columns record what
//     happened rather than replacing it.

import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type {
	CommerceBillingAddress,
	CommerceDocumentVersions,
	LegalAcceptanceEvidence,
} from "@/types/jsonb.types";
import { type BillingProviderId, billingProviderSqlList } from "./billing-provider";
import {
	commerceOrderState,
	legalAcceptanceContext,
	payerCapacity,
	performanceStart,
} from "./enums";
import { organization } from "./organizations";
import { user } from "./auth";

/**
 * One acceptance of one legal document by one user.
 *
 * NOT unique per (user, document): a new version needs a new acceptance, and the old row must
 * survive to prove what was agreed before. "Has this user accepted the CURRENT terms?" is therefore
 * a query for a row at the current version, never a boolean on the user.
 *
 * `organizationId` is nullable because the first acceptance happens at signup, before any org
 * exists — and requiring one there would either block signup or invent a placeholder org.
 */
export const legalAcceptance = pgTable(
	"legal_acceptance",
	{
		id: uuid().primaryKey().defaultRandom(),
		userId: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: uuid().references(() => organization.id, {
			onDelete: "cascade",
		}),
		/** The document id from @repo/legal LEGAL_DOCUMENTS (`terms`, …). */
		documentId: text().notNull(),
		/** SNAPSHOT of the version accepted. Never resolved at read time. */
		documentVersion: text().notNull(),
		/** SNAPSHOT of the sealed content hash — what makes the version reproducible. */
		documentHash: text().notNull(),
		/** The locale the document was presented in, e.g. `en` or `bg-BG`. */
		locale: text().notNull(),
		context: legalAcceptanceContext().notNull(),
		acceptedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/**
		 * Request evidence: the IP and user agent that submitted the acceptance.
		 *
		 * Personal data, and kept deliberately narrow for that reason — it is the minimum that makes
		 * an acceptance attributable, and it is retained under the same schedule as the contract it
		 * evidences (docs/legal/). Typed, never `Record<string, unknown>`.
		 */
		evidence: jsonb().$type<LegalAcceptanceEvidence>().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		// The hot path is "does this user have a row at the current version of this document?", asked
		// on every request that passes the acceptance gate.
		index("legal_acceptance_user_document_idx").on(
			t.userId,
			t.documentId,
			t.documentVersion,
		),
		index("legal_acceptance_org_idx").on(t.organizationId),
	],
);

export type LegalAcceptance = typeof legalAcceptance.$inferSelect;
export type LegalAcceptanceInsert = typeof legalAcceptance.$inferInsert;

/**
 * One paid order, recorded at the moment it is placed.
 *
 * This is the "capture payer capacity, authority, address, price and applicable documents" half of
 * the commerce duties, and the reason it is a table rather than Stripe metadata is that Stripe
 * cannot hold the facts that are ABOUT the contract rather than the payment: which capacity the
 * payer declared, whether they claimed authority to bind an organization, which document versions
 * were in force, and — for a consumer — the two withdrawal choices whose absence decides whether a
 * single cent may be retained on withdrawal.
 */
export const commerceOrder = pgTable(
	"commerce_order",
	{
		id: uuid().primaryKey().defaultRandom(),
		/**
		 * The organization the order was placed for. Deliberately not a foreign key (#9138), as
		 * `invoice` and `factura`: the order is a statutory record kept for the accounting period, so a
		 * cascade must not delete it with the organization and a restrict must not block that deletion.
		 * An INSERT is still checked against `organization` by a trigger (programmables.sql).
		 */
		organizationId: uuid().notNull(),
		/** The user who placed it. Retained even if they later leave the org. */
		placedByUserId: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		state: commerceOrderState().default("placed").notNull(),

		// ── Who is paying, and under what authority ──────────────────────────────────────────────
		capacity: payerCapacity().notNull(),
		/**
		 * For an `organization` order: the payer's attestation that they can bind it, in their own
		 * submitted form (role/title). Null for a consumer order, where there is nothing to bind.
		 */
		authorityAttestation: text(),
		/** ISO 3166-1 alpha-2, upper-case. Decides the paid-market cell and the tax treatment. */
		billingCountry: text().notNull(),
		/** SNAPSHOT of the billing address as given. Typed; never a loose record. */
		billingAddress: jsonb().$type<CommerceBillingAddress>().notNull(),
		/** VAT/tax id, when supplied. Optional by law and by design — never a gate on paying. */
		taxId: text(),
		/**
		 * Whether the buyer communicated a VAT number for this order (#7321, Early Access) — the
		 * record behind "no VAT number given", which decides the order's paid-market cell and its
		 * place of supply. Kept apart from `taxId` because it is the FACT that was declared, not
		 * the value: a buyer who declared "no VAT number" must read `false` here even if a tax id
		 * of another kind is on file.
		 *
		 * NOT NULL with NO default, so the insert type makes every writer state it: a default of
		 * `false` would let a writer that forgot the field record "no VAT number given" for a buyer
		 * who gave one. Adding it without a default is safe only because nothing inserts into this
		 * table yet (the first writer is the Early Access gate, EA-2).
		 */
		vatIdCommunicated: boolean().notNull(),

		// ── What was charged ─────────────────────────────────────────────────────────────────────
		/** TOTAL, TAX-INCLUSIVE, in minor units. The figure the consumer must be shown before
		 *  ordering — storing a net amount here would make the record disagree with the duty. */
		totalMinorUnits: integer().notNull(),
		currency: text().notNull(),
		/** The plan or product ordered, as the product names it. */
		productId: text().notNull(),
		/** Length of the billed period in days — the denominator of the withdrawal proportion. */
		periodDays: integer().notNull(),
		/** Renewal facts, stated at order time: whether it renews and on what notice. Both are
		 *  pre-contractual information a consumer must be given BEFORE ordering (CRD art. 6), so
		 *  they are snapshotted here rather than resolved from the plan catalogue later. */
		renewsAutomatically: boolean().notNull(),
		cancellationNoticeDays: integer().notNull(),

		// ── The documents in force, snapshotted ──────────────────────────────────────────────────
		documentVersions: jsonb().$type<CommerceDocumentVersions>().notNull(),

		// ── Consumer rights (null for an organization order) ─────────────────────────────────────
		/** Whether the consumer asked for performance to start inside the withdrawal period. */
		performanceStart: performanceStart(),
		/**
		 * Whether they ALSO acknowledged owing a proportion of the price on withdrawal.
		 *
		 * Stored separately from `performanceStart` because the two are separate legal acts and the
		 * missing one has a price: a consumer who requested immediate performance WITHOUT this
		 * acknowledgement can withdraw and owe nothing at all (CRD art. 14(3)). Folding them into one
		 * boolean would make that unrecoverable.
		 */
		proportionalChargeAcknowledgedAt: timestamp({ withTimezone: true }),
		/** When the statutory withdrawal period expires. */
		withdrawalPeriodEndsAt: timestamp({ withTimezone: true }),
		withdrawnAt: timestamp({ withTimezone: true }),
		/** What was retained and refunded on withdrawal, in minor units. */
		withdrawalRetainedMinorUnits: integer(),
		withdrawalRefundMinorUnits: integer(),

		// ── Ordinary cancellation (a different fact, with different money) ───────────────────────
		cancelledAt: timestamp({ withTimezone: true }),
		/** When access actually ends — the paid period's end, never the cancellation instant. */
		accessEndsAt: timestamp({ withTimezone: true }),

		/**
		 * The payment provider this order was placed through. Rows written before Paddle are
		 * Stripe's, hence the default; a Paddle writer sets `paddle` (and a Paddle id requires it).
		 */
		provider: text().$type<BillingProviderId>().default("stripe").notNull(),
		/** Stripe linkage, when the order reached a payment. */
		stripeSubscriptionId: text(),
		stripePaymentIntentId: text(),
		/** Paddle linkage: the checkout transaction, and the subscription it created (if any). */
		paddleTransactionId: text(),
		paddleSubscriptionId: text(),
		/**
		 * The non-catalog price the checkout created for a deferred-start Pro line (#8019), when the
		 * order sold one. The webhook accepts a line on that price only for this order's transaction or
		 * subscription (lib/billing/events/apply.ts, "Deferred"). Unique: Paddle creates one per transaction.
		 */
		paddleDeferredPriceId: text(),

		placedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("commerce_order_org_idx").on(t.organizationId),
		index("commerce_order_state_idx").on(t.state),
		index("commerce_order_subscription_idx").on(t.stripeSubscriptionId),
		index("commerce_order_paddle_subscription_idx").on(t.paddleSubscriptionId),
		uniqueIndex("commerce_order_paddle_deferred_price_idx")
			.on(t.paddleDeferredPriceId)
			.where(sql`paddle_deferred_price_id IS NOT NULL`),
		check(
			"commerce_order_provider_known",
			sql.raw(`provider IN (${billingProviderSqlList()})`),
		),
		// A provider's ids only on that provider's order.
		check(
			"commerce_order_stripe_ids_are_stripe",
			sql`(stripe_subscription_id IS NULL AND stripe_payment_intent_id IS NULL) OR provider = 'stripe'`,
		),
		check(
			"commerce_order_paddle_ids_are_paddle",
			sql`(paddle_transaction_id IS NULL AND paddle_subscription_id IS NULL AND paddle_deferred_price_id IS NULL) OR provider = 'paddle'`,
		),
	],
);

export type CommerceOrder = typeof commerceOrder.$inferSelect;
export type CommerceOrderInsert = typeof commerceOrder.$inferInsert;

/** Re-exported from the JSONB type module so a consumer of this schema gets the shapes with it. */
export type {
	CommerceBillingAddress,
	CommerceDocumentVersions,
	LegalAcceptanceEvidence,
} from "@/types/jsonb.types";
