// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Verification exceptions beyond the one a deploy carries (#10095, S4).
//
// An exception lives on the deploy that used it (`jobs.verify_override`), and the runner reads it
// from there. Two things are not a deploy, so they get their own rows:
//
// - RENEWING one. An exception is read at the next deploy's verification gate. Renewing writes the
//   exception the NEXT deploy of that environment will carry: the same checks, a new reason and a
//   new end counted from the current one. `provisionProject` copies it into that deploy's own insert
//   (so no runner can claim the job without it) and marks it consumed by that job. At most one is
//   pending per environment; renewing again replaces it, and ending the exception cancels it.
//
// - THE ORGANIZATION'S LIMIT. How long any exception may run is an owner's decision: 1 to 2160 hours,
//   7 days until they choose. The server applies it (`resolveExceptionEnd`).
//
// Both are ORG-BOUNDED under row-level security (lib/db/programmables.sql).

import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { jobs } from "./jobs";
import { projectEnvironments } from "./project-environments";
import { projects } from "./projects";

/**
 * The exception the next deploy of an environment carries (a renewal). Consumed by exactly one
 * deploy, or cancelled; never edited after either. Rows are kept as the record of who renewed what.
 */
export const environmentPendingExceptions = pgTable(
	"environment_pending_exceptions",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		/** The verify control ids the exception covers (the ones the renewed exception covered). */
		controls: text().array().notNull(),
		/** Why it is renewed. Required, at most 500 characters. */
		reason: text().notNull(),
		/** Who renewed it. No FK, like `jobs.user_id`: kept when that person is deleted. */
		created_by: uuid().notNull(),
		/** When the renewed exception ends. */
		expiry: timestamp({ withTimezone: true }).notNull(),
		/** The deploy whose exception this renews. */
		renews_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** The deploy that carried it, once one did. */
		consumed_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		consumed_at: timestamp({ withTimezone: true }),
		/** When it was withdrawn, replaced by a newer renewal, or ended with the exception. */
		cancelled_at: timestamp({ withTimezone: true }),
		/** Who withdrew it, when a person did. */
		cancelled_by: uuid(),
	},
	(t) => [
		uniqueIndex("environment_pending_exceptions_one_open")
			.on(t.environment_id)
			.where(sql`consumed_at IS NULL AND cancelled_at IS NULL`),
		index("idx_environment_pending_exceptions_org").on(t.org_id),
		check("environment_pending_exceptions_reason_len", sql`char_length(reason) BETWEEN 1 AND 500`),
		check("environment_pending_exceptions_controls", sql`cardinality(controls) BETWEEN 1 AND 50`),
	],
);

/**
 * The organization's limit on verification exceptions. One row per organization; no row, or a NULL
 * `max_hours`, means the default of 168 hours (`DEFAULT_EXCEPTION_CAP_HOURS`).
 */
export const orgExceptionPolicy = pgTable(
	"org_exception_policy",
	{
		org_id: uuid().primaryKey(),
		/** The longest an exception may run, in hours from now. NULL is the default (168). */
		max_hours: integer(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** Who last changed it. No FK: kept when that person is deleted. */
		updated_by: uuid(),
	},
	() => [check("org_exception_policy_max_hours_range", sql`max_hours IS NULL OR max_hours BETWEEN 1 AND 2160`)],
);
