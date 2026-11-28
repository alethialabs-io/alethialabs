// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Gifted plan time (#7984): staff gift codes, the guest passes a paying organization hands out, and
// what a redemption gave the organization that redeemed it.
//
//   plan_gift            a staff-issued, single-use code for a plan and a term. Only a keyed hash of
//                        the code is stored; the code itself is shown once, when it is created.
//   guest_pass           a pass a paying organization issues from its monthly allowance. Same
//                        one-time code discipline as a gift.
//   guest_pass_redeemer  the durable once-per-person record for guest passes, keyed on a keyed hash
//                        of the person's normalised email, so deleting an account and signing up
//                        again does not hand back a pass.
//   plan_credit          one row per redemption: what the organization received, from when to when,
//                        and how it was applied (a grant, an upgrade for the term, or a deferred
//                        renewal).
//   plan_credit_event    the append-only record of every act (created, revoked, redeemed) and the
//                        outbox the due notices are written to. A notice carries a `dedupe_key`, so
//                        each one is written at most once per credit end.
//
// States are text with check constraints, not pg enums: enums.ts is owned elsewhere.
//
// TENANCY (programmables.sql): every table here is SERVICE-ROLE ONLY — RLS enabled with no app
// policy and the app role's grants revoked, the purchase_leases idiom. A code hash, a private staff
// note or a redeemer key is nobody's to read through the app role; lib/gifts/ reads and writes all
// of them through getServiceDb() and answers only what each caller may see.

import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { PlanCreditEventPayload } from "@/types/jsonb.types";
import { user } from "./auth";
import { organization } from "./organizations";

/** The plans a staff gift can carry (Pro is the `team` plan id). */
export const GIFT_PLANS = ["team", "enterprise"] as const;

/** One of `GIFT_PLANS`. */
export type GiftPlan = (typeof GIFT_PLANS)[number];

/** The terms a staff gift can run for, in months. */
export const GIFT_TERM_MONTHS = [1, 3, 12] as const;

/** One of `GIFT_TERM_MONTHS`. */
export type GiftTermMonths = (typeof GIFT_TERM_MONTHS)[number];

/**
 * A code's lifecycle. `issued` until it is redeemed or revoked. An issued code past its
 * `expires_at` is expired; that is read from the time, never written, so nothing has to sweep it.
 */
export const GIFT_CODE_STATUSES = ["issued", "redeemed", "revoked"] as const;

/** One of `GIFT_CODE_STATUSES`. */
export type GiftCodeStatus = (typeof GIFT_CODE_STATUSES)[number];

/** Where a credit came from. */
export const PLAN_CREDIT_SOURCES = ["gift", "guest_pass"] as const;

/** One of `PLAN_CREDIT_SOURCES`. */
export type PlanCreditSource = (typeof PLAN_CREDIT_SOURCES)[number];

/**
 * How a credit was applied (lib/gifts/decide.ts):
 *   granted          the organization had no live plan; the plan was set on its billing row for the term.
 *   extended         it had a live plan with no provider subscription, of the same plan or higher; the
 *                    term end moved out by the term (its next renewal, for an invoiced contract).
 *   upgraded         the gift is a higher plan; the organization holds it for the term, then returns.
 *   renewal_deferred it pays a provider subscription of the same plan or higher; the renewal is to be
 *                    pushed out by the term at the provider (see `providerDeferral`).
 *   queued           a gift or pass of a DIFFERENT plan redeemed while another gift runs: it starts
 *                    when the running one ends, and the credit-notice sweep switches the plan then.
 *                    (One of the same plan simply extends the running one: `extended`.)
 */
export const PLAN_CREDIT_MODES = ["granted", "extended", "upgraded", "renewal_deferred", "queued"] as const;

/** The modes that live on the org's own plan columns (the "own" layer), as opposed to an overlay. */
export const OWN_LAYER_MODES = ["granted", "extended", "queued"] as const satisfies readonly PlanCreditMode[];

/** One of `PLAN_CREDIT_MODES`. */
export type PlanCreditMode = (typeof PLAN_CREDIT_MODES)[number];

/**
 * Where a provider-side renewal deferral stands. `not_needed` when the credit asked for none;
 * `pending` while the provider call is not available (lib/gifts/provider-deferral.ts) — the credit is
 * recorded so the billing side can apply it; `applied` once the provider confirmed it.
 */
