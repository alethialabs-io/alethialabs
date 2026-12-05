// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Idempotency keys for the CLI's mutating requests (CLI-L11b, #6932; cli-finish spec §4.5).
//
// A CLI request that carries `Idempotency-Key` claims one row here before the route does anything,
// and the route's answer is stored on that row. The same caller sending the same key again within
// the row's lifetime gets the stored answer back instead of a second run of the route. The engine
// is lib/cli/idempotency.ts.
//
// THE ROW IS TENANT- AND CALLER-SCOPED. A key is unique per (org, caller), where the org is the one
// the request was authorized in and the caller is the person (a device login) or the service token.
// A key is the caller's own promise, so another caller sending the same string never reaches this
// row, and nor does the same person acting in another org.
//
// THE ROW HOLDS A RESPONSE, SO IT HOLDS SECRETS. A route may answer with a value it shows exactly
// once (a service token, a runner registration token), so the stored body is sealed with the
// instance key (lib/crypto/secrets.ts) and the key itself is stored only as a SHA-256. Row security
// is in programmables.sql: SERVICE ROLE ONLY, and the app role's grant is revoked, because nothing
// but the CLI routes — which run on the service role — ever reads it.
//
// `org_id` carries no foreign key, for the reason apply_approvals states: a community user's
// personal org is their profile id and has no `organization` row. Rows expire after a day and the
// sweep (lib/cli/idempotency-sweep.ts) deletes them.

import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { EncryptedSecret } from "@/types/jsonb.types";

/** One claimed idempotency key and, once the route answered, the answer. */
export const cliIdempotencyKeys = pgTable(
	"cli_idempotency_keys",
	{
		id: uuid().primaryKey().defaultRandom(),
		/** The org the request was authorized in. */
		org_id: uuid().notNull(),
		/** `user:<uuid>` for a device login, `service_token:<uuid>` for a service token. */
		caller: text().notNull(),
		/** SHA-256 hex of the `Idempotency-Key` value. The value itself is never stored. */
		key_sha256: text().notNull(),
		/** SHA-256 hex over the method, the path with its query, and the body of the first request. */
		request_sha256: text().notNull(),
		/** `in_progress` while the first request runs; `completed` once its answer is stored. */
		state: text().notNull().default("in_progress"),
		/** Names the request holding the claim, so a request that lost it cannot store over another's answer. */
		claim_token: uuid().notNull(),
		/** When the current claim was taken. A claim older than the takeover window may be taken over. */
		locked_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		response_status: integer(),
		response_content_type: text(),
		/**
		 * The answer's body, sealed. Null on a completed row whose body was too large to store: that
		 * answer is not replayed, and the request is not run again either.
		 */
		response_body: jsonb().$type<EncryptedSecret>(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		/** A day after the claim. After it the key is free again, and the sweep deletes the row. */
		expires_at: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		uniqueIndex("uq_cli_idempotency_keys_scope").on(t.org_id, t.caller, t.key_sha256),
		index("idx_cli_idempotency_keys_expires_at").on(t.expires_at),
		check(
			"cli_idempotency_keys_caller_shape",
			sql`caller ~ '^(user|service_token):[0-9a-f-]{36}$'`,
		),
		check("cli_idempotency_keys_key_sha256_hex", sql`key_sha256 ~ '^[0-9a-f]{64}$'`),
		check("cli_idempotency_keys_request_sha256_hex", sql`request_sha256 ~ '^[0-9a-f]{64}$'`),
		check("cli_idempotency_keys_state", sql`state IN ('in_progress', 'completed')`),
		check(
			"cli_idempotency_keys_response_shape",
			sql`(state = 'completed') = (response_status IS NOT NULL) AND (state = 'completed' OR response_body IS NULL)`,
		),
		check(
			"cli_idempotency_keys_status_range",
			sql`response_status IS NULL OR response_status BETWEEN 100 AND 599`,
		),
		check("cli_idempotency_keys_expiry_after_create", sql`expires_at > created_at`),
	],
);

/** A stored idempotency key row. */
export type CliIdempotencyKeyRow = typeof cliIdempotencyKeys.$inferSelect;
