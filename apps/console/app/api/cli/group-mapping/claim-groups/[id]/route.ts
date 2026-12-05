// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { deleteClaimGroup, renameClaimGroup } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readClaimGroups } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	claimGroupWireOf,
	cliClaimGroupDeletedResponse,
	cliClaimGroupResponse,
	renameClaimGroupBody,
} from "@/lib/validations/cli-contract";
import { invalidBody, refusalResponse, thrownResponse } from "../../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups rename`: a claim group's label, through the console's own write
 * (`renameClaimGroup`). Its value never changes: the mappings and the sign-ins match on it. A group of
 * another organization is answered exactly as an unknown one (404).
 */
async function handlePatch(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	const parsed = renameClaimGroupBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await renameClaimGroup({ id, label: parsed.data.label });
			if (!result.ok) return refusalResponse(result.error);
			const renamed = (await readClaimGroups()).find((g) => g.id === id);
			if (!renamed) return NextResponse.json({ error: "Group not found." }, { status: 404 });
			return cliJson(cliClaimGroupResponse, { claim_group: claimGroupWireOf(renamed) });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "claim-groups");
	}
}

/**
 * `alethia sso groups delete`: a claim group, after deleting and undoing every mapping that reads it,
 * through the console's own write (`deleteClaimGroup`).
 */
async function handleDelete(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { id } = await params;
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await deleteClaimGroup({ id });
			if (!result.ok) return refusalResponse(result.error);
			return cliJson(cliClaimGroupDeletedResponse, { deleted: true, mappings_removed: result.data.mappingsRemoved });
		});
	} catch (err: unknown) {
		return thrownResponse(err, "claim-groups");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PATCH = withCliIdempotency(handlePatch);
export const DELETE = withCliIdempotency(handleDelete);
