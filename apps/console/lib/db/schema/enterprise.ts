// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise requests (#8079) and Enterprise activation (#8081): what the one contact-sales form
// records, the activation staff send from it, and the trail and outbox of everything done with both.
//
//   enterprise_lead   one row per form sent: who asked (their account and its address), the company,
//                     its size band, what they need, and where staff have got to with it (a status and
//                     an owner). Staff work the queue through the console's platform API.
//   enterprise_activation
//                     one Enterprise contract or pilot staff sent to ONE named admin contact: its
//                     single-use link (only a generation counter is stored; the link is a keyed MAC of
//                     the id and that counter, lib/enterprise-plan/link.ts), the organization it is
//                     bound to, the seats and term from the contract, the countersigned order form, the
//                     billing details the contact gave, and where its plan stands.
//   enterprise_event  the append-only record of every act on a lead or an activation, and the outbox its emails are
//                     written to. An email row carries a `dedupe_key`, so each is written at most once;
//                     the (separately designed) sender stamps `delivered_at`.
//
// States are text with check constraints, not pg enums: enums.ts is owned elsewhere.
//
// TENANCY (programmables.sql): both tables are SERVICE-ROLE ONLY — RLS enabled with no app policy and
// the app role's grants revoked, the plan_gift idiom. A lead names a person and their company, and an
// activation carries billing details and an order form; no tenant may read another's, and staff read
// them only through the platform API. lib/enterprise-plan/ reads and writes them through getServiceDb().

