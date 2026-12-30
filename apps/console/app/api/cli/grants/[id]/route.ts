// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { authorizeCli } from "@/lib/authz/guard";
import { accessGuardHttp } from "@/lib/authz/access-guards";
import { revokeOrgGrant } from "@/lib/authz/grant-revoke";
import { cliJson } from "@/lib/cli/respond";
import { cliAccessRemovalResponse } from "@/lib/validations/cli-contract";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Revokes an access grant through the same path as the revokeGrant action
 * (lib/authz/grant-revoke.ts) and removes its PDP tuples. Gated on `manage_members` of `member`; no
 * `customRoles` feature needed (lib/authz/access-write.ts). Refused by the target rules
 * (lib/authz/access-guards.ts) with their sentence and `reason`: a member's role grant (409), a deny
 * whose removal gives back more than the caller holds and an owner's grant revoked by a non-owner
 * (403). A grant of another org, or one already gone, answers `ok` and changes nothing. `state` is
 * `propagating` while the access removal is still being retried. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	try {
		const outcome = await revokeOrgGrant(actor, id);
		switch (outcome.kind) {
			case "absent":
				return cliJson(cliAccessRemovalResponse, { ok: true, state: "revoked" });
			case "lacks-feature":
				return NextResponse.json(
					{ error: "Access management requires an Enterprise license." },
					{ status: 402 },
				);
			case "refused": {
				const { status, body } = accessGuardHttp(outcome.code);
				return NextResponse.json(body, { status });
			}
			case "done":
				return cliJson(cliAccessRemovalResponse, { ok: true, state: outcome.state });
		}
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
