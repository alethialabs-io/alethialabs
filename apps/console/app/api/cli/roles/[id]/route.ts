// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { removeCustomRole, rewriteCustomRole } from "@/lib/authz/custom-role-authoring";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliAccessRemovalResponse, cliRoleUpdateResponse } from "@/lib/validations/cli-contract";
import { updateRoleBody } from "@/lib/validations/cli-request-bodies";
import { authoringRefusalResponse } from "../authoring-refusal";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Rewrites a custom role's name, description and whole permission-key set, through the same
 * authoring path as the updateRole action (lib/authz/custom-role-authoring.ts). The write is
 * classified (lib/authz/access-write.ts): a rewrite that only removes permissions is made by core's
 * store (lib/authz/custom-role-store.ts) on any plan; any other rewrite needs the customRoles
 * entitlement and goes through the ee/ custom roles port. Both answer not-found for a built-in role
 * or another org's, apply the editor privilege ceiling to the keys kept, and — for a role deny grants
 * use — the ceiling on the keys given back and the target rules on the keys added
 * (lib/authz/access-guards.ts); then the tuples of the removed keys are removed (awaited: `state` is
 * `propagating` while that has not finished) and those of added keys written, and the alert and
 * Activity records. Gated on `manage_members` of `member`; refusals are answered by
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
		const { role: updated, state } = await rewriteCustomRole(actor, id, {
			name: parsed.data.name,
			description: parsed.data.description,
			permissionKeys: parsed.data.permission_keys,
		});
		return cliJson(cliRoleUpdateResponse, {
			role: {
				id: updated.id,
				name: updated.name,
				description: updated.description,
				is_builtin: false,
				permission_keys: updated.permissionKeys,
			},
			state,
		});
	} catch (err: unknown) {
		const refused = authoringRefusalResponse(err);
		if (refused) return refused;
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Deletes a custom role, through the same authoring path as the deleteRole action
 * (lib/authz/custom-role-authoring.ts), on any plan: core's store (lib/authz/custom-role-store.ts)
 * deletes only this org's roles that are not built in, so any other id is a no-op. Grants on the
 * role cascade-delete (FK) and their tuples are removed. When deny grants use the role the caller
 * must hold every key it holds (403, `restore_exceeds_privilege`). Then the alert and Activity
 * records. Answers `{ ok, state }`: `propagating` while removing a grant's tuples is being retried. Gated on `manage_members` of `member`; refusals are answered by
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
		const { state } = await removeCustomRole(actor, id);
		return cliJson(cliAccessRemovalResponse, { ok: true, state });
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
