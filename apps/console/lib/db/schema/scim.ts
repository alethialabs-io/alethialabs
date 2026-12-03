// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Better Auth `@better-auth/scim` 1.7.29 plugin tables (EDN-E7; spec editions-identity-schema.md
// §3.6, §9.2 Q14). The plugin itself ships in the enterprise package and is registered by E7; its
// tables must live in the schema the core drizzleAdapter is given, so they are declared here — INERT
// in the community build (no scim plugin → never written), like `sso_provider` (schema/sso.ts).
//
// Copied field for field from the plugin's schema at the 1.7.29 tag: `managedSCIMSchema` (the three
// `scimManaged*` models, present because E7 enables `managedConnections`) and the seven models in
// `createSCIMPlugin`'s `schema`. Mapped the way Better Auth's own generator maps them:
//   - field keys are the plugin's camelCase names (the drizzle instance's casing: "snake_case" maps
//     them to snake_case columns); tables are the snake_case model names;
//   - ids are uuid, as every Better Auth table here is (advanced.database.generateId = "uuid");
//   - `string` → text, `number` → integer, `boolean` → boolean, `date` → timestamptz;
//   - `unique: true` → a unique constraint, `index: true` → an index, `defaultValue` → a default;
//   - `references` → a uuid FK, ON DELETE CASCADE when the plugin names no other action (the
//     generator's default).
// Fields the plugin types as `string` without a reference (connection ids, provisioning-domain ids,
// actor ids) stay text: the plugin, not this schema, gives them meaning.
//
// TENANCY (programmables.sql): SERVICE-ROLE ONLY — RLS enabled with no app policy and the app role's
// grants revoked (spec §9.1 Q2). The plugin reaches them through Better Auth's service-connection
// adapter. `scim_managed_credential.token_digest` is an HMAC digest keyed by a separate instance
// secret; no plaintext bearer credential is ever stored.

import { boolean, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";

/** A runtime-created SCIM connection (an org admin made it), with its revision and decommissioning audit. */
export const scimManagedConnection = pgTable(
	"scim_managed_connection",
	{
		id: uuid().primaryKey().defaultRandom(),
		creationRequestId: text().notNull().unique(),
		connectionId: text().notNull().unique(),
		provisioningDomainId: text().notNull(),
		status: text().notNull(),
		revision: integer().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		createdBy: text().notNull(),
		decommissionStartedAt: timestamp({ withTimezone: true }),
		decommissionStartedBy: text(),
		decommissionedAt: timestamp({ withTimezone: true }),
		decommissionedBy: text(),
	},
	(t) => [index("scim_managed_connection_domain_idx").on(t.provisioningDomainId)],
);

/** A bearer credential for a managed connection: an HMAC digest of the token, never the token. */
export const scimManagedCredential = pgTable(
	"scim_managed_credential",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionRecordId: uuid()
			.notNull()
			.references(() => scimManagedConnection.id, { onDelete: "cascade" }),
		credentialId: text().notNull().unique(),
		tokenDigest: text().notNull(),
		hashVersion: text().notNull(),
		activeSlotKey: text().notNull().unique(),
		status: text().notNull(),
		serializedScopes: text().notNull(),
		/** Required: the plugin refuses a credential without an expiry. */
		expiresAt: timestamp({ withTimezone: true }).notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		createdBy: text().notNull(),
		lastUsedAt: timestamp({ withTimezone: true }),
		revokedAt: timestamp({ withTimezone: true }),
		revokedBy: text(),
		decommissionedAt: timestamp({ withTimezone: true }),
	},
	(t) => [index("scim_managed_credential_connection_idx").on(t.connectionRecordId)],
);

/** The append-only, sequenced record of a managed connection's and its credentials' events. */
export const scimManagedConnectionEvent = pgTable(
	"scim_managed_connection_event",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionRecordId: uuid()
			.notNull()
			.references(() => scimManagedConnection.id, { onDelete: "cascade" }),
		eventKey: text().notNull().unique(),
		sequence: integer().notNull(),
		type: text().notNull(),
		actorId: text().notNull(),
		credentialId: text(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [index("scim_managed_connection_event_connection_idx").on(t.connectionRecordId)],
);

/** One IdP connection bound to a provisioning domain (one org), with its decommissioning state. */
export const scimConnectionBinding = pgTable(
	"scim_connection_binding",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionId: text().notNull(),
		connectionKey: text().notNull().unique(),
		provisioningDomainId: text().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		decommissionedAt: timestamp({ withTimezone: true }),
		decommissionStatus: text().notNull().default("active"),
		decommissionCursorUserId: text(),
		decommissionReconciledUserCount: integer().notNull().default(0),
		decommissionBatchCount: integer().notNull().default(0),
		decommissionRevision: integer().notNull().default(0),
		decommissionCompletedAt: timestamp({ withTimezone: true }),
		decommissionLeaseId: text(),
		decommissionLeaseExpiresAt: timestamp({ withTimezone: true }),
	},
	(t) => [index("scim_connection_binding_connection_idx").on(t.connectionId)],
);

