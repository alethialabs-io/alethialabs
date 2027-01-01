"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SSO identity-provider WRITES (ADR 0005 D4, #6129). The page's reads — the bootstrap and the
// provider list — moved to `lib/rpc/procedures/sso.ts` and are served over GET.
//
// Every mutation is a `defineAction` returning `ActionResult<T>`, gated on `member:manage_members`
// here, and performed through the single sign-on capability port (`SsoPort`, reached through
// `getSsoPort` in lib/enterprise.ts). Each port operation decides the Enterprise `sso` entitlement
// inside the ee/ engine; the entitlement check in `requireSsoAdmin` is defence in depth and answers
// the upsell early. With no ee/ loaded there is no port, and every mutation answers that same
// refusal. The provider id addresses a row of the ADDRESSED org only (`ownedProvider`): another
// org's id is answered exactly as an unknown one is.
//
// Registering, editing and removing a provider go through lib/sso/provider-writes.ts — the write
// path the CLI's `alethia sso create|update|delete` shares (#8317), where the port writes the rows
// itself. Domain verification still reaches @better-auth/sso's own endpoints through `callAuth`.

import type { PermissionHolders } from "@/lib/rpc/procedures/agents";
import type {
	PortResult,
	SsoConfigFields,
	SsoConnectionCheck,
	SsoConnectionTestResult,
	SsoDomainVerificationToken,
	SsoPort,
	SsoPortContext,
} from "@alethia/enterprise-api";
import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { auth } from "@/lib/auth";
import { recordActivity } from "@/lib/authz/activity";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { ssoProvider } from "@/lib/db/schema";
import { getSsoPort } from "@/lib/enterprise";
import { safeFetch } from "@/lib/net/ssrf-guard";
import { type SamlCertificateSummary, summarizeSamlCertificate } from "@/lib/sso/certificate";
import { SAML_METADATA_MAX_BYTES } from "@/lib/sso/saml-metadata";
import { ssoProviderType } from "@/lib/rpc/procedures/sso";
import {
	deleteSsoProviderAs,
	readSamlIdpMetadataAs,
	registerSsoProviderAs,
	type SamlIdpDetails,
	type SsoProviderEdit,
	type SsoWriteRefusal,
	updateSsoProviderAs,
} from "@/lib/sso/provider-writes";
import { sentence } from "@/i18n/sentences";

/** OIDC or SAML — `unknown` when neither config is present (a broken/partial row). */
export type SsoProviderType = "oidc" | "saml" | "unknown";

export interface SsoProviderRow {
	id: string;
	providerId: string;
	domain: string;
	issuer: string;
	type: SsoProviderType;
	domainVerified: boolean;
	/** SAML IdP sign-on URL (entryPoint), if configured. */
	ssoUrl: string | null;
	/** SHA-256 fingerprint of the SAML signing certificate ("AB:CD:…"), if parseable. */
	certFingerprint: string | null;
	/** OIDC client id (never the secret), if configured. */
	clientId: string | null;
	/**
	 * SAML: the IdP's entity id, as stored apart from `issuer` — which on a SAML provider is OUR SP
	 * entity id (#8363). Null for OIDC, or a config that does not hold one.
	 */
	idpEntityId: string | null;
	/** SAML: the signing certificate's subject, fingerprint and expiry — never the PEM. */
	cert: SamlCertificateSummary | null;
	/** How many sign-in accounts are linked through this provider: the people who sign in with it. */
	linkedAccounts: number;
}

export interface SsoFilter {
	search?: string;
	types?: SsoProviderType[];
	/** "verified" | "pending" — the domain-verification state. */
	statuses?: ("verified" | "pending")[];
}

export interface SsoBootstrap {
	/** Enterprise entitlement. */
	sso: boolean;
	/** Non-throwing PDP check — drives whether mutating affordances are enabled. */
	canManage: boolean;
	/**
	 * The ADDRESSED org's id: a new provider is registered for this org, never for whichever org the
	 * session or the browser's store last made active.
	 */
	orgId: string;
	/** Addressed org slug — used to build the SP-initiated start URL. */
	slug: string;
	/** Public origin, for the SP URLs shown to the IdP admin. */
	origin: string;
	/**
	 * The addressed org's display name, read on the server so every section names it the same way in
	 * the server's render and the browser's (the workspace store is not loaded on the server).
	 */
	orgName: string;
	/**
	 * The viewer is an ACTIVE owner (or the person of a personal workspace): the role that changes
	 * sign-in requirements and enforcement. The sections' own reads still decide every control.
	 */
	viewerIsOwner: boolean;
	/** The organization's active owners, asked only when the viewer is not one; null otherwise. */
	owners: PermissionHolders | null;
	/** Who holds `member:manage_members`, asked only when the viewer does not; null otherwise. */
	managers: PermissionHolders | null;
}

