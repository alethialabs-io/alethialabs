// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Better Auth organization-plugin TEAMS tables (org-scoped groups). Like the other
// org-plugin tables they live in the core schema (so the drizzleAdapter knows them)
// but are INERT in the community build. A grant can target a team
// (grants.principal_type = 'team'); both PDP engines resolve team membership →
// team_member here. camelCase keys (casing→snake_case columns), uuid ids.
//
// Matches the Better Auth organization-plugin schema used by the console.

import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { organization } from "./organizations";

export const team = pgTable("team", {
	id: uuid().primaryKey().defaultRandom(),
	name: text().notNull(),
	memberCount: integer().default(0).notNull(),
	organizationId: uuid()
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" }),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp({ withTimezone: true }),
});

export const teamMember = pgTable("team_member", {
	id: uuid().primaryKey().defaultRandom(),
	teamId: uuid()
		.notNull()
		.references(() => team.id, { onDelete: "cascade" }),
	userId: uuid()
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	membershipKey: text().unique(),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, (t) => [
	// A person's place on one team: the roster write paths and the tuple-repair worker's existence
	// check (lib/authz/tuple-repair.ts) look rows up by this pair.
	index("idx_team_member_team_user").on(t.teamId, t.userId),
]);

export type Team = typeof team.$inferSelect;
export type TeamMember = typeof teamMember.$inferSelect;