export const PROVIDER_DEFERRAL_STATES = ["not_needed", "pending", "applied"] as const;

/** One of `PROVIDER_DEFERRAL_STATES`. */
export type ProviderDeferralState = (typeof PROVIDER_DEFERRAL_STATES)[number];

/** What `plan_credit_event` records. */
export const PLAN_CREDIT_EVENT_KINDS = [
	"gift_created",
	"gift_revoked",
	"gift_redeemed",
	"pass_issued",
	"pass_revoked",
	"pass_redeemed",
	"credit_ending_7d",
	"credit_ending_1d",
	"credit_ended",
	"provider_deferral_pending",
] as const;

/** One of `PLAN_CREDIT_EVENT_KINDS`. */
export type PlanCreditEventKind = (typeof PLAN_CREDIT_EVENT_KINDS)[number];

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared here. */
function sqlList(values: readonly (string | number)[]): string {
	return values.map((v) => (typeof v === "number" ? String(v) : `'${v}'`)).join(", ");
}

export const planCredit = pgTable(
	"plan_credit",
	{
		id: uuid().primaryKey().defaultRandom(),
		organizationId: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		source: text().$type<PlanCreditSource>().notNull(),
		plan: text().$type<GiftPlan>().notNull(),
		mode: text().$type<PlanCreditMode>().notNull(),
		/** The term the credit is for, in days (a month is 30 days). */
		termDays: integer().notNull(),
		/** Seats a granted or queued plan carries onto the billing row. NULL for a flat grant. */
		seats: integer(),
		/** When the credit's plan time began, and when it ends. For a deferral, the deferred window. */
		startsAt: timestamp({ withTimezone: true }).notNull(),
		endsAt: timestamp({ withTimezone: true }).notNull(),
		providerDeferral: text().$type<ProviderDeferralState>().default("not_needed").notNull(),
		/** The person who redeemed it. Kept as NULL, not deleted, if their account goes. */
		redeemedByUserId: uuid().references(() => user.id, { onDelete: "set null" }),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("plan_credit_org_idx").on(t.organizationId, t.endsAt),
		index("plan_credit_ends_idx").on(t.endsAt),
		check("plan_credit_source_known", sql.raw(`source IN (${sqlList(PLAN_CREDIT_SOURCES)})`)),
		check("plan_credit_plan_known", sql.raw(`plan IN (${sqlList(GIFT_PLANS)})`)),
		check("plan_credit_mode_known", sql.raw(`mode IN (${sqlList(PLAN_CREDIT_MODES)})`)),
		check(
			"plan_credit_provider_deferral_known",
			sql.raw(`provider_deferral IN (${sqlList(PROVIDER_DEFERRAL_STATES)})`),
		),
		check("plan_credit_term_positive", sql`term_days > 0`),
		check("plan_credit_seats_positive", sql`seats IS NULL OR seats > 0`),
		check("plan_credit_window", sql`ends_at > starts_at`),
	],
);

export const planGift = pgTable(
	"plan_gift",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** HMAC-SHA256 of the normalised code under the deployment's auth secret (lib/gifts/codes.ts). */
		codeHash: text().notNull().unique(),
		plan: text().$type<GiftPlan>().notNull(),
		termMonths: integer().$type<GiftTermMonths>().notNull(),
		/** Seats the gift carries onto a granted plan. NULL for a flat grant. */
		seats: integer(),
		/** Staff's private note. Never returned to the person redeeming. */
		note: text(),
		status: text().$type<GiftCodeStatus>().default("issued").notNull(),
		/** An issued code past this instant is expired and cannot be redeemed. */
		expiresAt: timestamp({ withTimezone: true }).notNull(),
		/** The verified Access email of the staff member who created it (staff are not console users). */
		createdByEmail: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		revokedByEmail: text(),
		revokedAt: timestamp({ withTimezone: true }),
		redeemedAt: timestamp({ withTimezone: true }),
		redeemedByUserId: uuid().references(() => user.id, { onDelete: "set null" }),
		redeemedOrgId: uuid().references(() => organization.id, { onDelete: "set null" }),
		creditId: uuid().references(() => planCredit.id, { onDelete: "set null" }),
	},
	(t) => [
		index("plan_gift_status_idx").on(t.status, t.createdAt),
		check("plan_gift_plan_known", sql.raw(`plan IN (${sqlList(GIFT_PLANS)})`)),
		check("plan_gift_term_known", sql.raw(`term_months IN (${sqlList(GIFT_TERM_MONTHS)})`)),
		check("plan_gift_status_known", sql.raw(`status IN (${sqlList(GIFT_CODE_STATUSES)})`)),
		check("plan_gift_seats_positive", sql`seats IS NULL OR seats > 0`),
		check("plan_gift_note_length", sql`note IS NULL OR char_length(note) <= 2000`),
		// A revoked gift says who revoked it and when; a redeemed one says when. Neither, otherwise.
		check(
			"plan_gift_revoked_shape",
			sql`(status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by_email IS NOT NULL)`,
		),
		check("plan_gift_redeemed_shape", sql`(status = 'redeemed') = (redeemed_at IS NOT NULL)`),
	],
);