/** The refusal an organization without single sign-on is given, and the one with no port at all. */
const SSO_UPSELL = "Single Sign-On requires an Enterprise plan.";

/**
 * Mutations: PDP `manage_members`, the scope's `sso` entitlement, and an installed port. The port's
 * own operation then decides the entitlement again, inside ee/.
 */
async function requireSsoAdmin(): Promise<{ actor: Actor; port: SsoPort }> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	if (!getEntitlements(actor).sso) {
		throw new ActionRefusal("entitlement", SSO_UPSELL, "sso");
	}
	const port = getSsoPort();
	if (!port) throw new ActionRefusal("entitlement", SSO_UPSELL, "sso");
	return { actor, port };
}

/** A shared write's refusal thrown as the matching action refusal, its sentence kept verbatim. */
function throwWriteRefusal(refusal: SsoWriteRefusal): never {
	switch (refusal.kind) {
		case "forbidden":
			throw new ForbiddenError("manage_members", { type: "member" }, refusal.message);
		case "not-entitled":
			throw new ActionRefusal("entitlement", refusal.message, "sso");
		case "not-found":
			throw new ActionRefusal("not-found", refusal.message);
		case "invalid":
		case "conflict":
			throw new ActionRefusal("conflict", refusal.message);
	}
}

/** The value of a port operation, or its refusal thrown as the matching `ActionRefusal`. */
function portValue<T>(result: PortResult<T>): T {
	if (result.ok) return result.value;
	const { refusal } = result;
	if (refusal.reason === "not-found") throw new ActionRefusal("not-found", refusal.message);
	throw new ActionRefusal("entitlement", refusal.message, refusal.capability);
}

/**
 * What every port operation is given: the transport to the SSO plugin's endpoints, as the calling
 * user, and the SSRF-hardened fetch for tenant-supplied URLs.
 */
const portContext: SsoPortContext = {
	transport: async (path: string, body: SsoConfigFields): Promise<unknown> => {
		const res = await callAuth(path, body);
		const text = await res.text();
		if (!text) return null;
		try {
			const parsed: unknown = JSON.parse(text);
			return parsed;
		} catch {
			return null;
		}
	},
	fetch: (url, init) => safeFetch(url, init),
};

/**
 * Dispatches a better-auth endpoint through `auth.handler`, forwarding the caller's cookies.
 *
 * A refusal the plugin (or the middleware in front of it) WROTE for the admin comes back as an
 * `ActionRefusal` carrying the plugin's own sentence (#5445): ANY 4xx (401/403 from the session /
 * access / entitlement middleware included), and any 5xx other than 500 whose body is a better-auth
 * `APIError` with a `code` — the 502 `DOMAIN_VERIFICATION_FAILED` for a TXT record that is not
 * visible yet is that case. `defineAction` hands that sentence to the page verbatim. A 500, and a
 * 5xx with no `code` in its body, is the server failing: it throws a plain Error, which
 * `defineAction` turns into an `unexpected` result whose text never reaches the browser.
 *
 * The SSO endpoints come from the `sso()` plugin, which is loaded through the ee/ seam
 * (getAuthPlugins) — so `auth.api` cannot statically know about them, and the open-core guard
 * forbids importing `@alethia/ee` here to recover the types. `auth.handler` is the typed,
 * cast-free dispatcher, and it still runs better-auth's own middleware (session resolution, the
 * plugin's org-admin `checkProviderAccess`, and the ee entitlement guard).
 */