import { sql } from "drizzle-orm";
import { type AnyPgColumn, check, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type {
	EnterpriseBillingDetails,
	EnterpriseEventPayload,
	EnterprisePreviousPlan,
	EnterpriseProHandover,
} from "@/types/jsonb.types";
import { user } from "./auth";
import { organization } from "./organizations";

/** The company-size bands the form offers, smallest first. */
export const ENTERPRISE_COMPANY_SIZES = ["1_10", "11_50", "51_200", "201_1000", "over_1000"] as const;

/** One of `ENTERPRISE_COMPANY_SIZES`. */
export type EnterpriseCompanySize = (typeof ENTERPRISE_COMPANY_SIZES)[number];

/** Where staff have got to with a lead (ruling of 2026-11-28). */
export const ENTERPRISE_LEAD_STATUSES = ["new", "pilot", "contract_sent", "closed"] as const;

/** One of `ENTERPRISE_LEAD_STATUSES`. */
export type EnterpriseLeadStatus = (typeof ENTERPRISE_LEAD_STATUSES)[number];

/** What `enterprise_event` records. */
export const ENTERPRISE_EVENT_KINDS = [
	"lead_created",
	"lead_updated",
	// Outbox: the new lead, to the sales inbox; and the copy to the person who sent the form.
	"lead_received_notice",
	"lead_copy_notice",
	// Activations (#8081).
	"activation_created",
	"activation_resent",
	"activation_revoked",
	"activation_org_bound",
	"activation_order_form_acknowledged",
	"activation_activated",
	"activation_started",
	"pilot_extended",
	"pilot_converted",
	"pilot_ended",
	"pilot_returned",
	// Outbox (#8081): the link to the admin contact; the plan's start, to the contact; the Pro handover,
	// to the sales inbox; a pilot's end and its return to the previous plan, to the contact.
	"activation_link_notice",
	"activation_started_notice",
	"pro_handover_notice",
	"pilot_ended_notice",
	"pilot_returned_notice",
	// Contract end (#8083): 60, 30 and 7 days before, the end itself, and the move to Hobby.
	"contract_ending_notice",
	"contract_ended_notice",
	"contract_lapsed_notice",
	"contract_lapsed",
	// The Pro handover at a contract's start (#8227): the subscription was ended at the provider, or
	// the provider call failed and the activation waits in the staff queue ("Pro still active").
	"pro_handover_ended",
	"pro_handover_failed",
	// Outbox (#8227): the welcome email to the org's owners when Enterprise starts.
	"activation_welcome_notice",
	// The public contact-sales intake (#8227): the confirmation link to the address given, and the
	// confirmation itself, which is when a marketing lead enters the queue.
	"lead_confirmation_notice",
	"lead_confirmed",
] as const;

/** One of `ENTERPRISE_EVENT_KINDS`. */
export type EnterpriseEventKind = (typeof ENTERPRISE_EVENT_KINDS)[number];

/**
 * Where a lead came from (#8227): the console's signed-in form (`in_app`), or the public form on the
 * marketing site (`marketing`), which enters the queue only once its address is confirmed by a link.
 */
export const ENTERPRISE_LEAD_SOURCES = ["in_app", "marketing"] as const;

/** One of `ENTERPRISE_LEAD_SOURCES`. */
export type EnterpriseLeadSource = (typeof ENTERPRISE_LEAD_SOURCES)[number];

/** The longest a free-text answer on the form may be. */
export const ENTERPRISE_NEED_MAX = 2000;

/** What an activation turns on: a signed contract, or a pilot before one. */
export const ENTERPRISE_ACTIVATION_KINDS = ["contract", "pilot"] as const;

/** One of `ENTERPRISE_ACTIVATION_KINDS`. */
export type EnterpriseActivationKind = (typeof ENTERPRISE_ACTIVATION_KINDS)[number];

/**
 * Where an activation stands.
 *   sent        the link is out and has not been used. Past `link_expires_at` it is expired; that is
 *               read from the time, never written.
 *   revoked     staff withdrew it before it was used.
 *   scheduled   the contact activated a contract whose start is still ahead (or whose start is waiting
 *               on the org's Pro subscription to be ended, `pro_handover`).
 *   active      the plan is on the org: a contract inside its term or its grace, a pilot inside its
 *               length or its grace.
 *   converted   a pilot whose org signed: the contract activation carries the plan from here.
 *   ended       over: a pilot that returned the org to its previous plan, or a contract past its grace.
 */
export const ENTERPRISE_ACTIVATION_STATES = ["sent", "revoked", "scheduled", "active", "converted", "ended"] as const;

/** One of `ENTERPRISE_ACTIVATION_STATES`. */
export type EnterpriseActivationState = (typeof ENTERPRISE_ACTIVATION_STATES)[number];

/** Who bound an activation to its organization: staff when they created it, or the contact. */
export const ENTERPRISE_ORG_BINDERS = ["staff", "contact"] as const;

/** One of `ENTERPRISE_ORG_BINDERS`. */
export type EnterpriseOrgBinder = (typeof ENTERPRISE_ORG_BINDERS)[number];

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared here. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

export const enterpriseLead = pgTable(
	"enterprise_lead",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The person who sent the form. Kept as NULL, not deleted, if their account goes. */
		requesterUserId: uuid().references(() => user.id, { onDelete: "set null" }),
		/**
		 * In-app: their account's verified address when they sent it, never a typed one. Marketing: the
		 * work address typed into the public form, which counts only once `confirmed_at` is set.
		 */
		requesterEmail: text().notNull(),
		/** Which form it came from. */
		source: text().$type<EnterpriseLeadSource>().default("in_app").notNull(),
		/**
		 * When a marketing lead's address was confirmed by the emailed link. NULL until then, and NULL for
		 * an in-app lead, whose address was already verified on the account.
		 */
		confirmedAt: timestamp({ withTimezone: true }),
		/** The organization they were in when they sent it, when it was not their personal scope. */
		sourceOrgId: uuid().references(() => organization.id, { onDelete: "set null" }),
		/** The person's name. The public form does not ask for it, so a marketing lead may have none. */
		name: text(),
		company: text().notNull(),
		/** The company-size band. The public form does not ask for it either. */
		companySize: text().$type<EnterpriseCompanySize>(),
		need: text().notNull(),
		status: text().$type<EnterpriseLeadStatus>().default("new").notNull(),
		/** The staff member who owns it (their Access email); NULL while unassigned. */
		ownerEmail: text(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("enterprise_lead_created_idx").on(t.createdAt, t.id),
		index("enterprise_lead_status_idx").on(t.status, t.createdAt),
		index("enterprise_lead_requester_idx").on(t.requesterEmail, t.createdAt),
		check(
			"enterprise_lead_size_known",
			sql.raw(`company_size IS NULL OR company_size IN (${sqlList(ENTERPRISE_COMPANY_SIZES)})`),
		),
		check("enterprise_lead_source_known", sql.raw(`source IN (${sqlList(ENTERPRISE_LEAD_SOURCES)})`)),
		// The in-app form always asks for the name and the size band.
		check("enterprise_lead_in_app_shape", sql`source <> 'in_app' OR (name IS NOT NULL AND company_size IS NOT NULL)`),
		check("enterprise_lead_status_known", sql.raw(`status IN (${sqlList(ENTERPRISE_LEAD_STATUSES)})`)),
		check("enterprise_lead_name_length", sql`char_length(name) BETWEEN 1 AND 200`),
		check("enterprise_lead_company_length", sql`char_length(company) BETWEEN 1 AND 200`),
		check("enterprise_lead_need_length", sql.raw(`char_length(need) BETWEEN 1 AND ${ENTERPRISE_NEED_MAX}`)),
	],
);

export const enterpriseActivation = pgTable(
	"enterprise_activation",
	{
		id: uuid().primaryKey().defaultRandom(),
		kind: text().$type<EnterpriseActivationKind>().notNull(),
		/** The request it was started from, when there was one. */
		leadId: uuid().references(() => enterpriseLead.id, { onDelete: "set null" }),
		/** The `enterprise_contract` it renews, when staff started from one (no FK: a platform table). */
		sourceContractId: uuid(),
		/** For a contract that converts a pilot: that pilot. */
		pilotId: uuid().references((): AnyPgColumn => enterpriseActivation.id, { onDelete: "set null" }),
		/** The one person the link works for: a lower-cased address, matched to a verified account. */
		contactEmail: text().notNull(),
		contactName: text(),
		/** The staff member who owns the deal (their Access email): Cc'd on the contract-end notices. */
		salesOwnerEmail: text().notNull(),
		/** The organization it is for. NULL until bound: staff may leave it for the contact to choose. */
		organizationId: uuid().references(() => organization.id, { onDelete: "set null" }),
		orgBoundBy: text().$type<EnterpriseOrgBinder>(),
		orgBoundAt: timestamp({ withTimezone: true }),
		/** Seats from the contract (or the pilot). Read-only to the contact. */
		seats: integer().notNull(),
		/**
		 * The term. A contract carries it from creation; a pilot gets it when it starts (now, plus
		 * `pilot_days`), and an extension moves its end.
		 */
		termStart: timestamp({ withTimezone: true }),
		termEnd: timestamp({ withTimezone: true }),
		/** A pilot's length in days, extensions included. NULL for a contract. */
		pilotDays: integer(),
		/** The countersigned order form (contract only): its reference, the stored PDF, and its hash. */
		orderFormReference: text(),
		orderFormKey: text(),
		orderFormSha256: text(),
		orderFormBytes: integer(),
		orderFormCountersignedAt: timestamp({ withTimezone: true }),
		orderFormAcknowledgedAt: timestamp({ withTimezone: true }),
		/** Bumped by every resend: the link is a MAC over the id and this, so a resend retires the old link. */
		linkGeneration: integer().default(1).notNull(),
		linkExpiresAt: timestamp({ withTimezone: true }).notNull(),
		state: text().$type<EnterpriseActivationState>().default("sent").notNull(),
		/** What the contact gave at step 2 (contract only). */
		billing: jsonb().$type<EnterpriseBillingDetails>(),
		/** The org's plan columns before a pilot started, which an unsigned pilot returns it to. */
		previousPlan: jsonb().$type<EnterprisePreviousPlan>(),
		/** The org's paid Pro subscription that ends when the contract starts, and its unused time. */
		proHandover: jsonb().$type<EnterpriseProHandover>(),
		/** The `enterprise_contract` row the activation recorded (no FK: a platform table). */
		contractId: uuid(),
		activatedAt: timestamp({ withTimezone: true }),
		activatedByUserId: uuid().references(() => user.id, { onDelete: "set null" }),
		startedAt: timestamp({ withTimezone: true }),
		endedAt: timestamp({ withTimezone: true }),
		revokedAt: timestamp({ withTimezone: true }),
		revokedByEmail: text(),
		createdByEmail: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("enterprise_activation_created_idx").on(t.createdAt, t.id),
		index("enterprise_activation_org_idx").on(t.organizationId),
		index("enterprise_activation_lead_idx").on(t.leadId),
		index("enterprise_activation_state_idx").on(t.state, t.termEnd),
		check("enterprise_activation_kind_known", sql.raw(`kind IN (${sqlList(ENTERPRISE_ACTIVATION_KINDS)})`)),
		check("enterprise_activation_state_known", sql.raw(`state IN (${sqlList(ENTERPRISE_ACTIVATION_STATES)})`)),
		check(
			"enterprise_activation_binder_known",
			sql.raw(`org_bound_by IS NULL OR org_bound_by IN (${sqlList(ENTERPRISE_ORG_BINDERS)})`),
		),
		check("enterprise_activation_seats_positive", sql`seats > 0`),
		check("enterprise_activation_contact_lower", sql`contact_email = lower(contact_email)`),
		check("enterprise_activation_term_order", sql`term_end IS NULL OR term_start IS NULL OR term_end > term_start`),
		// A contract has its term and its order form from the start; a pilot has neither form nor fixed term.
		check(
			"enterprise_activation_contract_shape",
			sql`kind <> 'contract' OR (term_start IS NOT NULL AND term_end IS NOT NULL AND order_form_key IS NOT NULL
				AND order_form_reference IS NOT NULL AND order_form_countersigned_at IS NOT NULL AND pilot_days IS NULL)`,
		),
		check(
			"enterprise_activation_pilot_shape",
			sql`kind <> 'pilot' OR (pilot_days IS NOT NULL AND order_form_key IS NULL AND pilot_id IS NULL)`,
		),
		// Used means bound: nothing past `sent`/`revoked` is without its organization.
		check("enterprise_activation_bound_when_used", sql`state IN ('sent', 'revoked') OR organization_id IS NOT NULL`),
		check("enterprise_activation_revoked_shape", sql`(state = 'revoked') = (revoked_at IS NOT NULL)`),
	],
);

export const enterpriseEvent = pgTable(
	"enterprise_event",
	{
		id: uuid().primaryKey().defaultRandom(),
		kind: text().$type<EnterpriseEventKind>().notNull(),
		leadId: uuid().references(() => enterpriseLead.id, { onDelete: "cascade" }),
		activationId: uuid().references(() => enterpriseActivation.id, { onDelete: "cascade" }),
		organizationId: uuid().references(() => organization.id, { onDelete: "cascade" }),
		/** Who acted: a staff email, or NULL for the person or the system (their id is in the payload). */
		actorEmail: text(),
		payload: jsonb().$type<EnterpriseEventPayload>().notNull(),
		/** Set on an outbox row, so it is written at most once. */
		dedupeKey: text().unique(),
		/** Set by the (future) template sender once it has delivered the row. */
		deliveredAt: timestamp({ withTimezone: true }),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("enterprise_event_undelivered_idx").on(t.kind, t.createdAt).where(sql`delivered_at IS NULL`),
		index("enterprise_event_lead_idx").on(t.leadId),
		index("enterprise_event_activation_idx").on(t.activationId),
		index("enterprise_event_org_idx").on(t.organizationId),
		check("enterprise_event_kind_known", sql.raw(`kind IN (${sqlList(ENTERPRISE_EVENT_KINDS)})`)),
	],
);

export type EnterpriseLead = typeof enterpriseLead.$inferSelect;
export type EnterpriseActivation = typeof enterpriseActivation.$inferSelect;
export type EnterpriseEvent = typeof enterpriseEvent.$inferSelect;