/** A deleted identity's `externalId`, so a reused id is not silently re-linked to the old user. */
export const scimIdentityTombstone = pgTable(
	"scim_identity_tombstone",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionId: text().notNull(),
		provisioningDomainId: text().notNull(),
		externalId: text().notNull(),
		externalIdKey: text().notNull().unique(),
		userId: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		profile: text().notNull(),
		deletedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		index("scim_identity_tombstone_connection_idx").on(t.connectionId),
		index("scim_identity_tombstone_domain_idx").on(t.provisioningDomainId),
		index("scim_identity_tombstone_user_idx").on(t.userId),
	],
);

/** One per provisioned Better Auth user, with a revision. */
export const scimSubject = pgTable(
	"scim_subject",
	{
		id: uuid().primaryKey().defaultRandom(),
		userId: uuid()
			.notNull()
			.unique()
			.references(() => user.id, { onDelete: "cascade" }),
		profileSourceId: text(),
		revision: integer().notNull(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		updatedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [index("scim_subject_profile_source_idx").on(t.profileSourceId)],
);

/** The SCIM User resource of one connection. */
export const scimUser = pgTable(
	"scim_user",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionId: text().notNull(),
		provisioningDomainId: text().notNull(),
		userId: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		connectionUserKey: text().notNull().unique(),
		userName: text().notNull(),
		userNameKey: text().notNull().unique(),
		primaryEmail: text().notNull(),
		workEmailValueIndex: text().notNull(),
		emailValueIndex: text().notNull(),
		displayName: text().notNull(),
		formattedName: text().notNull(),
		givenName: text(),
		familyName: text(),
		serializedEmails: text().notNull(),
		serializedAttributes: text(),
		externalId: text(),
		externalIdKey: text().unique(),
		active: boolean().notNull(),
		/** The stable paging key for `ListResponse`. */
		orderKey: text().notNull().unique(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		updatedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		index("scim_user_connection_idx").on(t.connectionId),
		index("scim_user_domain_idx").on(t.provisioningDomainId),
		index("scim_user_user_idx").on(t.userId),
	],
);

/** The role grants the plugin projects into the application (our projection reads them). */
export const scimProjectionGrant = pgTable(
	"scim_projection_grant",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionId: text().notNull(),
		provisioningDomainId: text().notNull(),
		scimUserId: uuid()
			.notNull()
			.references(() => scimUser.id, { onDelete: "cascade" }),
		userId: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		sourceKind: text().notNull(),
		sourceId: text().notNull(),
		sourceValue: text(),
		role: text().notNull(),
		grantKey: text().notNull().unique(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		updatedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		index("scim_projection_grant_connection_idx").on(t.connectionId),
		index("scim_projection_grant_domain_idx").on(t.provisioningDomainId),
		index("scim_projection_grant_scim_user_idx").on(t.scimUserId),
		index("scim_projection_grant_user_idx").on(t.userId),
	],
);

/** A SCIM Group of one connection. Group mappings name it by `id` (idp_group_mapping.scim_group_id). */
export const scimGroup = pgTable(
	"scim_group",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionId: text().notNull(),
		provisioningDomainId: text().notNull(),
		revision: integer().notNull().default(0),
		displayName: text().notNull(),
		displayNameKey: text().notNull().unique(),
		externalId: text(),
		externalIdKey: text().unique(),
		orderKey: text().notNull().unique(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
		updatedAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		index("scim_group_connection_idx").on(t.connectionId),
		index("scim_group_domain_idx").on(t.provisioningDomainId),
	],
);

/** A member of a SCIM Group. */
export const scimGroupMember = pgTable(
	"scim_group_member",
	{
		id: uuid().primaryKey().defaultRandom(),
		connectionId: text().notNull(),
		groupId: uuid()
			.notNull()
			.references(() => scimGroup.id, { onDelete: "cascade" }),
		scimUserId: uuid()
			.notNull()
			.references(() => scimUser.id, { onDelete: "cascade" }),
		membershipKey: text().notNull().unique(),
		createdAt: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		index("scim_group_member_connection_idx").on(t.connectionId),
		index("scim_group_member_group_idx").on(t.groupId),
		index("scim_group_member_scim_user_idx").on(t.scimUserId),
	],
);

export type ScimManagedConnection = typeof scimManagedConnection.$inferSelect;
export type ScimManagedCredential = typeof scimManagedCredential.$inferSelect;
export type ScimManagedConnectionEvent = typeof scimManagedConnectionEvent.$inferSelect;
export type ScimConnectionBinding = typeof scimConnectionBinding.$inferSelect;
export type ScimIdentityTombstone = typeof scimIdentityTombstone.$inferSelect;
export type ScimSubject = typeof scimSubject.$inferSelect;
export type ScimUser = typeof scimUser.$inferSelect;
export type ScimProjectionGrant = typeof scimProjectionGrant.$inferSelect;
export type ScimGroup = typeof scimGroup.$inferSelect;
export type ScimGroupMember = typeof scimGroupMember.$inferSelect;
