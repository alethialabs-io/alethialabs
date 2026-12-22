// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import {
	asPairingValues,
	type MintedPairing,
	PAIRING_CLOUDS,
	PAIRING_CODE_PREFIX,
	PAIRING_TTL_MS,
	type PairingCloud,
	type PairingRead,
	type PairingSubmission,
} from "@/lib/connectors/pairing";
import { getServiceDb, withActorScope } from "@/lib/db";
import { connectorPairings } from "@/lib/db/schema";

// Connector auto-pairing, the server half (the wire half and the design are lib/connectors/pairing.ts;
// the row is lib/db/schema/connector-pairings.ts).
//
// Three operations, each with its own trust boundary:
//   · MINT (`startConnectorPairing`, a server action): the signed-in person, through the app role, so
//     RLS's WITH CHECK proves the row is theirs in their org. The code is returned ONCE and never
//     stored; only its SHA-256 is.
//   · REDEEM (`POST /api/connectors/pair`, unauthenticated): the service role, one UPDATE whose WHERE
//     is the whole verdict — this code's hash, this org, this cloud, not yet redeemed, not expired. So
//     a replay, a code from another org's sheet, a code for another cloud and an expired code all fail
//     the same way, in the same statement, and none can tell the caller which it was.
//   · READ (`connectors.pairing`, an oRPC query): the minter, through the app role (RLS: org AND user).

/**
 * Whether connector auto-pairing is on for this deployment. OFF unless the operator sets
 * `ALETHIA_CONNECTOR_PAIRING_ENABLED=true`: with it off the sheet shows the command without `--pair`,
 * nothing is minted, and the redeem endpoint answers 404. "Paste all" works either way.
 */
export function isConnectorPairingEnabled(): boolean {
	return process.env.ALETHIA_CONNECTOR_PAIRING_ENABLED === "true";
}

/** SHA-256 of a pairing code, lowercase hex — the only form of a code the database ever holds. */
export function hashPairingCode(code: string): string {
	return createHash("sha256").update(code, "utf8").digest("hex");
}

/** A fresh pairing code: the prefix and 24 random bytes as base64url (192 bits). */
function newPairingCode(): string {
	return `${PAIRING_CODE_PREFIX}${randomBytes(24).toString("base64url")}`;
}

/** Narrows a stored provider string to a {@link PairingCloud}; the CHECK constraint makes this total. */
function asPairingCloud(value: string): PairingCloud {
	const cloud = PAIRING_CLOUDS.find((c) => c === value);
	if (!cloud) throw new Error("connector_pairings.provider holds a cloud the CHECK does not allow");
	return cloud;
}

/**
 * Mints a pairing for `actor` in their org, for `cloud`. Returns the read handle and the code — the
 * code exists only in this return value and in the command the sheet shows. Through the app role, so
 * the RLS policy's WITH CHECK refuses a row that is not the actor's own in the actor's org.
 */
export async function mintPairing(actor: Actor, cloud: PairingCloud, now: number = Date.now()): Promise<MintedPairing> {
	const code = newPairingCode();
	const expiresAt = new Date(now + PAIRING_TTL_MS);
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.insert(connectorPairings)
			.values({
				org_id: actor.orgId,
				user_id: actor.userId,
				provider: cloud,
				code_hash: hashPairingCode(code),
				expires_at: expiresAt,
			})
			.returning({ id: connectorPairings.id, expires_at: connectorPairings.expires_at }),
	);
	return { pairingId: row.id, code, expiresAt: row.expires_at.toISOString() };
}

/** The pairing a redeem landed on: whose it is, for the Activity record. */
export interface RedeemedPairing {
	pairingId: string;
	orgId: string;
	userId: string;
}

/**
 * Redeems a code: stores the delivered ids on the one live, unredeemed pairing of that code, org and
 * cloud. Returns the pairing that took them (its id, org and minter, for the audit record), or null. One statement on the service role — the row is located
 * by the code's HASH through a unique index, so the lookup compares digests, never the secret, and
 * the database's comparison time says nothing about the code. Everything that can be wrong with a
 * code (unknown, used, expired, another org's, another cloud's) is the same `null`.
 */
export async function redeemPairing(submission: PairingSubmission): Promise<RedeemedPairing | null> {
	const values = asPairingValues(submission.values);
	const rows = await getServiceDb()
		.update(connectorPairings)
		.set({ result: values, submitted_at: sql`now()` })
		.where(
			and(
				eq(connectorPairings.code_hash, hashPairingCode(submission.code)),
				eq(connectorPairings.org_id, submission.org),
				eq(connectorPairings.provider, values.cloud),
				isNull(connectorPairings.submitted_at),
				gt(connectorPairings.expires_at, sql`now()`),
			),
		)
		.returning({ id: connectorPairings.id, org_id: connectorPairings.org_id, user_id: connectorPairings.user_id });
	const row = rows[0];
	return rows.length === 1 && row ? { pairingId: row.id, orgId: row.org_id, userId: row.user_id } : null;
}

/**
 * The minter's read of one pairing, or null when the actor cannot see it (another person's, another
 * org's, swept, or no such id — RLS makes these indistinguishable).
 */
export async function readPairing(actor: Actor, pairingId: string, now: Date = new Date()): Promise<PairingRead | null> {
	const [row] = await withActorScope(actor, (tx) =>
		tx
			.select({
				id: connectorPairings.id,
				provider: connectorPairings.provider,
				result: connectorPairings.result,
				expires_at: connectorPairings.expires_at,
			})
			.from(connectorPairings)
			.where(eq(connectorPairings.id, pairingId))
			.limit(1),
	);
	if (!row) return null;
	const status = row.result ? "received" : row.expires_at.getTime() <= now.getTime() ? "expired" : "waiting";
	return {
		pairingId: row.id,
		cloud: asPairingCloud(row.provider),
		status,
		expiresAt: row.expires_at.toISOString(),
		values: row.result,
	};
}
