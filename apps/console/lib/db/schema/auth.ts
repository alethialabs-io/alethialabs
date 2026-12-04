// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Better Auth core tables (Phase D). Better Auth's Drizzle adapter indexes the
// schema by its canonical camelCase field names (expiresAt, userId, …), so the
// Drizzle property keys here are camelCase; the drizzle instance's
// casing: "snake_case" maps them to snake_case columns (expires_at, user_id, …).
// IDs are `uuid` (not Better Auth's default text) so user.id populates every
// `user_id uuid` column + the RLS backstop; the auth instance is configured with
// advanced.database.generateId = "uuid".

import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	pgTable,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";

/** How a session signed in (EDN-E5; spec editions-identity-schema.md §3.2). */
export const SESSION_SIGN_IN_METHODS = ["email_otp", "social", "sso", "passkey"] as const;

/** One of `SESSION_SIGN_IN_METHODS`. */
export type SessionSignInMethod = (typeof SESSION_SIGN_IN_METHODS)[number];

/** Which second factor a session proved (EDN-E9; spec §3.2, §9.2 Q32). No SMS and no email. */
export const SESSION_SECOND_FACTOR_KINDS = ["totp", "recovery_code", "passkey"] as const;

/** One of `SESSION_SECOND_FACTOR_KINDS`. */
export type SessionSecondFactorKind = (typeof SESSION_SECOND_FACTOR_KINDS)[number];

/** `'a', 'b', …` for a CHECK constraint's IN list, from a closed list of literals declared in this module. */
function sqlList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

