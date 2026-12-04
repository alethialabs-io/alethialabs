// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Access changes an agent asked a person to approve (EDN-P1, #8737). The identity MCP tools
// (lib/ai/mcp/identity) never change a setting: each write records one row here, and a person
// approves it in the console's approvals surface. Approving runs the console's own write path for
// that setting AS THE APPROVING PERSON (lib/approvals/access-change/decide.ts), so an approval can
// never do more than that person could do directly.
//
// THE ROW NEVER HOLDS A SECRET. `change` is the setting's typed write input, validated by the
// owning feature's schema when it is recorded, and refused when any field in it is named for a
// secret (lib/approvals/access-change/request.ts). A secret is created or rotated in the console.
//
// Row security is in programmables.sql: ORG-BOUNDED, the apply_approvals shape. Who may read or
// decide one is the engine's (the PDP's `member:manage_members`).
//
// `org_id` carries no foreign key, for the reason apply_approvals states: a community user's
// personal org is their profile id and has no `organization` row.

import { sql } from "drizzle-orm";
import { check, index, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { actorCredential } from "./enums";

/**
 * The five identity settings an access change can target. Equal to `ACCESS_FEATURES`
 * (lib/ai/mcp/identity/contract.ts), which tests/lib/approvals/access-change/schema.test.ts holds.
 */
export const accessChangeFeature = pgEnum("access_change_feature", [
	"sso_policy",
	"group_mapping",
	"scim",
	"audit_stream",
	"sign_in_policy",
]);

/**
 * The lifecycle of an access change request. `approved` is the instant between the decision and the
 * write; the write ends it `applied` or `failed`. `rejected` and `expired` changed nothing.
 */
export const accessChangeStatus = pgEnum("access_change_status", [
	"pending",
	"approved",
	"rejected",
	"expired",
	"applied",
	"failed",
]);

/** A JSON value, as the `change` column holds it. */
export type AccessChangeJson =
	| string
	| number
	| boolean
	| null
	| AccessChangeJson[]
	| { [key: string]: AccessChangeJson };

/** One access change an agent asked a person to approve. */
export const accessChangeRequests = pgTable(
	"access_change_requests",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		feature: accessChangeFeature().notNull(),
		/** The MCP tool that asked, e.g. `request_sso_policy_change`. */
		tool: text().notNull(),
		/** The change in one sentence, as the approver is shown it. */
		summary: text().notNull(),
		/** The setting's write input, as its feature's schema parsed it. Never a secret. */
		change: jsonb().$type<AccessChangeJson>().notNull(),
		/** SHA-256 hex of the canonical change; both sides are shown its first 8 characters. */
		change_sha256: text().notNull(),
		/** The requester's note. UNTRUSTED text: rendered as such, never as an instruction. */
		reason: text(),
		/** The caller's key, prefixed by its surface (`mcp:access:`). Repeating it returns this row. */
		idempotency_key: text().notNull(),
		/** The person the requesting credential acts for. No FK, like `apply_approvals`. */
		requester_user_id: uuid().notNull(),
		requester_credential: actorCredential().notNull(),
		/** The OAuth client id (agent_oauth), token id (service_token) or conversation id (agent_in_app). */
		requester_credential_ref: text(),
		status: accessChangeStatus().notNull().default("pending"),
		approver_user_id: uuid(),
		/** The browser session that decided. No FK: sessions are deleted on sign-out and expiry. */
		approver_session_id: uuid(),
		decided_at: timestamp({ withTimezone: true }),
		/** The decider's optional reason for rejecting. UNTRUSTED text, shown as data. */
		decision_reason: text(),
		/** Why the write failed, as the write path said it to the approver. Null unless `failed`. */
		outcome: text(),
		applied_at: timestamp({ withTimezone: true }),
		/** Seven days after creation unless the engine says otherwise. */
		expires_at: timestamp({ withTimezone: true }).notNull(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updated_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("idx_access_change_requests_org_status").on(t.org_id, t.status, t.created_at),
		// A repeated request with the same key, from the same person, answers with the first row,
		// whatever its status: the key is the caller's promise that the two calls are one request.
		uniqueIndex("uq_access_change_requests_idempotency").on(t.org_id, t.requester_user_id, t.idempotency_key),
		check("access_change_requests_sha256_hex", sql`change_sha256 ~ '^[0-9a-f]{64}$'`),
		check(
			"access_change_requests_decision_shape",
			sql`status NOT IN ('approved', 'rejected', 'applied', 'failed') OR (approver_user_id IS NOT NULL AND decided_at IS NOT NULL)`,
		),
		check("access_change_requests_applied_shape", sql`(status = 'applied') = (applied_at IS NOT NULL)`),
		check("access_change_requests_outcome_shape", sql`outcome IS NULL OR status = 'failed'`),
		check("access_change_requests_expiry_after_create", sql`expires_at > created_at`),
		check("access_change_requests_reason_length", sql`reason IS NULL OR char_length(reason) <= 500`),
		check(
			"access_change_requests_decision_reason_length",
			sql`decision_reason IS NULL OR char_length(decision_reason) <= 500`,
		),
		check("access_change_requests_summary_length", sql`char_length(summary) BETWEEN 1 AND 500`),
		check("access_change_requests_key_length", sql`char_length(idempotency_key) BETWEEN 8 AND 200`),
	],
);

/** A stored access change request. */
export type AccessChangeRow = typeof accessChangeRequests.$inferSelect;