async function callAuth(path: string, body: unknown): Promise<Response> {
	const h = await headers();
	const origin = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ?? "http://localhost:3000";
	const forwardedHeaders = new Headers(h);
	forwardedHeaders.set("content-type", "application/json");
	const res = await auth.handler(
		new Request(`${origin}/api/auth${path}`, {
			method: "POST",
			headers: forwardedHeaders,
			body: JSON.stringify(body),
		}),
	);
	if (res.ok) return res;
	const text = await res.text();
	let message = text || `SSO request failed (HTTP ${res.status})`;
	// Whether the body is a better-auth `APIError` — `{ code, message }`, a refusal the plugin
	// WROTE — rather than whatever an unhandled failure produced.
	let authored = false;
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string") {
			message = parsed.message;
			authored = "code" in parsed && typeof parsed.code === "string";
		}
	} catch {
		// non-JSON body — keep the raw text
	}
	// A refusal is any 4xx, AND an authored non-500. The second half is not decoration: the plugin
	// answers the commonest verification failure of all — the TXT record is not visible yet — as a
	// 502 `DOMAIN_VERIFICATION_FAILED`, and a 4xx-only rule would have hidden exactly that one.
	const refusal = (res.status >= 400 && res.status < 500) || (authored && res.status !== 500);
	if (refusal) throw new ActionRefusal("conflict", message);
	throw new Error(message);
}

/** Resolves a provider that belongs to the actor's org; any other id is not found. */
async function ownedProvider(actor: Actor, id: string) {
	const [row] = await getServiceDb()
		.select({
			id: ssoProvider.id,
			providerId: ssoProvider.providerId,
			domain: ssoProvider.domain,
			issuer: ssoProvider.issuer,
			oidcConfig: ssoProvider.oidcConfig,
			samlConfig: ssoProvider.samlConfig,
		})
		.from(ssoProvider)
		.where(and(eq(ssoProvider.id, id), eq(ssoProvider.organizationId, actor.orgId)))
		.limit(1);
	if (!row) throw new ActionRefusal("not-found", sentence("identityProviderNotFoundBare"));
	return row;
}

/** A provider addressed by its row id. */
const providerIdInput = z.object({ id: z.string().uuid() });

/** A claim mapping: IdP claim → user field. Only the two the form offers. */
const mappingInput = z.object({ email: z.string().max(256).optional(), name: z.string().max(256).optional() });

/** A registration, as the provider sheet sends it. */
const registerInput = z.object({
	providerId: z.string().trim().min(1).max(64).regex(/^[a-z0-9-]+$/),
	domain: z.string().trim().min(1).max(253),
	/** OIDC: the issuer URL. A SAML provider has none to give: Alethia sets its SP entity id (#8363). */
	issuer: z.string().trim().min(1).max(2048).optional(),
	settings: z.discriminatedUnion("type", [
		z.object({
			type: z.literal("oidc"),
			clientId: z.string().trim().min(1).max(512),
			clientSecret: z.string().trim().min(1).max(4096),
			mapping: mappingInput.optional(),
		}),
		z.object({
			type: z.literal("saml"),
			entryPoint: z.string().trim().min(1).max(2048),
			cert: z.string().trim().min(1).max(20_000),
			/** The IdP's entity id. */
			idpEntityId: z.string().trim().min(1).max(2048).optional(),
			mapping: mappingInput.optional(),
		}),
	]),
});

/** What the provider sheet sends to register a provider ({@link registerSsoProvider}). */
export type SsoRegisterInput = z.input<typeof registerInput>;

/**
 * Registers a provider for the ADDRESSED org through the shared write path: the PDP's
 * `member:manage_members` first, then the caller's active owner/admin membership, the plan, the
 * provider caps and the configuration's own rules (OIDC discovery included). A SAML provider's SP
 * entity id is set by Alethia, never typed (#8363). The domain is unverified until its TXT record is.
 */
export async function registerSsoProvider(
	raw: SsoRegisterInput,
): Promise<ActionResult<{ registered: true; providerId: string }>> {
	return defineAction({
		input: registerInput,
		run: async ({ input }) => {
			const { actor } = await requireSsoAdmin();
			const outcome = await registerSsoProviderAs(actor, input);
			if (!outcome.ok) throwWriteRefusal(outcome.refusal);
			return { registered: true as const, providerId: outcome.value.provider.providerId };
		},
	})(raw);
}

