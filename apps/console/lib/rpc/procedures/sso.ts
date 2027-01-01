// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type {
	SsoBootstrap,
	SsoFilter,
	SsoProviderRow,
	SsoProviderType,
} from "@/app/server/actions/sso";
import { decidersFor } from "@/lib/approvals/deciders";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { toPdpRole } from "@/lib/authz/org-access-control";
import type { Actor } from "@/lib/authz/types";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { account, member, organization, ssoProvider, user } from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";
import { summarizeSamlCertificate } from "@/lib/sso/certificate";

// THE SSO READS (ADR 0005 D1, #6129). Both bodies MOVED here from `app/server/actions/sso.ts`
// (`getSsoBootstrap`, `listSsoProviders`) — not wrapped — so the page reads them over GET and its
// RSC prefetch calls the same function in-process. The authorization is the one they had as actions:
// `member:view`, asked quietly (no activity entry). A viewer without it gets a typed FORBIDDEN, which
// the page renders as its no-access state.
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`);
// every predicate is `organization_id = actor.orgId`. No input names an org or a row: the provider
// list's input is a filter (text, protocol, verification state) applied inside the addressed org.
//
// The plan gate (the `sso` entitlement) is not a refusal of these reads: the page decides it on the
// server and renders the upsell as its whole body, so neither read is asked for an org without it.

/** A SAML config as stored (JSON text): only the fields the page shows. */
interface SamlCfg {
	entryPoint?: string;
	cert?: string;
	idpMetadata?: { entityID?: string };
}

/** An OIDC config as stored (JSON text): only the client id — never the secret. */
interface OidcCfg {
	clientId?: string;
}

/** Parses a stored JSON config column, or null when it is absent or unreadable. */
export function parseSsoConfig<T>(s: string | null): T | null {
	if (!s) return null;
	try {
		return JSON.parse(s);
	} catch {
		return null;
	}
}

/** SHA-256 fingerprint of a SAML signing cert (PEM or bare base64), or null. */
function certFingerprint(cert?: string): string | null {
	return cert ? (summarizeSamlCertificate(cert)?.sha256 ?? null) : null;
}

/**
 * Which protocol a row is configured for. A row with an oidcConfig is OIDC; with a samlConfig,
 * SAML; with NEITHER it is broken — `unknown` rather than silently claiming SAML.
 */
export function ssoProviderType(oidcConfig: string | null, samlConfig: string | null): SsoProviderType {
	if (oidcConfig) return "oidc";
	if (samlConfig) return "saml";
	return "unknown";
}

/**
 * The public origin the SP URLs are built on: the auth server's own base URL, because the ACS,
 * metadata, callback and start routes are the auth server's and live wherever it is served. No
 * hosted default (EDN-H7, #6904): a self-hosted instance must never hand its IdP the hosted
 * service's URLs, and `getAuthConfig()` already refuses an instance with no base URL at all.
 */
function publicOrigin(): string {
	return getAuthConfig().baseURL.replace(/\/+$/, "");
}

/** How many names a "who can change this" sentence shows; the rest are a count. */
const NAMES_SHOWN = 3;

/**
 * The organization's ACTIVE owners as the page names them: up to three names, alphabetically, and how
 * many more. An owner with no name on record is counted, not listed. The read that asks is already
 * `member:view`, the permission that lets a person see the members list, so this names nobody that
 * list would not.
 */
async function ownerHolders(orgId: string): Promise<PermissionHolders> {
	const rows = await getServiceDb()
		.select({ name: user.name, role: member.role })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
	const owners = rows.filter((r) => toPdpRole(r.role) === "owner");
	const named = owners
		.map((r) => r.name ?? "")
		.filter((name) => name !== "")
		.sort((a, b) => a.localeCompare(b));
	const names = named.slice(0, NAMES_SHOWN);
	return { names, more: owners.length - names.length };
}

/**
 * Who holds `member:manage_members` in the viewer's organization, asked of the PDP per member
 * (`decidersFor`, the same check the provider, group-mapping and SCIM writes make), named only to a
 * viewer the PDP lets see members.
 */
async function managerHolders(actor: Actor): Promise<PermissionHolders | null> {
	const answers = await decidersFor(actor, [
		{ key: "manage_members", action: "manage_members", resource: { type: "member" }, exclude: null },
	]);
	const d = answers.get("manage_members");
	return d ? { names: d.names, more: d.more } : null;
}

/** Whether `userId` is an ACTIVE owner of `orgId`, by the role the PDP reads. */
async function isActiveOwner(userId: string, orgId: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ role: member.role })
		.from(member)
		.where(and(eq(member.userId, userId), eq(member.organizationId, orgId), eq(member.status, "active")))
		.limit(1);
	return row !== undefined && toPdpRole(row.role) === "owner";
}

/**
 * Everything the SSO page needs that isn't the provider list: the `sso` entitlement, a
 * non-throwing manage-permission check, the addressed org's id, slug and name (registration and the
 * SP-initiated start URL name THIS org, never the session's), the public origin, and who can change
 * what (org settings design 2026-12-31, Δ3): whether the viewer is an owner, and — only for what the
 * viewer cannot change — who can, by name. `member:view`.
 *
 * Capability flags only: every write re-checks its own permission, and the sections' reads
 * (`ssoEnforcement.state`, `signInPolicy.policy`) still decide each control.
 */
export async function readSsoBootstrap(): Promise<SsoBootstrap> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const personal = actor.orgId === actor.userId;
	const [[org], decision, owner] = await Promise.all([
		getServiceDb()
			.select({ slug: organization.slug, name: organization.name })
			.from(organization)
			.where(eq(organization.id, actor.orgId))
			.limit(1),
		getPdp().can(actor, "manage_members", { type: "member" }),
		personal ? Promise.resolve(true) : isActiveOwner(actor.userId, actor.orgId),
	]);
	const [owners, managers] = await Promise.all([
		owner ? Promise.resolve(null) : ownerHolders(actor.orgId),
		decision.allowed ? Promise.resolve(null) : managerHolders(actor),
	]);
	return {
		sso: getEntitlements(actor).sso,
		canManage: decision.allowed,
		orgId: actor.orgId,
		slug: org?.slug ?? "",
		origin: publicOrigin(),
		orgName: org?.name || org?.slug || "",
		viewerIsOwner: owner,
		owners,
		managers,
	};
}

/**
 * The addressed org's SSO providers, filtered SERVER-SIDE by search (providerId / domain /
 * issuer), protocol and verification status, in a stable order (provider id). `member:view`.
 */
export async function readSsoProviders(filter: SsoFilter = {}): Promise<SsoProviderRow[]> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const rows = await getServiceDb()
		.select({
			id: ssoProvider.id,
			providerId: ssoProvider.providerId,
			domain: ssoProvider.domain,
			issuer: ssoProvider.issuer,
			oidcConfig: ssoProvider.oidcConfig,
			samlConfig: ssoProvider.samlConfig,
			domainVerified: ssoProvider.domainVerified,
		})
		.from(ssoProvider)
		.where(eq(ssoProvider.organizationId, actor.orgId))
		// ORDERED: the list is re-read on every hint, and an unordered answer re-orders the rail
		// under the person reading it. `providerId` is unique, so the order is total.
		.orderBy(ssoProvider.providerId);
	const linked = await linkedAccounts(rows.map((r) => r.providerId));

	const q = filter.search?.trim().toLowerCase();
	return rows
		.map((r) => {
			const saml = parseSsoConfig<SamlCfg>(r.samlConfig);
			return {
				id: r.id,
				providerId: r.providerId,
				domain: r.domain,
				issuer: r.issuer,
				type: ssoProviderType(r.oidcConfig, r.samlConfig),
				domainVerified: r.domainVerified,
				ssoUrl: saml?.entryPoint ?? null,
				certFingerprint: certFingerprint(saml?.cert),
				clientId: parseSsoConfig<OidcCfg>(r.oidcConfig)?.clientId ?? null,
				idpEntityId: saml?.idpMetadata?.entityID ?? null,
				cert: saml?.cert ? summarizeSamlCertificate(saml.cert) : null,
				linkedAccounts: linked.get(r.providerId) ?? 0,
			};
		})
		.filter((p) => {
			if (q && !`${p.providerId} ${p.domain} ${p.issuer}`.toLowerCase().includes(q)) return false;
			if (filter.types?.length && !filter.types.includes(p.type)) return false;
			if (filter.statuses?.length) {
				const status = p.domainVerified ? "verified" : "pending";
				if (!filter.statuses.includes(status)) return false;
			}
			return true;
		});
}

/**
 * How many sign-in accounts each provider id has linked — the people who sign in through it. A
 * change to a provider's identity (its SP entity id among them) is refused while this is not zero,
 * so the page says so before the admin asks (#8363).
 */
async function linkedAccounts(providerIds: readonly string[]): Promise<Map<string, number>> {
	if (providerIds.length === 0) return new Map();
	const counts = await getServiceDb()
		.select({ providerId: account.providerId, n: count() })
		.from(account)
		.where(inArray(account.providerId, [...providerIds]))
		.groupBy(account.providerId);
	return new Map(counts.map((c): [string, number] => [c.providerId, c.n]));
}

/** The provider list's filter (`normalizeSsoQuery()`), validated. */
const providersInput = z.object({
	search: z.string().max(200).optional(),
	types: z.array(z.enum(["oidc", "saml", "unknown"])).max(3).optional(),
	statuses: z.array(z.enum(["verified", "pending"])).max(2).optional(),
});

/** The SSO reads (#6129). Both answer `member:view`; a refusal is a typed FORBIDDEN. */
export const ssoRouter = {
	bootstrap: query.handler(() => readSsoBootstrap()),
	providers: query.input(providersInput).handler(({ input }) => readSsoProviders(input)),
};