export const user = pgTable("user", {
	id: uuid().primaryKey().defaultRandom(),
	name: text(),
	email: text().notNull().unique(),
	emailVerified: boolean().default(false).notNull(),
	image: text(),
	// Provider handle captured at signup (GitHub/GitLab/Bitbucket `username`/`login`;
	// null for providers without one, e.g. Google). Seeds the auto-created org slug.
	username: text(),
	// When the user finished the post-signup /onboarding setup flow. NULL = not yet
	// onboarded (brand-new signups), which gates the post-login landing into /onboarding.
	// Pre-existing users are backfilled to created_at in programmables.sql.
	onboardingCompletedAt: timestamp({ withTimezone: true }),
	// When the account consumed its single, account-wide Pro trial. NULL = the trial is
	// still available (the getProOffer hook offers it on /onboarding + the create-org
	// sheet); set the first time startProTrial succeeds so it can never be farmed. Bound
	// to the user (not the org) so spinning up extra orgs grants no extra trials.
	proTrialConsumedAt: timestamp({ withTimezone: true }),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

export const session = pgTable("session", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid()
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	token: text().notNull().unique(),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
	ipAddress: text(),
	userAgent: text(),
	// Set by the enterprise organization plugin on org-switch; null in community.
	activeOrganizationId: uuid(),
	// Set by Better Auth's teams support when a member switches their active team.
	activeTeamId: uuid(),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	// ── The sign-in policy's record of the session (EDN-S3, spec §3.2). Core records how the session
	// signed in (`signInMethod`, `signInProvider`, `ssoProviderId`) in EVERY edition, from the session
	// create hook (lib/auth/index.ts); the second-factor, IdP-assertion and activity columns are the
	// enterprise hooks' to write (E5, E9). A column NULL here (a session from before the migration, or
	// one no hook has written) has no facts, which every gate treats as non-compliant.
	/** How the session signed in. */
	signInMethod: text().$type<SessionSignInMethod>(),
	/** The social provider id when `signInMethod = 'social'`, else NULL. */
	signInProvider: text(),
	/** Which `sso_provider`. No FK: a deleted provider makes the session non-compliant, not invalid. */
	ssoProviderId: uuid(),
	/** The OIDC `amr` included `mfa` or `hwk`, or the SAML AuthnContext named multi-factor (Q33). */
	idpMfaAsserted: boolean(),
	/** When this session proved a second factor. */
	secondFactorVerifiedAt: timestamp({ withTimezone: true }),
	secondFactorKind: text().$type<SessionSecondFactorKind>(),
	/** Throttled write, at most once a minute, for the org idle timeout (Q30). */
	lastActiveAt: timestamp({ withTimezone: true }),
}, () => [
	check(
		"session_sign_in_method_known",
		sql.raw(`sign_in_method IS NULL OR sign_in_method IN (${sqlList(SESSION_SIGN_IN_METHODS)})`),
	),
	check(
		"session_second_factor_kind_known",
		sql.raw(`second_factor_kind IS NULL OR second_factor_kind IN (${sqlList(SESSION_SECOND_FACTOR_KINDS)})`),
	),
	// A proved factor always names its kind, and a kind is never recorded without the proof.
	check(
		"session_second_factor_pair",
		sql`(second_factor_verified_at IS NULL) = (second_factor_kind IS NULL)`,
	),
]);

// One row per linked social account; carries the provider OAuth tokens that the
// dedicated provider_tokens table used to hold (Phase D full consolidation).
//
// `issuer` was briefly required by Better Auth 1.7.2. Better Auth 1.7.3 reverted that identity
// model, so it remains nullable for compatibility with rows created during the transition.
// `providerId` still names the local provider configuration and `accountId` remains the
// provider-side identifier.
export const account = pgTable("account", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid()
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	accountId: text().notNull(),
	issuer: text(),
	providerId: text().notNull(),
	accessToken: text(),
	refreshToken: text(),
	idToken: text(),
	accessTokenExpiresAt: timestamp({ withTimezone: true }),
	refreshTokenExpiresAt: timestamp({ withTimezone: true }),
	scope: text(),
	password: text(),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

// Email-OTP codes + other short-lived verification values live here.
export const verification = pgTable("verification", {
	id: uuid().primaryKey().defaultRandom(),
	identifier: text().notNull(),
	value: text().notNull(),
	expiresAt: timestamp({ withTimezone: true }).notNull(),
	createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

// Better Auth's built-in rate limiter (rateLimit: { storage: "database" }). One row
// per limit bucket — the adapter keys on `key` (client-IP + normalized path), bumps
// `count`, and stamps `lastRequest` (epoch ms). DB-backed so the counters are shared
// across replicas / survive restarts (lib/rate-limit.ts has its own table,
// rate_limit_buckets — schema/rate-limit-buckets.ts). Column
// names/types mirror @better-auth/core's rateLimit model EXACTLY: key (unique string),
// count (integer), lastRequest (bigint, ms epoch). Property keys are the camelCase
// Better Auth field names; the drizzle instance's casing:"snake_case" maps lastRequest →
// last_request. IDs are uuid to match every other Better Auth table here.
export const rateLimit = pgTable("rate_limit", {
	id: uuid().primaryKey().defaultRandom(),
	// Client-IP + normalized auth path, e.g. "127.0.0.1/sign-in/email-otp".
	key: text().notNull().unique(),
	// Requests seen in the current window.
	count: integer().notNull(),
	// Epoch milliseconds of the most recent request in the window (Better Auth stores
	// Date.now()); bigint to hold the full ms value.
	lastRequest: bigint({ mode: "number" }).notNull(),
});

// Better Auth `@better-auth/passkey` 1.7.29 plugin table (EDN-E9; spec §3.4): a user's WebAuthn
// passkeys and security keys, used as a phishing-resistant second factor and as a first-factor
// sign-in. INERT in community (no passkey plugin → never written), like `sso_provider`. Field for
// field from the plugin's schema at the tag; `credentialID` is unique here (the plugin only indexes
// it) because one authenticator credential belongs to one user. SERVICE-ROLE ONLY
// (programmables.sql), like the other new identity tables.
export const passkey = pgTable("passkey", {
	id: uuid().primaryKey().defaultRandom(),
	name: text(),
	publicKey: text().notNull(),
	userId: uuid()
		.notNull()
		.references(() => user.id, { onDelete: "cascade" }),
	credentialID: text().notNull().unique(),
	counter: integer().notNull(),
	deviceType: text().notNull(),
	backedUp: boolean().notNull(),
	transports: text(),
	createdAt: timestamp({ withTimezone: true }),
	aaguid: text(),
}, (t) => [index("passkey_user_idx").on(t.userId)]);

export type User = typeof user.$inferSelect;
export type Session = typeof session.$inferSelect;
export type Account = typeof account.$inferSelect;
export type Verification = typeof verification.$inferSelect;
export type RateLimit = typeof rateLimit.$inferSelect;
export type Passkey = typeof passkey.$inferSelect;
