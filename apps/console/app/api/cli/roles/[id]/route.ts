// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { removeCustomRole } from "@/lib/authz/custom-role-authoring";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { cliOkResponse } from "@/lib/validations/cli-contract";
import { authoringRefusalResponse } from "../authoring-refusal";

/** Deletes a custom role, through the same authoring path as the deleteRole action
 * (lib/authz/custom-role-authoring.ts): the customRoles entitlement, the ee/ custom roles port,
 * then the alert and Activity records. Built-in roles cannot be deleted — the port deletes only
 * this org's roles that are not built in, so any other id is a no-op. Grants on the role
 * cascade-delete (FK). Gated on `manage_members` of `member`; refusals are answered by
 * {@link authoringRefusalResponse}. */
export async function DELETE(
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
