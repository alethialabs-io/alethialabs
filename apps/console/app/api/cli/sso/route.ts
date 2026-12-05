// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { eq } from "drizzle-orm";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { ssoProvider } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { registerSsoProviderAs } from "@/lib/sso/provider-writes";
import { cliSsoProviderCreatedResponse, cliSsoProvidersResponse } from "@/lib/validations/cli-contract";
import { createSsoProviderBody } from "@/lib/validations/cli-request-bodies";
import { draftOf, providerRow, ssoRefusalResponse, ssoWireOf } from "./sso-write";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * Lists the active org's configured SSO identity providers (OIDC + SAML). Scoped by org_id, gated
 * on `view` of `org`. Community builds have no sso plugin, so the table is empty.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const rows = await getServiceDb()
			.select()
			.from(ssoProvider)
			.where(eq(ssoProvider.organizationId, actor.orgId));

		return cliJson(cliSsoProvidersResponse, {
			sso_providers: rows.map(ssoWireOf),
		});
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/**
 * Registers an identity provider for the active org, through the write path the console's provider
 * sheet uses (`registerSsoProviderAs`): behind this route's PDP check (`member:manage_members`), the
 * caller must be an active owner or admin, the org must hold the Enterprise `sso` entitlement, the
 * provider caps must have room, and the configuration must pass the identity provider's own checks
 * (OIDC discovery included). 201 with the provider, unverified, and the DNS TXT record that will
 * verify its domain. A SAML body's IdP metadata (URL or document) is read first and fills the values
 * it did not pass. The client secret and the certificate are never returned.
 */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const parsed = createSsoProviderBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const message = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request body";
		return NextResponse.json({ error: message }, { status: 400 });
	}

	try {
		const draft = await draftOf(actor, parsed.data);
		if (!draft.ok) return ssoRefusalResponse(draft.refusal);
		const outcome = await registerSsoProviderAs(actor, draft.value);
		if (!outcome.ok) return ssoRefusalResponse(outcome.refusal);
		const row = await providerRow(actor.orgId, outcome.value.provider.id);
		if (!row) return NextResponse.json({ error: "SSO provider not found" }, { status: 404 });
		return cliJson(
			cliSsoProviderCreatedResponse,
			{ sso_provider: ssoWireOf(row), domain_verification: outcome.value.domainVerification },
			{ status: 201 },
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
