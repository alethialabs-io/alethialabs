// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The entitlements ledger: what one organization holds BEYOND (or, in an incident, short of) what its
// plan gives it, one row per change, each with who made it, why, and for how long.
//
// What is NOT here: the plan itself. A whole plan is the billing row's (`organization_billing`), and
// what a plan includes is code, by catalog version (`@repo/plan-catalog` limits, ee/ switches). A row
// per plan feature would be a second copy of the billing row that can disagree with it. So a grant
// only ever says "this feature, for this organization, differs from its plan, and here is why".
//
//   entitlement_grant  one row per grant: the feature (a key of the registry in
//                      `@repo/plan-catalog`), the effect, where it came from (staff, a contract, an
//                      experiment), its window, the reason and the actor. A grant is never deleted
//                      while its organization exists and never edited: the one change it admits is
//                      its one-time revocation (programmables.sql: entitlement_grant_guard).
//
// Composition (ee/src/entitlements/compose.ts) and the rules the CHECKs below hold in the database:
//
//  - A PROTECTED feature (a sign-in, offboarding, audit or access-revocation control,
//    `PROTECTED_FEATURE_KEYS`) is never a grant: the plan alone decides it.
//  - Only staff may switch a feature OFF (`disable`), only in an abuse or security incident
//    (`incident` names which), and always with a reason.
//  - An experiment only ADDS: it may switch a feature on or raise a limit, never switch one off.
//
// TENANCY (programmables.sql): SERVICE-ROLE ONLY — RLS enabled with no app policy and the app role's
// grants revoked, the plan_gift idiom. A grant carries staff's reason for an incident; no tenant reads
// another's, and an app-role write could hand a paid feature to anyone. lib/entitlements/ reads it
// through getServiceDb().

import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { FeatureKey } from "@repo/plan-catalog";
import { organization } from "./organizations";

/**
 * What a grant does to its feature:
 *   enable       switches a feature ON (a switch only).
 *   disable      switches a feature OFF (a switch only): staff, in an incident, with a reason.
 *   raise_limit  raises a limit to `amount`, or lifts it when `amount` is NULL (a limit only). A raise
 *                never lowers: a limit already above it keeps its own value.
 */
export const ENTITLEMENT_GRANT_EFFECTS = ["enable", "disable", "raise_limit"] as const;

/** One of `ENTITLEMENT_GRANT_EFFECTS`. */
export type EntitlementGrantEffect = (typeof ENTITLEMENT_GRANT_EFFECTS)[number];

/**
 * Where a grant came from. There is no `plan` source on purpose: a plan is the billing row, and what it
 * includes is code (see the header). The resolver reports a value that comes from the plan as `plan`.
 *   staff       a person at Alethia, through the operator plane: a goodwill or support grant, or an
 *               incident switch-off.
 *   contract    a term an organization signed for (an Enterprise order form's extra minutes, say).
 *   experiment  an experiment arm the organization was assigned to. Adds only.
 */
export const ENTITLEMENT_GRANT_SOURCES = ["staff", "contract", "experiment"] as const;

/** One of `ENTITLEMENT_GRANT_SOURCES`. */
export type EntitlementGrantSource = (typeof ENTITLEMENT_GRANT_SOURCES)[number];

/** Why staff switched a feature off. Nothing else justifies taking away what an organization pays for. */
export const ENTITLEMENT_INCIDENT_KINDS = ["abuse", "security"] as const;

/** One of `ENTITLEMENT_INCIDENT_KINDS`. */
export type EntitlementIncidentKind = (typeof ENTITLEMENT_INCIDENT_KINDS)[number];

/**
 * The protected features, as the database refuses them. The SAME list as `PROTECTED_FEATURE_KEYS` in
 * `@repo/plan-catalog`, written out here because a CHECK constraint is a migration: protecting another
 * feature is a reviewed schema change, not a silent one. `tests/lib/entitlements/ledger.test.ts` fails
 * when the two lists differ.
 */
export const LEDGER_REFUSED_FEATURE_KEYS = [
	"agentPolicy",
	"enforcedSso",
	"sessionPolicy",
	"requireSecondFactor",
	"sso",
	"scim",
	"groupMapping",
	"customRoles",
	"auditStream",
	"activityExport",
	"advancedAlerting",
] as const;

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared here. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