export const guestPass = pgTable(
	"guest_pass",
	{
		id: uuid().primaryKey().defaultRandom(),
		codeHash: text().notNull().unique(),
		senderOrgId: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		issuedByUserId: uuid().references(() => user.id, { onDelete: "set null" }),
		/** The calendar month (UTC) whose allowance the pass was issued from, as `YYYY-MM`. */
		allowanceMonth: text().notNull(),
		status: text().$type<GiftCodeStatus>().default("issued").notNull(),
		expiresAt: timestamp({ withTimezone: true }).notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		revokedAt: timestamp({ withTimezone: true }),
		redeemedAt: timestamp({ withTimezone: true }),
		/** The redeeming organization. Never returned to the sender (lib/gifts/guest-passes.ts). */
		redeemedOrgId: uuid().references(() => organization.id, { onDelete: "set null" }),
		creditId: uuid().references(() => planCredit.id, { onDelete: "set null" }),
	},
	(t) => [
		index("guest_pass_sender_month_idx").on(t.senderOrgId, t.allowanceMonth),
		check("guest_pass_status_known", sql.raw(`status IN (${sqlList(GIFT_CODE_STATUSES)})`)),
		check("guest_pass_month_shape", sql`allowance_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
		check("guest_pass_revoked_shape", sql`(status = 'revoked') = (revoked_at IS NOT NULL)`),
		check("guest_pass_redeemed_shape", sql`(status = 'redeemed') = (redeemed_at IS NOT NULL)`),
	],
);

export const guestPassRedeemer = pgTable("guest_pass_redeemer", {
	/** HMAC of the person's normalised email (lib/gifts/codes.ts `personKey`). Never the address. */
	personKey: text().primaryKey(),
	passId: uuid().references(() => guestPass.id, { onDelete: "set null" }),
	redeemedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

export const planCreditEvent = pgTable(
	"plan_credit_event",
	{
		id: uuid().primaryKey().defaultRandom(),
		kind: text().$type<PlanCreditEventKind>().notNull(),
		organizationId: uuid().references(() => organization.id, { onDelete: "cascade" }),
		creditId: uuid().references(() => planCredit.id, { onDelete: "cascade" }),
		giftId: uuid().references(() => planGift.id, { onDelete: "cascade" }),
		passId: uuid().references(() => guestPass.id, { onDelete: "cascade" }),
		/** Who acted: a staff email, or NULL for the person/system (their id is in the payload). */
		actorEmail: text(),
		payload: jsonb().$type<PlanCreditEventPayload>().notNull(),
		/** Set on a notice, so it is written at most once per credit end. */
		dedupeKey: text().unique(),
		/** Set by the (future) template sender once it has delivered the notice. */
		deliveredAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("plan_credit_event_undelivered_idx").on(t.kind, t.createdAt).where(sql`delivered_at IS NULL`),
		index("plan_credit_event_org_idx").on(t.organizationId),
		check("plan_credit_event_kind_known", sql.raw(`kind IN (${sqlList(PLAN_CREDIT_EVENT_KINDS)})`)),
	],
);

export type PlanGift = typeof planGift.$inferSelect;
export type GuestPass = typeof guestPass.$inferSelect;
export type PlanCredit = typeof planCredit.$inferSelect;
export type PlanCreditEvent = typeof planCreditEvent.$inferSelect;
