// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI's half of the SSO provider write path (#8317): the wire bodies turned into the shared
// write path's input, and its refusals turned into HTTP answers. Every rule lives in
// lib/sso/provider-writes.ts, which the console's SSO server actions call too.

import type { SsoStoredProvider } from "@alethia/enterprise-api";
import { NextResponse } from "next/server";
import type { z } from "zod";
import type { SsoProviderDraft, SsoProviderEdit, SsoWriteRefusal } from "@/lib/sso/provider-writes";
import type { createSsoProviderBody, updateSsoProviderBody } from "@/lib/validations/cli-request-bodies";

/** The HTTP status each refusal is answered with. */
const REFUSAL_STATUS: { readonly [K in SsoWriteRefusal["kind"]]: number } = {
	forbidden: 403,
	"not-entitled": 403,
	"not-found": 404,
	invalid: 400,
	conflict: 409,
};

/** The CLI response for a write the shared path refused, with its sentence. */
export function ssoRefusalResponse(refusal: SsoWriteRefusal): Response {
	return NextResponse.json({ error: refusal.message }, { status: REFUSAL_STATUS[refusal.kind] });
}

/** A stored provider in the CLI's wire shape (the same shape `GET /api/cli/sso` lists). */
export function storedToWire(provider: SsoStoredProvider) {
	return {
		id: provider.id,
		provider_type: provider.type,
		domain: provider.domain,
		issuer: provider.issuer,
		enabled: provider.domainVerified,
	};
}

/** The claim mapping a body names, or undefined when it names none. */
function mappingOf(body: { mapping_email?: string; mapping_name?: string }) {
	if (body.mapping_email === undefined && body.mapping_name === undefined) return undefined;
	return { email: body.mapping_email, name: body.mapping_name };
}

/** A create body as the shared write path's draft. The body schema has already required each protocol's fields. */
export function draftOf(body: z.infer<typeof createSsoProviderBody>): SsoProviderDraft {
	const base = { providerId: body.provider_id, issuer: body.issuer, domain: body.domain };
	const mapping = mappingOf(body);
	if (body.type === "oidc") {
		return {
			...base,
			settings: { type: "oidc", clientId: body.client_id ?? "", clientSecret: body.client_secret ?? "", mapping },
		};
	}
	return {
		...base,
		settings: {
			type: "saml",
			entryPoint: body.entry_point ?? "",
			cert: body.cert ?? "",
			idpEntityId: body.idp_entity_id,
			mapping,
		},
	};
}

/** An update body as the shared write path's edit: each protocol's fields in its own section. */
export function editOf(body: z.infer<typeof updateSsoProviderBody>): SsoProviderEdit {
	const edit: SsoProviderEdit = {};
	if (body.domain !== undefined) edit.domain = body.domain;
	if (body.issuer !== undefined) edit.issuer = body.issuer;
	const mapping = mappingOf(body);
	if (mapping) edit.mapping = mapping;
	if (body.client_id !== undefined || body.client_secret !== undefined) {
		edit.oidc = { clientId: body.client_id, clientSecret: body.client_secret };
	}
	if (body.entry_point !== undefined || body.cert !== undefined || body.idp_entity_id !== undefined) {
		edit.saml = { entryPoint: body.entry_point, cert: body.cert, idpEntityId: body.idp_entity_id };
	}
	return edit;
}
