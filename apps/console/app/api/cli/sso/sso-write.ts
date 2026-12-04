// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI's half of the SSO provider write path (#8317): the wire bodies turned into the shared
// write path's input, and its refusals turned into HTTP answers. Every rule lives in
// lib/sso/provider-writes.ts, which the console's SSO server actions call too.

import "server-only";
import { NextResponse } from "next/server";
import type { z } from "zod";
import type { Actor } from "@/lib/authz/types";
import { and, eq } from "drizzle-orm";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { ssoProvider } from "@/lib/db/schema";
import { summarizeSamlCertificate } from "@/lib/sso/certificate";
import {
	readSamlIdpMetadataAs,
	type SamlIdpDetails,
	type SsoProviderDraft,
	type SsoProviderEdit,
	type SsoWriteOutcome,
	type SsoWriteRefusal,
} from "@/lib/sso/provider-writes";
import { oidcRedirectUri, samlSpUrls } from "@/lib/sso/sp-urls";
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

/** A JSON config column, or null when it is absent or unreadable. */
function config(text: string | null): unknown {
	if (!text) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed;
	} catch {
		return null;
	}
}

/** A string member of an unknown object, or undefined. */
function str(value: unknown, field: string): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const member: unknown = Reflect.get(value, field);
	return typeof member === "string" && member !== "" ? member : undefined;
}

/**
 * An sso_provider row in the CLI's wire shape (#8363). The oidc/saml config JSON — and any client
 * secret in it — is never on the wire: only the protocol (from which config is present), the
 * domain, the issuer, whether the domain is verified, Alethia's details for the IdP (each URL
 * carrying the provider id) and the IdP's details as stored, its certificate summarised.
 */
export function ssoWireOf(row: typeof ssoProvider.$inferSelect) {
	const origin = getAuthConfig().baseURL;
	const saml = row.oidcConfig ? null : config(row.samlConfig);
	if (row.oidcConfig) {
		return {
			id: row.id,
			provider_type: "oidc",
			domain: row.domain,
			issuer: row.issuer,
			enabled: row.domainVerified,
			sp: { redirect_uri: oidcRedirectUri(origin, row.providerId) },
			idp: { issuer: row.issuer },
		};
	}
	const urls = samlSpUrls(origin, row.providerId);
	const cert = str(saml, "cert");
	const summary = cert ? summarizeSamlCertificate(cert) : null;
	return {
		id: row.id,
		provider_type: "saml",
		domain: row.domain,
		issuer: row.issuer,
		enabled: row.domainVerified,
		sp: { entity_id: row.issuer, acs_url: urls.acsUrl, metadata_url: urls.metadataUrl },
		idp: {
			entity_id: str(Reflect.get(Object(saml), "idpMetadata"), "entityID"),
			sso_url: str(saml, "entryPoint"),
			certificate: summary
				? { subject: summary.subject, sha256: summary.sha256, not_after: summary.notAfter, expired: summary.expired }
				: undefined,
		},
	};
}

/** The claim mapping a body names, or undefined when it names none. */
function mappingOf(body: { mapping_email?: string; mapping_name?: string }) {
	if (body.mapping_email === undefined && body.mapping_name === undefined) return undefined;
	return { email: body.mapping_email, name: body.mapping_name };
}

/**
 * The IdP's details read from the metadata a body names, or null when it names none (#8363). A
 * value the body ALSO passes explicitly wins over the metadata's.
 */
async function metadataOf(
	actor: Actor,
	body: { idp_metadata_url?: string; idp_metadata_xml?: string },
): Promise<SsoWriteOutcome<SamlIdpDetails | null>> {
	if (body.idp_metadata_url !== undefined) return readSamlIdpMetadataAs(actor, { url: body.idp_metadata_url });
	if (body.idp_metadata_xml !== undefined) return readSamlIdpMetadataAs(actor, { xml: body.idp_metadata_xml });
	return { ok: true, value: null };
}

/**
 * A create body as the shared write path's draft. The body schema has already required each
 * protocol's fields; a SAML body's IdP metadata is read here and fills the values it did not pass.
 */
export async function draftOf(
	actor: Actor,
	body: z.infer<typeof createSsoProviderBody>,
): Promise<SsoWriteOutcome<SsoProviderDraft>> {
	const mapping = mappingOf(body);
	if (body.type === "oidc") {
		return {
			ok: true,
			value: {
				providerId: body.provider_id,
				issuer: body.issuer,
				domain: body.domain,
				settings: { type: "oidc", clientId: body.client_id ?? "", clientSecret: body.client_secret ?? "", mapping },
			},
		};
	}
	const read = await metadataOf(actor, body);
	if (!read.ok) return read;
	const md = read.value;
	return {
		ok: true,
		value: {
			providerId: body.provider_id,
			// A CLI from before #8363 sent the IdP's entity id as the issuer; the write path reads it so.
			issuer: body.issuer,
			domain: body.domain,
			settings: {
				type: "saml",
				entryPoint: body.entry_point ?? md?.ssoUrl ?? "",
				cert: body.cert ?? md?.cert ?? "",
				idpEntityId: body.idp_entity_id ?? md?.entityId,
				mapping,
			},
		},
	};
}

/**
 * An update body as the shared write path's edit: each protocol's fields in its own section. A
 * body's IdP metadata fills the SAML values it did not pass — reading it again is how a rotated
 * signing certificate is picked up.
 */
export async function editOf(
	actor: Actor,
	body: z.infer<typeof updateSsoProviderBody>,
): Promise<SsoWriteOutcome<SsoProviderEdit>> {
	const read = await metadataOf(actor, body);
	if (!read.ok) return read;
	const md = read.value;
	const edit: SsoProviderEdit = {};
	if (body.domain !== undefined) edit.domain = body.domain;
	if (body.issuer !== undefined) edit.issuer = body.issuer;
	const mapping = mappingOf(body);
	if (mapping) edit.mapping = mapping;
	if (body.client_id !== undefined || body.client_secret !== undefined) {
		edit.oidc = { clientId: body.client_id, clientSecret: body.client_secret };
	}
	const entryPoint = body.entry_point ?? md?.ssoUrl;
	const cert = body.cert ?? md?.cert;
	const idpEntityId = body.idp_entity_id ?? md?.entityId;
	if (entryPoint !== undefined || cert !== undefined || idpEntityId !== undefined) {
		edit.saml = { entryPoint, cert, idpEntityId };
	}
	return { ok: true, value: edit };
}

/**
 * The provider row `id` of org `orgId`, read back after a write so the answer carries what was
 * stored — Alethia's details for the IdP and the IdP's details (#8363) — or null when it is gone.
 */
export async function providerRow(orgId: string, id: string) {
	const [row] = await getServiceDb()
		.select()
		.from(ssoProvider)
		.where(and(eq(ssoProvider.id, id), eq(ssoProvider.organizationId, orgId)))
		.limit(1);
	return row ?? null;
}
