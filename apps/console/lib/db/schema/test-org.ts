// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Test organizations (#7985): staff put an organization on any plan, AI tier and usage level
// instantly, so what a customer sees on each plan can be tested predictably.
//
// A ROW HERE IS THE FLAG. The organization is a test organization exactly while it has a row, and
// clearing the flag deletes the row, which also drops every phantom count below. The flag is NOT a
// column on `organization`: that table is Better Auth's, its members read it through the app role,
// and its plugin owns the update path. Here it is a table the app role cannot read or write at all
// (programmables.sql: RLS with no app policy, every grant revoked), written only by the console's
// operator plane — the internal platform routes and the staff-only switcher — on the service role.
//
// THE PHANTOM COUNTS are a test-only offset the real gates read (lib/test-org/usage-offset.ts):
// each is ADDED to what the gate measured, never substituted for it, and none is ever reported to a
// payment provider. Zero everywhere is the "fresh" preset.

import { sql } from "drizzle-orm";
import { check, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { TEST_ORG_USAGE_PRESETS, type TestOrgUsagePreset } from "../../test-org/usage-presets";
import { organization } from "./organizations";

export { TEST_ORG_USAGE_PRESETS, type TestOrgUsagePreset };

export const testOrganization = pgTable(
	"test_organization",
	{
		organizationId: uuid()
			.primaryKey()
			.references(() => organization.id, { onDelete: "cascade" }),
		/** The verified staff email that set the flag. */
		flaggedByEmail: text().notNull(),
		flaggedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** The preset the phantom counts were last computed from. */
		usagePreset: text().$type<TestOrgUsagePreset>().default("fresh").notNull(),
		/** Added to managed-runner job-minutes this billing period. */
		phantomRunnerMinutes: integer().default(0).notNull(),
		/** Added to the trailing-24h user-job count (the Hobby daily job quota). */
		phantomDailyJobs: integer().default(0).notNull(),
		/** Added to the in-flight managed jobs the claim queue's concurrency cap counts. */
		phantomInflightJobs: integer().default(0).notNull(),
		/** Added to the included AI credits spent in the rolling 5-hour session. */
		phantomAiSessionCredits: integer().default(0).notNull(),
		/** Added to the included AI credits spent this fixed week. */
		phantomAiWeeklyCredits: integer().default(0).notNull(),
		updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	() => [
		check(
			"test_organization_preset_known",
			sql.raw(`usage_preset IN (${TEST_ORG_USAGE_PRESETS.map((p) => `'${p}'`).join(", ")})`),
		),
		check(
			"test_organization_phantoms_non_negative",
			sql`phantom_runner_minutes >= 0 AND phantom_daily_jobs >= 0 AND phantom_inflight_jobs >= 0 AND phantom_ai_session_credits >= 0 AND phantom_ai_weekly_credits >= 0`,
		),
	],
);

export type TestOrganization = typeof testOrganization.$inferSelect;
