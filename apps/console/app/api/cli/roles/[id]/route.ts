// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { removeCustomRole, rewriteCustomRole } from "@/lib/authz/custom-role-authoring";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliOkResponse, cliRoleResponse } from "@/lib/validations/cli-contract";
import { updateRoleBody } from "@/lib/validations/cli-request-bodies";
import { authoringRefusalResponse } from "../authoring-refusal";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Rewrites a custom role's name, description and whole permission-key set, through the same
 * authoring path as the updateRole action (lib/authz/custom-role-authoring.ts): the customRoles
 * entitlement, the editor privilege ceiling, the ee/ custom roles port (not-found for a built-in
 * role or another org's), the tuple resync of every grant on the role, then the alert and Activity
 * records. Gated on `manage_members` of `member`; refusals are answered by
 * {@link authoringRefusalResponse}. */
async function handlePut(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = updateRoleBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
	}

	try {
		const updated = await rewriteCustomRole(actor, id, {
			name: parsed.data.name,
			description: parsed.data.description,
			permissionKeys: parsed.data.permission_keys,
		});
		return cliJson(cliRoleResponse, {
			role: {
				id: updated.id,
				name: updated.name,
				description: updated.description,
				is_builtin: false,
				permission_keys: updated.permissionKeys,
			},
		});
	} catch (err: unknown) {
		const refused = authoringRefusalResponse(err);
		if (refused) return refused;
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Deletes a custom role, through the same authoring path as the deleteRole action
 * (lib/authz/custom-role-authoring.ts): the customRoles entitlement, the ee/ custom roles port,
 * then the alert and Activity records. Built-in roles cannot be deleted — the port deletes only
 * this org's roles that are not built in, so any other id is a no-op. Grants on the role
 * cascade-delete (FK). Gated on `manage_members` of `member`; refusals are answered by
 * {@link authoringRefusalResponse}. */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	try {
		await removeCustomRole(actor, id);
		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		const refused = authoringRefusalResponse(err);
		if (refused) return refused;
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PUT = withCliIdempotency(handlePut);
export const DELETE = withCliIdempotency(handleDelete);
