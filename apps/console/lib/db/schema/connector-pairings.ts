// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector auto-pairing (lib/connectors/pairing.ts): one row per code a connect sheet minted.
//
// The sheet mints a one-time code and shows it in the setup command (`--pair <code>`). The setup
// script, which runs unauthenticated in the customer's cloud shell, POSTs the PUBLIC ids it created
// with that code to `POST /api/connectors/pair`; the row takes them as `result`, and the open sheet
// reads them and fills its fields. The person still presses Connect.
//
// WHAT THIS TABLE MUST NEVER HOLD: the code itself. Only its SHA-256 (`code_hash`) is stored, so a
// read of the table (a backup, a replica, a support query) yields nothing that can be redeemed. A
// fast hash is right here: the code is 192 random bits, so nothing can be guessed offline either.
// `result` holds public ids only, each checked against its connect form's shape by the endpoint.
//
// LIFETIME. A row is redeemable until `expires_at` (15 minutes) and exactly once: the redeem is one
// UPDATE … WHERE submitted_at IS NULL AND expires_at > now(). The reconcile loop's
// `connector-pairing-sweep` deletes rows an hour past their window (lib/connectors/pairing-server.ts).
//
// TENANCY. `org_id` is the minting actor's org (the address's), `user_id` the minting person. The RLS
// policy (programmables.sql) is org- AND user-scoped, the kubeconfig_mint_requests shape: a pairing is
// its minter's alone, so a teammate in the same org cannot read the ids another person is about to
// connect. No FK on `org_id`, for the reason cli_service_tokens records: a personal scope's org id is
// its profile id, not an `organization` row. The unauthenticated redeem and the sweep run on the
// service role and filter on the code hash, the org and the cloud explicitly.

import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { ConnectorPairingValues } from "@/types/jsonb.types";
import { profiles } from "./accounts";

export const connectorPairings = pgTable(
	"connector_pairings",
	{
		// The sheet's read handle (`connectors.pairing`) and the id the change hint carries. Not secret:
		// knowing it reads nothing without the minter's session (RLS).
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		user_id: uuid()
			.notNull()
			.references(() => profiles.id, { onDelete: "cascade" }),
		// Which cloud's script may redeem it. A code minted on the AWS sheet does not fill the Azure one.
		provider: text().notNull(),
		// SHA-256 of the code, lowercase hex. Never the code.
		code_hash: text().notNull(),
		// The ids the script delivered. NULL until it has.
		result: jsonb().$type<ConnectorPairingValues>(),
		submitted_at: timestamp({ withTimezone: true }),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		expires_at: timestamp({ withTimezone: true }).notNull(),
	},
	(t) => [
		uniqueIndex("connector_pairings_code_hash_key").on(t.code_hash),
		index("idx_connector_pairings_org_user").on(t.org_id, t.user_id),
		index("idx_connector_pairings_expires").on(t.expires_at),
		check("connector_pairings_provider", sql`${t.provider} IN ('aws', 'azure', 'gcp', 'alibaba')`),
		check("connector_pairings_code_hash_shape", sql`${t.code_hash} ~ '^[0-9a-f]{64}$'`),
		// A result exists exactly when it was submitted.
		check("connector_pairings_result_iff_submitted", sql`(${t.result} IS NULL) = (${t.submitted_at} IS NULL)`),
		// The result is a small object of ids; this caps what a row can be made to hold.
		check(
			"connector_pairings_result_size",
			sql`${t.result} IS NULL OR (jsonb_typeof(${t.result}) = 'object' AND octet_length(${t.result}::text) <= 2048)`,
		),
		check("connector_pairings_window", sql`${t.expires_at} > ${t.created_at}`),
	],
);

export type ConnectorPairing = typeof connectorPairings.$inferSelect;
export type NewConnectorPairing = typeof connectorPairings.$inferInsert;
