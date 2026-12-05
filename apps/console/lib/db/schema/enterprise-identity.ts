// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The editions wave's identity tables (EDN-S3, #6891; spec editions-identity-schema.md §3). They
// carry what the Enterprise identity units need: enforced SSO (EDN-E5), group mapping (EDN-E6),
// audit streaming (EDN-E8) and the second factor and session policy (EDN-E9).
//
//   org_sign_in_policy        one row per organization; a missing row means every default, which is
//                             today's behaviour (the org_agent_policy idiom).
//   user_second_factor        a user's TOTP factor and the hashes of their unused recovery codes.
//   idp_claim_group           a group value an org's IdP sends in its SSO claim (SCIM groups are the
//                             plugin's `scim_group`, schema/scim.ts).
//   idp_claim_value_seen      the group-claim values a provider has sent (values only, no users).
//   idp_claim_group_member    who the latest SSO sign-in said is in each claim group.
//   idp_group_mapping         the rule: one group (SCIM or claim) to one team or one member role.
//   idp_managed_member_role   what a member-role mapping changed, so it can be undone.
//   audit_stream_destination  where an org's activity log is streamed, with its sealed secret and
//                             its delivery cursor over authz_activity_log (xact_id, id).
//   scim_connection_profile   what an admin called a SCIM connection and the one way its identity
//                             provider authenticates (EDN-E7-UI, #8652 Q1); the plugin's own
//                             `scim_managed_connection` carries neither.
//
// The schema is core AGPL and INERT in community: nothing in the community build reads or writes
// these tables; the behaviour lives in ee/src/{enforced-sso,group-mapping,audit-stream,
// session-policy}/, which reach them through getServiceDb().
//
// States are text with CHECK constraints over the const arrays below, not pg enums: Postgres cannot
// drop an enum value, and enums.ts is owned elsewhere (spec §9.2 Q3).
//
// TENANCY (programmables.sql): every table is SERVICE-ROLE ONLY — RLS enabled with no app policy and
// the app role's grants revoked, the enterprise-table idiom (spec §9.1 Q2). Every org-scoped table
// carries `org_id` with an ON DELETE CASCADE FK to `organization` (spec §9.2 Q4): these features
// exist only for real orgs, and deleting an org must not leave its security config behind.

import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type { AuditStreamConfig, EncryptedSecret } from "@/types/jsonb.types";
import { user } from "./auth";
import { organization } from "./organizations";
import { ssoProvider } from "./sso";
import { team } from "./teams";

/** Where an org's group memberships come from: nowhere, SCIM, or the SSO claim (spec §9.2 Q12). */
export const IDP_GROUP_SOURCES = ["none", "scim", "sso_claim"] as const;

/** One of `IDP_GROUP_SOURCES`. */
export type IdpGroupSource = (typeof IDP_GROUP_SOURCES)[number];

/** The member roles a group mapping may grant. Never `owner` (spec §9.1 Q10). */
export const IDP_MAPPED_MEMBER_ROLES = ["admin", "member"] as const;

/** One of `IDP_MAPPED_MEMBER_ROLES`. */
export type IdpMappedMemberRole = (typeof IDP_MAPPED_MEMBER_ROLES)[number];

/** Where an org's audit log can be streamed at beta (spec §9.2 Q22). */
export const AUDIT_STREAM_KINDS = ["webhook", "splunk_hec", "datadog", "s3"] as const;

/** One of `AUDIT_STREAM_KINDS`. */
export type AuditStreamKind = (typeof AUDIT_STREAM_KINDS)[number];

/**
 * Where a destination stands (spec §7.3, §9.2 Q29).
 *   active   delivering.
 *   failing  retrying after 10 failures or an hour of them; keeps retrying.
 *   invalid  stopped (400/401/403, an SSRF refusal, a bad config) until an owner fixes it; never
 *            recovers on its own.
 */
export const AUDIT_STREAM_STATES = ["active", "failing", "invalid"] as const;

/** One of `AUDIT_STREAM_STATES`. */
export type AuditStreamState = (typeof AUDIT_STREAM_STATES)[number];

/**
 * How a SCIM connection's identity provider authenticates (#8652 Q1): a bearer token (Okta and most
 * SCIM 2.0 providers), or OAuth client credentials (the Microsoft Entra ID gallery app), whose client
 * id is the connection id and whose client secret is the credential. The plugin accepts both on every
 * connection; this is which one the admin set it up for, so the console shows only that mode's values.
 */
export const SCIM_AUTH_MODES = ["bearer", "oauth"] as const;

/** One of `SCIM_AUTH_MODES`. */
export type ScimAuthMode = (typeof SCIM_AUTH_MODES)[number];