/** One grant in the ledger. */
export const entitlementGrant = pgTable(
	"entitlement_grant",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The organization it applies to. Its grants go when it does (the guard admits only that delete). */
		organizationId: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		/** The registry key (`@repo/plan-catalog` `FEATURES`). */
		featureKey: text().$type<FeatureKey>().notNull(),
		effect: text().$type<EntitlementGrantEffect>().notNull(),
		/** The limit a `raise_limit` raises to; NULL lifts the limit. Always NULL on a switch effect. */
		amount: integer(),
		source: text().$type<EntitlementGrantSource>().notNull(),
		/** What the source names: the experiment and arm, the contract, the incident ticket. */
		sourceRef: text(),
		/** For a `disable` only: the kind of incident that justified it. */
		incident: text().$type<EntitlementIncidentKind>(),
		/**
		 * The organization's plan line and its catalog version when the grant was made, so a grant
		 * reads against the terms it was made under after a newer version goes on sale.
		 */
		catalogLine: text().notNull(),
		catalogVersion: text().notNull(),
		/** When the grant starts to apply. */
		validFrom: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** When it stops applying; NULL while it has no end. */
		validUntil: timestamp({ withTimezone: true }),
		/** Why, in words a reviewer reads later. Required. */
		reason: text().notNull(),
		/** Who made it: the verified operator email, or `system:<job>` for a named system job. */
		createdBy: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** When it was ended early; set once, with `revokedBy` and `revokedReason`. */
		revokedAt: timestamp({ withTimezone: true }),
		revokedBy: text(),
		revokedReason: text(),
	},
	(t) => [
		index("idx_entitlement_grant_org_live").on(t.organizationId).where(sql`${t.revokedAt} IS NULL`),
		check("entitlement_grant_effect_known", sql.raw(`effect IN (${sqlList(ENTITLEMENT_GRANT_EFFECTS)})`)),
		check("entitlement_grant_source_known", sql.raw(`source IN (${sqlList(ENTITLEMENT_GRANT_SOURCES)})`)),
		check("entitlement_grant_not_protected", sql.raw(`feature_key NOT IN (${sqlList(LEDGER_REFUSED_FEATURE_KEYS)})`)),
		check("entitlement_grant_feature_named", sql`length(btrim(${t.featureKey})) > 0`),
		check("entitlement_grant_amount_only_on_raise", sql`${t.amount} IS NULL OR (${t.effect} = 'raise_limit' AND ${t.amount} >= 0)`),
		// An experiment only adds: it never switches a feature off.
		check("entitlement_grant_experiment_adds", sql`${t.source} <> 'experiment' OR ${t.effect} IN ('enable', 'raise_limit')`),
		// A switch-off is staff's, in a named incident; nothing else carries an incident.
		check(
			"entitlement_grant_disable_is_staff_incident",
			sql.raw(
				`(effect = 'disable') = (incident IS NOT NULL) AND (effect <> 'disable' OR source = 'staff') AND (incident IS NULL OR incident IN (${sqlList(ENTITLEMENT_INCIDENT_KINDS)}))`,
			),
		),
		check("entitlement_grant_reason_given", sql`length(btrim(${t.reason})) > 0`),
		check("entitlement_grant_actor_named", sql`length(btrim(${t.createdBy})) > 0`),
		check("entitlement_grant_catalog_named", sql`length(btrim(${t.catalogLine})) > 0 AND length(btrim(${t.catalogVersion})) > 0`),
		check("entitlement_grant_window_forward", sql`${t.validUntil} IS NULL OR ${t.validUntil} > ${t.validFrom}`),
		check(
			"entitlement_grant_revocation_whole",
			sql`(${t.revokedAt} IS NULL) = (${t.revokedBy} IS NULL) AND (${t.revokedAt} IS NULL) = (${t.revokedReason} IS NULL)`,
		),
		check("entitlement_grant_revocation_reasoned", sql`${t.revokedReason} IS NULL OR length(btrim(${t.revokedReason})) > 0`),
	],
);

export type EntitlementGrant = typeof entitlementGrant.$inferSelect;
export type EntitlementGrantInsert = typeof entitlementGrant.$inferInsert;