/** An edit: the provider's row id and the fields to merge into its stored config. */
const updateInput = z.object({
	id: z.string().uuid(),
	/** Trust-domain the IdP asserts for. */
	domain: z.string().trim().min(1).max(253).optional(),
	issuer: z.string().trim().min(1).max(2048).optional(),
	/** OIDC. Omit clientSecret to keep the stored one (never send it back to the client). */
	clientId: z.string().trim().min(1).max(512).optional(),
	clientSecret: z.string().trim().min(1).max(4096).optional(),
	/** SAML. */
	entryPoint: z.string().trim().min(1).max(2048).optional(),
	cert: z.string().trim().min(1).max(20_000).optional(),
	idpEntityId: z.string().trim().min(1).max(2048).optional(),
	/** SAML: move a provider registered before #8363 to the SP entity id Alethia gives new ones. */
	useStandardSpEntityId: z.literal(true).optional(),
	/** IdP claim → user field mapping, merged into the stored config. */
	mapping: z.record(z.string().max(64), z.string().max(256)).optional(),
});

/** What the edit form sends ({@link updateSsoProvider}). */
export type SsoUpdateInput = z.input<typeof updateInput>;

/**
 * Updates a provider through the shared write path. The stored oidc/saml config is MERGED, so
 * omitted secrets (clientSecret, cert) are preserved — a secret is never round-tripped to the
 * browser just to save it back. On a SAML provider the SP entity id is never typed: `issuer` there
 * is read as the IdP's entity id (the form before #8363 asked one value for both), and the SP
 * entity id moves only by `useStandardSpEntityId`.
 */
export async function updateSsoProvider(raw: SsoUpdateInput): Promise<ActionResult<{ updated: true }>> {
	return defineAction({
		input: updateInput,
		run: async ({ input }) => {
			const { actor } = await requireSsoAdmin();
			const row = await ownedProvider(actor, input.id);

			const type = ssoProviderType(row.oidcConfig, row.samlConfig);
			const mapping = input.mapping ? { email: input.mapping.email, name: input.mapping.name } : undefined;
			const edit: SsoProviderEdit = {};
			if (input.domain) edit.domain = input.domain;
			if (mapping) edit.mapping = mapping;
			if (type === "oidc") {
				if (input.issuer) edit.issuer = input.issuer;
				const oidc: NonNullable<SsoProviderEdit["oidc"]> = {};
				if (input.clientId) oidc.clientId = input.clientId;
				if (input.clientSecret) oidc.clientSecret = input.clientSecret;
				if (Object.keys(oidc).length > 0) edit.oidc = oidc;
			} else if (type === "saml") {
				const saml: NonNullable<SsoProviderEdit["saml"]> = {};
				if (input.entryPoint) saml.entryPoint = input.entryPoint;
				if (input.cert) saml.cert = input.cert;
				if (input.idpEntityId) saml.idpEntityId = input.idpEntityId;
				// The form before #8363 sends its one "issuer" back on every save; only a changed one is an edit.
				else if (input.issuer && input.issuer !== row.issuer) saml.idpEntityId = input.issuer;
				if (Object.keys(saml).length > 0) edit.saml = saml;
				if (input.useStandardSpEntityId) edit.useStandardSpEntityId = true;
			}

			const outcome = await updateSsoProviderAs(actor, row.id, edit);
			if (!outcome.ok) throwWriteRefusal(outcome.refusal);
			return { updated: true as const };
		},
	})(raw);
}

/** Removes a provider (its users can no longer sign in through it), through the shared write path. */
export async function deleteSsoProvider(
	raw: z.input<typeof providerIdInput>,
): Promise<ActionResult<{ deleted: true }>> {
	return defineAction({
		input: providerIdInput,
		run: async ({ input }) => {
			const { actor } = await requireSsoAdmin();
			const outcome = await deleteSsoProviderAs(actor, input.id);
			if (!outcome.ok) throwWriteRefusal(outcome.refusal);
			return { deleted: true as const };
		},
	})(raw);
}

/** The TXT record an admin publishes to prove control of a provider's domain. */
export type SsoDomainToken = SsoDomainVerificationToken;

/** Mints (or re-mints) the DNS TXT token proving control of the provider's domain. */
export async function requestSsoDomainVerification(
	raw: z.input<typeof providerIdInput>,
): Promise<ActionResult<SsoDomainToken>> {
	return defineAction({
		input: providerIdInput,
		run: async ({ input }) => {
			const { actor, port } = await requireSsoAdmin();
			const row = await ownedProvider(actor, input.id);

			return portValue(await port.requestDomainVerification({ providerId: row.providerId }, portContext));
		},
	})(raw);
}

