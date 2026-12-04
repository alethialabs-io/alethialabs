// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { revokeScimCredential } from "@/app/server/actions/scim";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { cliScimCredentialRevokedResponse } from "@/lib/validations/cli-contract";
import { refusalResponse, thrownResponse } from "../../../../scim-wire";

/**
 * `alethia scim revoke`: revokes one credential of a connection at once — bearer use and every OAuth
 * token issued from it — through the console's own write (`revokeScimCredential`):
 * `member:manage_members`, and NOT the entitlement, so an organization whose plan or licence lapsed
 * can still shut it off.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string; credentialId: string }> }) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id, credentialId } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await revokeScimCredential({ connectionId: id, credentialId });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliScimCredentialRevokedResponse, { revoked: true });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "revoke");
	}
}
