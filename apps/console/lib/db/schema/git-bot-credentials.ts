// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Git bot credentials (#9434): the org's bot identity on GitLab or Bitbucket, from which the console
// mints the short-lived, read-only tokens ArgoCD reads a GitLab or Bitbucket repository with. It is the
// GitLab and Bitbucket counterpart of the GitHub App installation (#9423): no person's OAuth token is
// written into a cluster for a repository a bot credential covers.
//
// Three kinds of credential (lib/git/bot-token/):
//   - `gitlab_group_token` / `gitlab_project_token`: a GitLab group or project access token (a bot
//     user, not a person) with exactly the `read_repository` and `self_rotate` scopes. The console
//     rotates it itself (`POST /{groups|projects}/:id/access_tokens/self/rotate`): once when it is
//     saved, so the copy the person pasted stops working, and then every day. Each rotation revokes
//     the previous token, so a token served to a cluster lives about a day, and at most
//     `GITLAB_TOKEN_LIFETIME_DAYS` if the console stops rotating.
//   - `gitlab_personal_token`: the personal access token of a DEDICATED bot user — a GitLab account
//     the customer creates for Alethia alone, with Reporter (or Developer) access to the namespace —
//     holding the same two scopes. It is how a gitlab.com Free namespace connects, where group and
//     project access tokens need Premium. Rotated the same way
//     (`POST /personal_access_tokens/self/rotate`).
//   - `bitbucket_oauth_consumer`: a private OAuth consumer of a Bitbucket workspace with only the
//     Repositories: Read permission. The console holds its key and secret and mints a two-hour access
//     token per request with the client credentials grant; the token acts as the consumer's app user.
//
// WHAT THIS TABLE HOLDS: a secret. `secret` is an AES-GCM envelope (lib/crypto/secrets.ts) — the
// current GitLab token, or the Bitbucket consumer secret — and `db:reencrypt` re-seals it. The table is
// SERVICE ROLE ONLY (programmables.sql): RLS with no app policy and the app role's grant revoked, as
// for git_app_registrations. Every read and write goes through lib/git/bot-token/store.ts, which
// filters on the caller's org explicitly, and nothing outside it selects `secret`.

import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { EncryptedSecret } from "@/types/jsonb.types";
import { gitProvider } from "./enums";

/** The credential kinds, as `token_kind` stores them. */
export const GIT_BOT_TOKEN_KINDS = [
	"gitlab_group_token",
	"gitlab_project_token",
	"gitlab_personal_token",
	"bitbucket_oauth_consumer",
] as const;
export type GitBotTokenKind = (typeof GIT_BOT_TOKEN_KINDS)[number];

/** A credential's state: `active` mints; `revoked` was refused by its provider and must be replaced. */
export const GIT_BOT_CREDENTIAL_STATUSES = ["active", "revoked"] as const;
export type GitBotCredentialStatus = (typeof GIT_BOT_CREDENTIAL_STATUSES)[number];

export const gitBotCredentials = pgTable(
	"git_bot_credentials",
	{
		id: uuid().primaryKey().defaultRandom(),
		// The org the credential belongs to. Every read filters on it.
		org_id: uuid().notNull(),
		// `gitlab` or `bitbucket`; GitHub reads through its App and has no row here.
		provider: gitProvider().notNull(),
		// The host the credential is valid at: the configured GitLab host, or bitbucket.org.
		host: text().notNull(),
		// What the credential covers, lowercased: a GitLab group or project full path
		// (`acme/platform`), or a Bitbucket workspace slug (`acme`).
		namespace: text().notNull(),
		token_kind: text().$type<GitBotTokenKind>().notNull(),
		// The Bitbucket consumer key. Not a secret on its own; NULL for GitLab.
		client_id: text(),
		// The sealed secret: `{ token }` for GitLab, `{ client_secret }` for Bitbucket.
		secret: jsonb().$type<EncryptedSecret>().notNull(),
		// GitLab only: the current token's id and expiry, and when the console last rotated it.
		token_id: text(),
		token_expires_at: timestamp({ withTimezone: true }),
		rotated_at: timestamp({ withTimezone: true }),
		status: text().$type<GitBotCredentialStatus>().default("active").notNull(),
		// The last failure, as a sentence a person can act on (never a token); NULL after a success.
		last_error: text(),
		// When a token was last minted from this credential.
		last_used_at: timestamp({ withTimezone: true }),
		// Who saved it.
		created_by: uuid().notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		uniqueIndex("git_bot_credentials_org_namespace_uq").on(t.org_id, t.provider, t.host, t.namespace),
		check("git_bot_credentials_provider", sql`${t.provider} IN ('gitlab', 'bitbucket')`),
		check(
			"git_bot_credentials_token_kind",
			sql`${t.token_kind} IN ('gitlab_group_token', 'gitlab_project_token', 'gitlab_personal_token', 'bitbucket_oauth_consumer')`,
		),
		check("git_bot_credentials_status", sql`${t.status} IN ('active', 'revoked')`),
		check(
			"git_bot_credentials_kind_matches_provider",
			sql`(${t.provider} = 'bitbucket') = (${t.token_kind} = 'bitbucket_oauth_consumer')`,
		),
		check("git_bot_credentials_namespace_lower", sql`${t.namespace} = lower(${t.namespace}) AND ${t.namespace} <> ''`),
	],
);

export type GitBotCredential = typeof gitBotCredentials.$inferSelect;
