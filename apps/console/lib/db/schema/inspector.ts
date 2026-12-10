// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inspector access to the e-shop records (#9136; Наредба Н-18, чл. 52с, ал. 3): during a control
// procedure under ДОПК a revenue authority may ask for full read access to the e-shop's records. A
// platform admin records that access as a grant; every read made under it is logged.
//
//   inspector_grant     one row per grant: the person (their verified Access email and name), the
//                       requesting authority and its reference, and the expiry. Access ends at
//                       `expires_at` without anyone acting; an admin may end it earlier by setting
//                       `revoked_at` once. Nothing else about a grant ever changes, and a grant is
//                       never deleted (programmables.sql: inspector_grant_guard).
//   inspector_read_log  one row per read an inspector made: who, under which grant, which view, for
//                       which period, and how many records it returned. Append-only for every role,
//                       the service role included (programmables.sql: inspector_read_log_worm).
//
// TENANCY (programmables.sql): both tables are SERVICE-ROLE ONLY — RLS enabled with no app policy and
// the app role's grants revoked. lib/inspector/ reads and writes them through getServiceDb().

import { sql } from "drizzle-orm";
import { bigint, check, date, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * The read views an inspector has (lib/inspector/views.ts), plus the one-document PDF read. A view
 * name is a closed set, so the read log can be filtered on it.
 */
export const INSPECTOR_VIEWS = ["orders", "payments", "facturi", "factura_pdf", "operator_log", "pril38"] as const;

/** One of `INSPECTOR_VIEWS`. */
export type InspectorView = (typeof INSPECTOR_VIEWS)[number];

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared here. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

/** A grant of read-only, time-boxed inspector access. */
export const inspectorGrant = pgTable(
	"inspector_grant",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The inspector's email as their Cloudflare Access token will carry it, lower-case. */
		email: text().notNull(),
		/** The inspector's full name, as the authority's request names them. */
		personName: text().notNull(),
		/** The requesting authority, e.g. "НАП, ТД София". */
		authority: text().notNull(),
		/** The authority's reference for the request (its incoming number, or the order's number). */
		authorityReference: text().notNull(),
		/** When access ends. Required: an open-ended grant cannot be recorded. */
		expiresAt: timestamp({ withTimezone: true }).notNull(),
		/** The verified email of the platform admin who recorded the grant. */
		grantedBy: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** When an admin ended the grant early; NULL while it was never revoked. Set once. */
		revokedAt: timestamp({ withTimezone: true }),
		/** The verified email of the admin who revoked it; set exactly with `revokedAt`. */
		revokedBy: text(),
	},
	(t) => [
		index("idx_inspector_grant_email").on(t.email),
		check("inspector_grant_email_lower", sql`${t.email} = lower(btrim(${t.email})) AND ${t.email} LIKE '%_@_%'`),
		check("inspector_grant_person_named", sql`length(btrim(${t.personName})) > 0`),
		check("inspector_grant_authority_named", sql`length(btrim(${t.authority})) > 0`),
		check("inspector_grant_reference_named", sql`length(btrim(${t.authorityReference})) > 0`),
		check("inspector_grant_expires_after_creation", sql`${t.expiresAt} > ${t.createdAt}`),
		check("inspector_grant_revocation_whole", sql`(${t.revokedAt} IS NULL) = (${t.revokedBy} IS NULL)`),
	],
);

export type InspectorGrant = typeof inspectorGrant.$inferSelect;
export type InspectorGrantInsert = typeof inspectorGrant.$inferInsert;

/** One read an inspector made. Append-only. */
export const inspectorReadLog = pgTable(
	"inspector_read_log",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		/** The grant the read was made under. A grant is never deleted, so neither is its trail. */
		grantId: uuid()
			.notNull()
			.references(() => inspectorGrant.id, { onDelete: "restrict" }),
		/** The verified email of the inspector who read. */
		inspectorEmail: text().notNull(),
		/** Which view was read (`INSPECTOR_VIEWS`). */
		view: text().$type<InspectorView>().notNull(),
		/** The period asked for: its first day (Sofia calendar), inclusive. NULL on a read that names no period. */
		periodFrom: date({ mode: "string" }),
		/** The period asked for: its last day (Sofia calendar), inclusive. */
		periodTo: date({ mode: "string" }),
		/** The one record a read named (a document number), or the page cursor it continued from. */
		subject: text(),
		/** How many records the read returned. */
		rowCount: integer().notNull(),
		readAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("idx_inspector_read_log_grant").on(t.grantId, t.readAt),
		check("inspector_read_log_view_known", sql`${t.view} IN (${sql.raw(sqlList(INSPECTOR_VIEWS))})`),
		check("inspector_read_log_row_count", sql`${t.rowCount} >= 0`),
	],
);

export type InspectorReadLogRow = typeof inspectorReadLog.$inferSelect;
export type InspectorReadLogInsert = typeof inspectorReadLog.$inferInsert;
