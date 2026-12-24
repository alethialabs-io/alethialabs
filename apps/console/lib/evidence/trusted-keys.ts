// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import type { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { platformSigningKey } from "@/lib/evidence/platform-key";
import { getOrgSigningKeys } from "@/lib/queries/signing";
import type { signingKeyWire } from "@/lib/validations/cli-contract";

/** One key the control plane vouches for, as `GET /api/cli/signing-keys` answers it. */
export type TrustedSigningKey = z.infer<typeof signingKeyWire>;

/**
 * The trusted-key set for evidence-receipt verification (#2331): the organization's retained
 * key_id → public key history (`org_signing_key`, append-only across rotation, so an old receipt
 * stays verifiable) plus the platform key the runner signs with today, when the deployment has one.
 * PUBLIC key material only: custody detail (`key_ref`, `backend`) is not a verifier's business.
 *
 * The one reader behind `alethia verify receipt` (through the CLI route) and the MCP `get_evidence`
 * tool, so both bind a receipt's `key_id` to the same set. Read inside the actor's RLS scope with an
 * explicit `org_id = actor.orgId` predicate; the caller authorizes `view` on the org first.
 */
export async function readTrustedSigningKeys(actor: Actor): Promise<TrustedSigningKey[]> {
	const orgKeys = await withActorScope(actor, (tx) => getOrgSigningKeys(tx, actor.orgId));
	const keys: TrustedSigningKey[] = orgKeys.map((k) => ({
		key_id: k.keyId,
		public_key: k.publicKey,
		algorithm: k.algorithm,
		source: "org" as const,
		provider: k.provider,
		status: k.status,
		active: k.active,
	}));
	// Absent when the deployment configures no signing key: its receipts carry `algorithm:"none"`
	// and there is nothing to vouch for.
	const platform = platformSigningKey();
	if (platform) {
		keys.push({
			key_id: platform.keyId,
			public_key: platform.publicKey,
			algorithm: platform.algorithm,
			source: "platform" as const,
			provider: null,
			status: null,
			active: true,
		});
	}
	return keys;
}
