// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise requests (#8079): what the one contact-sales form records, and the trail and outbox of
// everything done with it.
//
//   enterprise_lead   one row per form sent: who asked (their account and its address), the company,
//                     its size band, what they need, and where staff have got to with it (a status and
//                     an owner). Staff work the queue through the console's platform API.
//   enterprise_event  the append-only record of every act on a lead, and the outbox its emails are
//                     written to. An email row carries a `dedupe_key`, so each is written at most once;
//                     the (separately designed) sender stamps `delivered_at`.
//
// States are text with check constraints, not pg enums: enums.ts is owned elsewhere.
//
// TENANCY (programmables.sql): both tables are SERVICE-ROLE ONLY — RLS enabled with no app policy and
// the app role's grants revoked, the plan_gift idiom. A lead names a person and their company; no
// tenant may read another's, and staff read them only through the platform API. lib/enterprise-plan/
// reads and writes them through getServiceDb().

import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { EnterpriseEventPayload } from "@/types/jsonb.types";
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
] as const;

/** One of `ENTERPRISE_EVENT_KINDS`. */
export type EnterpriseEventKind = (typeof ENTERPRISE_EVENT_KINDS)[number];

/** The longest a free-text answer on the form may be. */
export const ENTERPRISE_NEED_MAX = 2000;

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
		/** Their account's verified address when they sent it: the reply goes here, never to a typed one. */
		requesterEmail: text().notNull(),
		/** The organization they were in when they sent it, when it was not their personal scope. */
		sourceOrgId: uuid().references(() => organization.id, { onDelete: "set null" }),
		name: text().notNull(),
		company: text().notNull(),
		companySize: text().$type<EnterpriseCompanySize>().notNull(),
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
		check("enterprise_lead_size_known", sql.raw(`company_size IN (${sqlList(ENTERPRISE_COMPANY_SIZES)})`)),
		check("enterprise_lead_status_known", sql.raw(`status IN (${sqlList(ENTERPRISE_LEAD_STATUSES)})`)),
		check("enterprise_lead_name_length", sql`char_length(name) BETWEEN 1 AND 200`),
		check("enterprise_lead_company_length", sql`char_length(company) BETWEEN 1 AND 200`),
		check("enterprise_lead_need_length", sql.raw(`char_length(need) BETWEEN 1 AND ${ENTERPRISE_NEED_MAX}`)),
	],
);

export const enterpriseEvent = pgTable(
	"enterprise_event",
	{
		id: uuid().primaryKey().defaultRandom(),
		kind: text().$type<EnterpriseEventKind>().notNull(),
		leadId: uuid().references(() => enterpriseLead.id, { onDelete: "cascade" }),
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
		index("enterprise_event_org_idx").on(t.organizationId),
		check("enterprise_event_kind_known", sql.raw(`kind IN (${sqlList(ENTERPRISE_EVENT_KINDS)})`)),
	],
);

export type EnterpriseLead = typeof enterpriseLead.$inferSelect;
export type EnterpriseEvent = typeof enterpriseEvent.$inferSelect;