/** The longest name a SCIM connection may be given. */
export const SCIM_CONNECTION_NAME_MAX = 80;

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared in this module. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

/**
 * The org's sign-in policy (spec §3.1). The rules a CHECK cannot express — enforcement needs a
 * verified provider, the last one cannot be removed while it is on, and only an owner with a verified
 * factor may require one — are the E5/E9 actions' to enforce.
 */
export const orgSignInPolicy = pgTable(
	"org_sign_in_policy",
	{
		org_id: uuid()
			.primaryKey()
			.references(() => organization.id, { onDelete: "cascade" }),
		/** E5: a session enters the org only if it signed in through one of the org's verified providers. */
		sso_enforced: boolean().notNull().default(false),
		/** E9: a session enters the org only once it has proved a second factor. */
		require_second_factor: boolean().notNull().default(false),
		/** E9: only passkeys or security keys count as the second factor (spec §9.2 Q32). */
		second_factor_phishing_resistant_only: boolean().notNull().default(false),
		/** E9: an SSO session counts as a second factor only if the IdP asserted MFA (spec §9.2 Q33). */
		require_idp_mfa_claim: boolean().notNull().default(false),
		/** E9: absolute session lifetime. NULL means the instance default (spec §9.2 Q34). */
		session_max_age_minutes: integer(),
		/** E9: idle timeout. NULL means none (spec §9.2 Q30, Q34). */
		session_idle_minutes: integer(),
		/** E7: honoured only while the org has no active SCIM connection; with one, JIT is off (Q19). */
		jit_provisioning: boolean().notNull().default(true),
		/** E6: the one group source that authorizes (spec §9.2 Q12). */
		group_source: text().$type<IdpGroupSource>().notNull().default("none"),
		/** E6: the OIDC claim or SAML attribute read when `group_source = 'sso_claim'`. */
		group_claim: text().notNull().default("groups"),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** Who last changed it. No FK: kept when that person is deleted (as org_agent_policy.updated_by). */
		updated_by: uuid(),
	},
	() => [
		check(
			"org_sign_in_policy_session_max_age_range",
			sql`session_max_age_minutes IS NULL OR session_max_age_minutes BETWEEN 60 AND 43200`,
		),
		check(
			"org_sign_in_policy_session_idle_range",
			sql`session_idle_minutes IS NULL OR session_idle_minutes BETWEEN 15 AND 10080`,
		),
		check("org_sign_in_policy_group_source_known", sql.raw(`group_source IN (${sqlList(IDP_GROUP_SOURCES)})`)),
		check("org_sign_in_policy_group_claim_length", sql`char_length(group_claim) BETWEEN 1 AND 128`),
	],
);

/**
 * A user's TOTP factor and recovery codes (spec §3.3). Better Auth's `twoFactor` plugin is not used:
 * its hook never fires on Alethia's sign-in paths and it seals outside the rotatable keyring (§9.2
 * Q31). The seed is sealed under the instance keyring, and reencrypt-secrets re-seals it (§7.1).
 */
export const userSecondFactor = pgTable(
	"user_second_factor",
	{
		id: uuid().primaryKey().defaultRandom(),
		user_id: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** The TOTP seed, sealed by lib/crypto/secrets.ts. */
		secret: jsonb().$type<EncryptedSecret>().notNull(),
		/** SHA-256 of each unused recovery code; a code is removed once used. */
		recovery_code_hashes: text().array().notNull().default(sql`'{}'::text[]`),
		/** NULL while the enrolment is unconfirmed; an unconfirmed factor does not count. */
		verified_at: timestamp({ withTimezone: true }),
		failed_count: integer().notNull().default(0),
		locked_until: timestamp({ withTimezone: true }),
		last_used_at: timestamp({ withTimezone: true }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		// One TOTP factor per user.
		uniqueIndex("user_second_factor_user_uniq").on(t.user_id),
		check("user_second_factor_failed_count_nonneg", sql`failed_count >= 0`),
	],
);

/**
 * A group value an org's IdP sends in its SSO claim (spec §3.5). `claim_value` is the exact,
 * immutable value (an Entra object id, or whatever the IdP sends) and is never matched
 * case-insensitively; `label` is for the admin and never used for matching (§9.2 Q12).
 */
export const idpClaimGroup = pgTable(
	"idp_claim_group",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		sso_provider_id: uuid()
			.notNull()
			.references(() => ssoProvider.id, { onDelete: "cascade" }),
		claim_value: text().notNull(),
		label: text().notNull(),
		created_by: uuid().references(() => user.id, { onDelete: "set null" }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		uniqueIndex("idp_claim_group_provider_value_uniq").on(t.sso_provider_id, t.claim_value),
		index("idp_claim_group_org_idx").on(t.org_id),
	],
);

/**
 * A group-claim value an org's SSO provider has sent (EDN-E6-UI, #8651 Q7), so an admin picks the
 * value for a claim group instead of typing an IdP id. It records the VALUE only: no user, no count
 * of users, nothing that says who carried it. `last_seen_at` moves at each sign-in that carries it;
 * the daily sweep drops values unseen for 90 days, and the read is capped (200, newest first).
 */
export const idpClaimValueSeen = pgTable(
	"idp_claim_value_seen",
	{
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		sso_provider_id: uuid()
			.notNull()
			.references(() => ssoProvider.id, { onDelete: "cascade" }),
		claim_value: text().notNull(),
		first_seen_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		last_seen_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sso_provider_id, t.claim_value] }),
		index("idp_claim_value_seen_org_seen_idx").on(t.org_id, t.last_seen_at),
		check("idp_claim_value_seen_value_length", sql`char_length(claim_value) BETWEEN 1 AND 512`),
	],
);

