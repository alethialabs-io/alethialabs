// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { ssoProvider } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { deleteSsoProviderAs, updateSsoProviderAs } from "@/lib/sso/provider-writes";
import { cliOkResponse, cliSsoProviderResponse } from "@/lib/validations/cli-contract";
import { updateSsoProviderBody } from "@/lib/validations/cli-request-bodies";
import { editOf, providerRow, ssoRefusalResponse, ssoWireOf } from "../sso-write";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Reads a single SSO identity provider by id, scoped to the active org. Gated on
 * `view` of `org`. 404 when the provider doesn't exist in the org. */
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	try {
		const [row] = await getServiceDb()
			.select()
			.from(ssoProvider)
			.where(
				and(eq(ssoProvider.id, id), eq(ssoProvider.organizationId, actor.orgId)),
			)
			.limit(1);
		if (!row) {
			return NextResponse.json({ error: "SSO provider not found" }, { status: 404 });
		}
		return cliJson(cliSsoProviderResponse, { sso_provider: ssoWireOf(row) });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/**
 * Changes an identity provider of the active org, through the write path the console's provider
 * sheet uses (`updateSsoProviderAs`): behind this route's PDP check, an active owner or admin, the
 * `sso` entitlement, and the configuration's rules on the merged result. An omitted field keeps its
 * stored value, a secret included. A changed domain is unverified again; a change to who the
 * provider's identities are is refused (409) while any account signs in through it. A provider of
 * another org is 404.
 */
async function handlePatch(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const parsed = updateSsoProviderBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body";
		return NextResponse.json({ error: message }, { status: 400 });
	}

	try {
		const edit = await editOf(actor, parsed.data);
		if (!edit.ok) return ssoRefusalResponse(edit.refusal);
		const outcome = await updateSsoProviderAs(actor, id, edit.value);
		if (!outcome.ok) return ssoRefusalResponse(outcome.refusal);
		const row = await providerRow(actor.orgId, outcome.value.id);
		if (!row) return NextResponse.json({ error: "SSO provider not found" }, { status: 404 });
		return cliJson(cliSsoProviderResponse, { sso_provider: ssoWireOf(row) });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/**
 * Removes an identity provider of the active org, and the sign-in accounts linked through it,
 * through the write path the console uses (`deleteSsoProviderAs`). People who signed in through it
 * can no longer do so. A provider of another org is 404.
 */
async function handleDelete(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	try {
		const outcome = await deleteSsoProviderAs(actor, id);
		if (!outcome.ok) return ssoRefusalResponse(outcome.refusal);
		return cliJson(cliOkResponse, { ok: true });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PATCH = withCliIdempotency(handlePatch);
export const DELETE = withCliIdempotency(handleDelete);
