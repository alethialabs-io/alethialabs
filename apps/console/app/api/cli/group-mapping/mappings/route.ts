// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { createRoleMapping } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readGroupMappings } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	cliGroupMappingCreatedResponse,
	cliGroupMappingsResponse,
	createRoleMappingBody,
	mappingWireOf,
	reconcileWireOf,
} from "@/lib/validations/cli-contract";
import { invalidBody, refusalResponse, sourceOf, thrownResponse } from "../group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups mappings list`: the organization's mappings, oldest first, each with the group
 * it reads and the team or member role it grants. The console page's own read (`readGroupMappings`),
 * gated on `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const mappings = await runWithActor(auth.actor, () => readGroupMappings());
		return cliJson(cliGroupMappingsResponse, { mappings: mappings.map(mappingWireOf) });
	} catch (err: unknown) {
		return thrownResponse(err, "mappings");
	}
}

/**
 * `alethia sso groups mappings add-role`: maps a group to the member role (`admin` or `member`, never
 * owner) through the console's own write (`createRoleMapping`), which then reconciles every active
 * member. 201 with the mapping and what applying it changed.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = createRoleMappingBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await createRoleMapping({ source: sourceOf(parsed.data), role: parsed.data.role });
			if (!result.ok) return refusalResponse(result.error);
			const created = (await readGroupMappings()).find((m) => m.id === result.data.id);
			if (!created) return NextResponse.json({ error: "Mapping not found." }, { status: 404 });
			return cliJson(
				cliGroupMappingCreatedResponse,
				{ mapping: mappingWireOf(created), reconciled: reconcileWireOf(result.data.reconciled) },
				{ status: 201 },
			);
		});
	} catch (err: unknown) {
		return thrownResponse(err, "mappings");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