/** Who the latest SSO sign-in said is in each claim group; a user's rows are replaced at each sign-in. */
export const idpClaimGroupMember = pgTable(
	"idp_claim_group_member",
	{
		group_id: uuid()
			.notNull()
			.references(() => idpClaimGroup.id, { onDelete: "cascade" }),
		user_id: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		observed_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.group_id, t.user_id] }),
		index("idp_claim_group_member_org_user_idx").on(t.org_id, t.user_id),
	],
);

/**
 * The group-mapping rule (spec §3.5): exactly one source group (a SCIM group or a claim group) to
 * exactly one target (a team or a member role). A team is linked to at most one group, and a linked
 * team's membership is wholly managed by the IdP (§9.2 Q13).
 *
 * The claim-group and team FKs RESTRICT rather than cascade: deleting a mapping must first undo its
 * effect, which the E6 reconcile does in the same transaction.
 */
export const idpGroupMapping = pgTable(
	"idp_group_mapping",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		/**
		 * The plugin's `scim_group.id` (uuid, like every Better Auth id here). No FK: the plugin deletes
		 * a group on a SCIM DELETE, which a RESTRICT would turn into an error answered to the IdP, and a
		 * CASCADE would drop the mapping before the reconcile can undo it.
		 */
		scim_group_id: uuid(),
		claim_group_id: uuid().references(() => idpClaimGroup.id, { onDelete: "restrict" }),
		team_id: uuid().references(() => team.id, { onDelete: "restrict" }),
		member_role: text().$type<IdpMappedMemberRole>(),
		created_by: uuid().references(() => user.id, { onDelete: "set null" }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		check("idp_group_mapping_one_source", sql`num_nonnulls(scim_group_id, claim_group_id) = 1`),
		check("idp_group_mapping_one_target", sql`num_nonnulls(team_id, member_role) = 1`),
		check(
			"idp_group_mapping_member_role_known",
			sql.raw(`member_role IS NULL OR member_role IN (${sqlList(IDP_MAPPED_MEMBER_ROLES)})`),
		),
		uniqueIndex("idp_group_mapping_team_uniq").on(t.team_id).where(sql`team_id IS NOT NULL`),
		uniqueIndex("idp_group_mapping_scim_role_uniq")
			.on(t.scim_group_id, t.member_role)
			.where(sql`scim_group_id IS NOT NULL AND member_role IS NOT NULL`),
		uniqueIndex("idp_group_mapping_claim_role_uniq")
			.on(t.claim_group_id, t.member_role)
			.where(sql`claim_group_id IS NOT NULL AND member_role IS NOT NULL`),
		index("idp_group_mapping_org_idx").on(t.org_id),
	],
);

/**
 * What a member-role mapping changed, so it can be undone (spec §3.5): `role_before` is restored when
 * no mapping applies any more. A linked team needs no such row; its membership IS its group's.
 */
export const idpManagedMemberRole = pgTable(
	"idp_managed_member_role",
	{
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		user_id: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role_before: text().notNull(),
		applied_role: text().$type<IdpMappedMemberRole>().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.org_id, t.user_id] }),
		check(
			"idp_managed_member_role_applied_known",
			sql.raw(`applied_role IN (${sqlList(IDP_MAPPED_MEMBER_ROLES)})`),
		),
	],
);

/**
 * Where an org's activity log is streamed (spec §3.7). At most three per org (Q28), which the E8
 * action enforces. The secret is sealed and write-only: no read path returns it (§7.1). An `s3`
 * destination is keyless — it assumes `config.role_arn` through Alethia's OIDC issuer — so it has no
 * secret; every other kind has one.
 */