/** Checks the DNS TXT record and, on success, flips `domain_verified`. */
export async function verifySsoDomain(
	raw: z.input<typeof providerIdInput>,
): Promise<ActionResult<{ verified: true }>> {
	return defineAction({
		input: providerIdInput,
		run: async ({ input }) => {
			const { actor, port } = await requireSsoAdmin();
			const row = await ownedProvider(actor, input.id);

			portValue(await port.verifyDomain({ providerId: row.providerId }, portContext));

			emitAlertEventSafe(actor.orgId, "authz.sso.domain_verified", {
				title: `SSO domain verified: ${row.domain}`,
				severity: "info",
				actor_id: actor.userId,
				action: "edit",
				resource_type: "sso_provider",
				resource_id: row.id,
			});
			recordActivity(actor, "edit", { type: "sso_provider", id: row.id });
			return { verified: true as const };
		},
	})(raw);
}

/** One check of a connection test. */
export type SsoTestCheck = SsoConnectionCheck;
/** A connection test's result: whether every check passed, and each check. */
export type SsoTestResult = SsoConnectionTestResult;

/**
 * A REAL connection preflight, performed by the port inside ee/.
 *  - OIDC: fetch the issuer's discovery document and assert the endpoints + issuer match.
 *  - SAML: parse the signing certificate and assert it isn't expired, and the entryPoint is https.
 *
 * The OIDC fetch targets a TENANT-SUPPLIED url, so the port is handed `safeFetch` (the repo's
 * hardened SSRF sink: https-only, DNS-resolve-then-pin against rebinding, private/loopback/
 * link-local/metadata-IP rejection, per-hop redirect re-validation).
 */
export async function testSsoProvider(raw: z.input<typeof providerIdInput>): Promise<ActionResult<SsoTestResult>> {
	return defineAction({
		input: providerIdInput,
		run: async ({ input }) => {
			const { actor, port } = await requireSsoAdmin();
			const row = await ownedProvider(actor, input.id);
			return portValue(await port.test({ providerId: row.providerId }, portContext));
		},
	})(raw);
}

/** An IdP metadata source: the URL the admin gave, or the XML of the file they chose. */
const samlMetadataInput = z.union([
	z.object({ url: z.string().trim().min(1).max(2048) }),
	z.object({ xml: z.string().min(1).max(SAML_METADATA_MAX_BYTES) }),
]);

/** What the provider sheet sends to read an IdP's metadata ({@link readSamlIdpMetadata}). */
export type SsoSamlMetadataInput = z.input<typeof samlMetadataInput>;

/**
 * Reads a SAML identity provider's metadata into the values the provider sheet fills in — the IdP
 * entity id, its single sign-on URL and its signing certificates (#8363). Writes nothing: the admin
 * checks the values and registers them. A URL is read once, through the outbound guard, and is not
 * kept. Same gate as a registration: `member:manage_members`, an active owner/admin, the plan.
 */
export async function readSamlIdpMetadata(raw: SsoSamlMetadataInput): Promise<ActionResult<SamlIdpDetails>> {
	return defineAction({
		input: samlMetadataInput,
		run: async ({ input }) => {
			const { actor } = await requireSsoAdmin();
			const outcome = await readSamlIdpMetadataAs(actor, input);
			if (!outcome.ok) throwWriteRefusal(outcome.refusal);
			return outcome.value;
		},
	})(raw);
}

/** A pasted signing certificate. */
const certificateInput = z.object({ cert: z.string().trim().min(1).max(20_000) });

/**
 * Summarises a pasted signing certificate for the provider sheet — subject, fingerprint, expiry —
 * so a wrong paste shows before Register (#8363). Null when the text is not a certificate. Writes
 * nothing; asked only by someone who may manage the organization's identity providers.
 */
export async function describeSamlCertificate(
	raw: z.input<typeof certificateInput>,
): Promise<ActionResult<SamlCertificateSummary | null>> {
	return defineAction({
		input: certificateInput,
		run: async ({ input }) => {
			await requireSsoAdmin();
			return summarizeSamlCertificate(input.cert);
		},
	})(raw);
}
