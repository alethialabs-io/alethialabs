// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Entitlement experiments: a feature switched on (or a limit raised) for a random share of the
// organizations that qualify, so its effect can be measured. Founder rulings (2026-12-29):
//
//  - an experiment only ADDS. Nobody ever gets less than their plan gives today: the treatment is an
//    `enable` or a `raise_limit`, never a switch-off (CHECK below, and the grant it writes is refused
//    by entitlement_grant_experiment_adds as well);
//  - no price experiment on an EU consumer. An experiment that changes what an organization is
//    charged (`touches_price`) must exclude EU consumers (CHECK below), and the assignment refuses an
//    organization whose capacity or country is not declared, rather than guessing (lib/entitlements/
//    experiments.ts).
//
//   entitlement_experiment             one row per experiment: the feature, the treatment, the arms and
//                                      their weights, the salt the bucketing hashes with, who may be in
//                                      it, and its state.
//   entitlement_experiment_assignment  one row per organization assigned: the arm, and the ledger grant
//                                      the treatment wrote (none for the control arm). APPEND-ONLY: an
//                                      arm is never changed, so changing the weights never reshuffles
//                                      anyone (programmables.sql: entitlement_experiment_assignment_worm).
//
// What the treatment gives is an ordinary `entitlement_grant` row with source `experiment`, so the
// resolver composes it like any other grant and ending the experiment is revoking those rows.
//
// TENANCY (programmables.sql): SERVICE-ROLE ONLY, the entitlement_grant idiom.

import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { FeatureKey } from "@repo/plan-catalog";
import type { EntitlementExperimentArm, EntitlementExperimentEligibility } from "@/types/jsonb.types";
import { LEDGER_REFUSED_FEATURE_KEYS } from "./entitlement-grant";
import { organization } from "./organizations";

/** An experiment's lifecycle: drafted, running (assigning), stopped (its grants revoked). */
export const ENTITLEMENT_EXPERIMENT_STATES = ["draft", "running", "stopped"] as const;

/** One of `ENTITLEMENT_EXPERIMENT_STATES`. */
export type EntitlementExperimentState = (typeof ENTITLEMENT_EXPERIMENT_STATES)[number];

/** What the treatment arm does: only the two effects that add. */
export const ENTITLEMENT_EXPERIMENT_EFFECTS = ["enable", "raise_limit"] as const;

/** One of `ENTITLEMENT_EXPERIMENT_EFFECTS`. */
export type EntitlementExperimentEffect = (typeof ENTITLEMENT_EXPERIMENT_EFFECTS)[number];

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared here. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

/**
 * The features whose treatment changes what an organization is charged: included runner minutes,
 * billed overage, and the AI credits. An experiment on one of them is a PRICE experiment. The
 * database decides this, not the caller: `entitlement_experiment_touches_price_derived` ties
 * `touches_price` to this list, so a row cannot claim a price feature is not one.
 */
export const PRICE_BEARING_FEATURE_KEYS = [
	"runner.includedMinutes",
	"runner.overage",
	"ai.sessionCredits",
	"ai.weeklyCredits",
	"ai.perUserSessionCredits",
	"ai.perUserWeeklyCredits",
] as const satisfies readonly FeatureKey[];

/** One experiment. */
export const entitlementExperiment = pgTable(
	"entitlement_experiment",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** A stable slug, e.g. `alerting-on-hobby-2027-01`. It names the grants' `source_ref`. */
		key: text().notNull().unique(),
		featureKey: text().$type<FeatureKey>().notNull(),
		effect: text().$type<EntitlementExperimentEffect>().notNull(),
		/** The limit a `raise_limit` treatment raises to; NULL lifts it. Always NULL for `enable`. */
		amount: integer(),
		/** The arms and their weights (at least a control and a treatment). */
		arms: jsonb().$type<EntitlementExperimentArm[]>().notNull(),
		/** Mixed into the bucketing hash, so two experiments do not put the same organizations together. */
		salt: text().notNull(),
		/** Who may be assigned. */
		eligibility: jsonb().$type<EntitlementExperimentEligibility>().notNull(),
		/** Whether the treatment changes what an organization is charged (included minutes, credits, overage). */
		touchesPrice: boolean().notNull(),
		/** Whether EU consumers are kept out. Required when `touchesPrice`. */
		excludesEuConsumers: boolean().notNull().default(true),
		state: text().$type<EntitlementExperimentState>().notNull().default("draft"),
		/** Why it runs: the hypothesis, in words a reviewer reads later. */
		reason: text().notNull(),
		createdBy: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		startedAt: timestamp({ withTimezone: true }),
		stoppedAt: timestamp({ withTimezone: true }),
	},
	(t) => [
		check("entitlement_experiment_key_slug", sql`${t.key} ~ '^[a-z0-9][a-z0-9-]{2,79}$'`),
		check("entitlement_experiment_effect_adds", sql.raw(`effect IN (${sqlList(ENTITLEMENT_EXPERIMENT_EFFECTS)})`)),
		check("entitlement_experiment_not_protected", sql.raw(`feature_key NOT IN (${sqlList(LEDGER_REFUSED_FEATURE_KEYS)})`)),
		check("entitlement_experiment_amount_only_on_raise", sql`${t.amount} IS NULL OR (${t.effect} = 'raise_limit' AND ${t.amount} >= 0)`),
		check("entitlement_experiment_arms_two_or_more", sql`jsonb_typeof(${t.arms}) = 'array' AND jsonb_array_length(${t.arms}) >= 2`),
		// No price experiment on an EU consumer (founder ruling 2026-12-29; counsel question R2-L1).
		check("entitlement_experiment_price_excludes_eu_consumers", sql`NOT ${t.touchesPrice} OR ${t.excludesEuConsumers}`),
		check(
			"entitlement_experiment_touches_price_derived",
			sql.raw(`touches_price = (feature_key IN (${sqlList(PRICE_BEARING_FEATURE_KEYS)}))`),
		),
		check("entitlement_experiment_state_known", sql.raw(`state IN (${sqlList(ENTITLEMENT_EXPERIMENT_STATES)})`)),
		check("entitlement_experiment_reason_given", sql`length(btrim(${t.reason})) > 0`),
		check("entitlement_experiment_salt_given", sql`length(${t.salt}) >= 8`),
	],
);

export type EntitlementExperiment = typeof entitlementExperiment.$inferSelect;
export type EntitlementExperimentInsert = typeof entitlementExperiment.$inferInsert;

/** One organization's assignment to one experiment. Append-only. */
export const entitlementExperimentAssignment = pgTable(
	"entitlement_experiment_assignment",
	{
		experimentId: uuid()
			.notNull()
			.references(() => entitlementExperiment.id, { onDelete: "restrict" }),
		organizationId: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		/** The arm's name, as `arms` lists it. Never changed. */
		arm: text().notNull(),
		/** The ledger grant the treatment wrote; NULL for an arm that applies nothing. Evidence, so no FK. */
		grantId: uuid(),
		assignedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.experimentId, t.organizationId] }),
		index("idx_entitlement_experiment_assignment_org").on(t.organizationId),
		check("entitlement_experiment_assignment_arm_named", sql`length(btrim(${t.arm})) > 0`),
	],
);

export type EntitlementExperimentAssignment = typeof entitlementExperimentAssignment.$inferSelect;