export const auditStreamDestination = pgTable(
	"audit_stream_destination",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text().notNull(),
		kind: text().$type<AuditStreamKind>().notNull(),
		/** Non-secret settings, by `kind`. */
		config: jsonb().$type<AuditStreamConfig>().notNull(),
		/** The HMAC key, HEC token or Datadog API key, sealed by lib/crypto/secrets.ts. NULL for `s3`. */
		secret: jsonb().$type<EncryptedSecret>(),
		/** The owner's pause switch. */
		enabled: boolean().notNull().default(true),
		state: text().$type<AuditStreamState>().notNull().default("active"),
		/** The delivery cursor over authz_activity_log (xact_id, id) (spec §7.2). Both NULL before the first send. */
		cursor_xact_id: bigint({ mode: "number" }),
		cursor_id: bigint({ mode: "number" }),
		/** Streaming starts at creation, with no backfill (Q25). */
		starts_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		consecutive_failures: integer().notNull().default(0),
		/** Redacted; at most 500 characters. */
		last_error: text(),
		last_attempt_at: timestamp({ withTimezone: true }),
		last_success_at: timestamp({ withTimezone: true }),
		next_attempt_at: timestamp({ withTimezone: true }),
		state_changed_at: timestamp({ withTimezone: true }),
		created_by: uuid().references(() => user.id, { onDelete: "set null" }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("audit_stream_destination_org_idx").on(t.org_id),
		index("audit_stream_destination_due_idx")
			.on(t.next_attempt_at)
			.where(sql`enabled AND state <> 'invalid'`),
		check("audit_stream_destination_name_length", sql`char_length(name) BETWEEN 1 AND 100`),
		check("audit_stream_destination_kind_known", sql.raw(`kind IN (${sqlList(AUDIT_STREAM_KINDS)})`)),
		check("audit_stream_destination_state_known", sql.raw(`state IN (${sqlList(AUDIT_STREAM_STATES)})`)),
		// The config's discriminant is the row's kind, so a reader can narrow on either.
		check("audit_stream_destination_config_kind", sql`config->>'kind' = kind`),
		// Keyless S3 has no secret; every other kind is signed or authenticated with one.
		check("audit_stream_destination_secret_by_kind", sql`(kind = 's3') = (secret IS NULL)`),
		check("audit_stream_destination_cursor_pair", sql`num_nulls(cursor_xact_id, cursor_id) IN (0, 2)`),
		check("audit_stream_destination_failures_nonneg", sql`consecutive_failures >= 0`),
		check("audit_stream_destination_last_error_length", sql`char_length(last_error) <= 500`),
	],
);

/**
 * A SCIM connection's name and authentication mode (EDN-E7-UI, #8652 Q1), keyed by the plugin's
 * public connection id (`scim_managed_connection.connection_id`). Written once, by the console's
 * create action (app/server/actions/scim.ts) right after the plugin creates the connection; read
 * joined to it. No FK to the plugin's table: its rows are the plugin's, and a profile without a
 * connection is never read (every read starts from the connection). Kept after a disconnect, as the
 * plugin keeps the decommissioned connection, so the record of what it was called survives.
 */
export const scimConnectionProfile = pgTable(
	"scim_connection_profile",
	{
		connection_id: text().primaryKey(),
		org_id: uuid()
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text().notNull(),
		auth_mode: text().$type<ScimAuthMode>().notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("scim_connection_profile_org_idx").on(t.org_id),
		check("scim_connection_profile_name_length", sql.raw(`char_length(name) BETWEEN 1 AND ${SCIM_CONNECTION_NAME_MAX}`)),
		check("scim_connection_profile_auth_mode_known", sql.raw(`auth_mode IN (${sqlList(SCIM_AUTH_MODES)})`)),
	],
);

export type OrgSignInPolicy = typeof orgSignInPolicy.$inferSelect;
export type NewOrgSignInPolicy = typeof orgSignInPolicy.$inferInsert;
export type UserSecondFactor = typeof userSecondFactor.$inferSelect;
export type IdpClaimGroup = typeof idpClaimGroup.$inferSelect;
export type IdpClaimGroupMember = typeof idpClaimGroupMember.$inferSelect;
export type IdpGroupMapping = typeof idpGroupMapping.$inferSelect;
export type IdpManagedMemberRole = typeof idpManagedMemberRole.$inferSelect;
export type AuditStreamDestination = typeof auditStreamDestination.$inferSelect;
export type NewAuditStreamDestination = typeof auditStreamDestination.$inferInsert;
export type ScimConnectionProfile = typeof scimConnectionProfile.$inferSelect;
