// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { accessGuardHttp } from "@/lib/authz/access-guards";
import { authorizeCli, authorizeCliOrg } from "@/lib/authz/guard";
import { deleteTeamAndGrants } from "@/lib/authz/team-delete";
import { cliJson } from "@/lib/cli/respond";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliAccessRemovalResponse } from "@/lib/validations/cli-contract";

/**
 * Deletes a team from organization `id` through the write path the console's Teams page uses
 * (`deleteTeamAndGrants`): behind this route's PDP check, the caller's membership role must hold
 * `team:delete` (owners and admins), and the target rules apply to the grants the team carries, which
 * are revoked with it. `state` is `propagating` while removing their access is still retried.
 */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string; teamId: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor, credential } = auth;
	const { id, teamId } = await params;

	const access = await authorizeCliOrg(actor, credential, id, "manage_members", {
		type: "member",
	});
	if ("error" in access) return access.error;

	try {
		const outcome = await deleteTeamAndGrants(access.actor, teamId);
		if (outcome.kind === "forbidden") {
			return NextResponse.json({ error: "Only an organization owner or admin can delete teams." }, { status: 403 });
		}
		if (outcome.kind === "not-found") {
			return NextResponse.json({ error: "Team not found" }, { status: 404 });
		}
		if (outcome.kind === "refused") {
			const { status, body } = accessGuardHttp(outcome.code);
			return NextResponse.json(body, { status });
		}
		return cliJson(cliAccessRemovalResponse, { ok: true, state: outcome.state });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const DELETE = withCliIdempotency(handleDelete);
