// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { readTrustedSigningKeys } from "@/lib/evidence/trusted-keys";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliSigningKeysResponse } from "@/lib/validations/cli-contract";

/**
 * The trusted-key set for evidence-receipt verification (#2331).
 *
 * `alethia verify receipt` binds a `SignedReceipt.key_id` to a key the control plane vouches for,
 * rather than to the public key the receipt carries about itself — a self-signed receipt verifies
 * against its own embedded key no matter who made it, so self-verification proves the blob was not
 * mangled and nothing more.
 *
 * Returns PUBLIC key material only: the org's retained key_id→public_key history
 * (`org_signing_key`, append-only across rotation so old receipts stay verifiable) plus the
 * platform key the runner actually signs with today. `key_ref` and `backend` are deliberately not
 * on the wire — custody detail is not a verifier's business, and `key_ref` names a resource in the
 * customer's cloud.
 *
 * Org-gated (`view` on `org`) and read with an explicit `org_id = actor.orgId` predicate inside the
 * actor-scoped transaction, so a caller sees only the addressed org's keys. The
 * platform entry is the same for everyone and is not org-specific.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		// The same set the MCP `get_evidence` tool verifies against (lib/evidence/trusted-keys.ts).
		const signing_keys = await readTrustedSigningKeys(actor);
		return cliJson(cliSigningKeysResponse, { signing_keys });
	} catch (err: unknown) {
		const message =
			err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}
