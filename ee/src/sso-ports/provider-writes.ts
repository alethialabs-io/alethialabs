// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// THE ONE WRITE PATH for an organization's identity providers (#8317). The console's provider sheet
// and the CLI's `alethia sso create|update|delete` both reach these through the port, so the two
// surfaces cannot drift.
//
// They used to be @better-auth/sso's own endpoints (`/sso/register`, `/sso/update-provider`,
// `/sso/delete-provider`). Those sit behind the plugin's session middleware, so a CLI token cannot
// reach them, and inventing a session for one would be a second, stranger door. So, by the
// maintainer's ruling of 2026-12-01, these functions repeat what the plugin checked
// (@better-auth/sso 1.7.28, `routes/sso.ts` and `routes/providers.ts`), write the rows themselves,
// and perform the plugin's side effect (the domain-verification token in the `verification` table).
//
// WHAT THE CALLER DOES FIRST, and these do not: the PDP check and the caller's ACTIVE owner/admin
// membership (core's lib/sso/provider-writes.ts). These add the rules the plugin and the two
// plugins mounted after it applied, in the plugin's order:
//
//   register  the `sso` entitlement (./index.ts) · a provider id no other sign-in method uses
//             (the plugin's reserved set) · the configuration's own rules (below) · a provider id
//             no row has · at most `providersLimit` (the plugin's default, 10) providers registered
//             by one user · at most SSO_PROVIDERS_MAX per organization (../sso-provider-cap.ts) —
//             the last three re-asked inside one transaction holding a per-organization lock, so
//             two concurrent registrations cannot both pass the caps. Then the verification token.
//   update    the entitlement of the provider's owner · the provider is the caller's
//             organization's · the configuration's rules on the MERGED result · a changed domain is
//             un-verified · a change to who the provider's identities are is refused while any
//             account signs in through it · a domain change that would un-verify the last verified
//             provider of an organization that enforces single sign-on is refused. The row is locked
//             for the read-merge-write.
//   delete    the entitlement · the provider is the caller's organization's · not the last
//             verified provider of an organization that enforces single sign-on
//             (../enforced-sso/provider-guard.ts) · its linked sign-in accounts go with it, in one
//             transaction.
//
// THE CONFIGURATION IS NARROWER THAN THE PLUGIN'S, ON PURPOSE. The port takes exactly what the
// console's form takes (OIDC: client id, client secret, claim mapping; SAML: sign-on URL, signing
// certificate, IdP entity id, claim mapping). Every plugin check that applies to those fields is
// repeated here; the plugin's checks for fields this path cannot write (IdP/SP metadata XML and its
// size cap, signature/digest algorithm choices, explicit OIDC endpoints, private_key_jwt) have
// nothing to check.
//
// OIDC DISCOVERY IS THE CALLER'S (`SsoWriteContext.discoverOidc`, #8362). It used to be the plugin's
// exported `discoverOIDCConfig`, which reads only from an origin the authentication server's
// `trustedOrigins` accepts — a list that also governs redirect and callback trust, so a customer's
// own IdP was refused unless an operator widened that for everyone. The core now reads the issuer's
// own discovery document through its outbound guard for customer URLs (public https addresses only,
// redirects re-checked) and validates it; this module stores what that answers. It runs on register,
// and on an update that moves an OIDC provider to another issuer, so the stored endpoints are always
// the stored issuer's.

import type {
  PortRefusal,
  PortResult,
  SsoAttributeMapping,
  SsoDiscoveredOidc,
  SsoOwnedProviderRef,
  SsoProtocolSettings,
  SsoRegistered,
  SsoRegisterInput,
  SsoStoredProvider,
  SsoUpdateInput,
  SsoWriteContext,
} from "@alethia/enterprise-api";
import { X509Certificate } from "node:crypto";
import { generateRandomString } from "better-auth/crypto";
import { type SQL, sql } from "drizzle-orm";
import {
  LAST_VERIFIED_PROVIDER_DOMAIN_MESSAGE,
  LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE,
  takesLastVerifiedProvider,
} from "../enforced-sso/provider-guard";
import { SSO_PROVIDERS_FULL_MESSAGE, SSO_PROVIDERS_MAX, countOrgProviders } from "../sso-provider-cap";
import type { ScopeQueryRunner } from "../scope";
import { certificatePem } from "./connection-test";

/** A tagged-SQL runner that can also run a callback inside one transaction. */
export interface SsoWriteDb extends ScopeQueryRunner {
  transaction<T>(run: (tx: ScopeQueryRunner) => Promise<T>): Promise<T>;
}

/** The capability every refusal names. */
const CAPABILITY = "sso";

/** The plugin's default `providersLimit`: how many providers one USER may register (index.ts sets none). */
export const SSO_PROVIDERS_PER_USER = 10;

/** How long a domain-verification token stays valid: the plugin's seven days. */
export const SSO_DOMAIN_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The account provider ids better-auth uses for its own sign-in methods. The plugin refuses an SSO
 * provider id equal to one of these, or to a configured social or trusted provider, which the caller
 * passes as `reservedProviderIds`.
 */
export const BUILT_IN_ACCOUNT_PROVIDER_IDS: readonly string[] = [
  "credential",
  "email-otp",
  "magic-link",
  "phone-number",
  "anonymous",
  "siwe",
];

/** The OIDC config fields whose change moves which identities the provider's accounts belong to. */
const OIDC_IDENTITY_FIELDS = [
  "authorizationEndpoint",
  "clientId",
  "discoveryEndpoint",
  "jwksEndpoint",
  "tokenEndpoint",
  "userInfoEndpoint",
] as const;

// The plugin's sentences, kept word for word so a refusal reads the same from either path.
export const SSO_RESERVED_PROVIDER_ID_MESSAGE = "This providerId is reserved and cannot be used for an SSO provider";
export const SSO_PROVIDER_ID_TAKEN_MESSAGE = "SSO provider with this providerId already exists";
export const SSO_USER_LIMIT_MESSAGE = "You have reached the maximum number of SSO providers";
export const SSO_IDENTITY_LOCKED_MESSAGE = "Cannot change SSO provider identity fields while linked accounts exist";
export const SSO_NO_FIELDS_MESSAGE = "No fields provided for update";
export const SSO_PROVIDER_NOT_FOUND = "Provider not found";
export const SSO_PRIVATE_KEY_JWT_MESSAGE =
  "private_key_jwt authentication requires either a resolvePrivateKey callback or a privateKey in defaultSSO";
export const SSO_EDITED_CONCURRENTLY_MESSAGE = "The provider changed while it was being edited. Try again.";

/** A refusal of `reason` with `message`. */
function refuse(reason: PortRefusal["reason"], message: string): { ok: false; refusal: PortRefusal } {
  return { ok: false, refusal: { reason, capability: CAPABILITY, message } };
}

/** A success. */
function ok<T>(value: T): PortResult<T> {
  return { ok: true, value };
}

/** Whether `value` parses as an absolute http(s) URL — the plugin's `z.string().url()` for these fields. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** A mapping with its empty members dropped, or undefined when none is left. */
function cleanMapping(mapping: SsoAttributeMapping | undefined): SsoAttributeMapping | undefined {
  if (!mapping) return undefined;
  const out: SsoAttributeMapping = {};
  if (mapping.email) out.email = mapping.email;
  if (mapping.name) out.name = mapping.name;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The configuration rules of one protocol's settings that need no network, or null when they hold. */
export function settingsRefusal(issuer: string, settings: SsoProtocolSettings): string | null {
  if (!isHttpUrl(issuer)) return "The issuer must be a URL";
  if (settings.type === "oidc") {
    if (!settings.clientId.trim()) return "The client ID is required";
    if (!settings.clientSecret.trim()) {
      return "clientSecret is required when using client_secret_basic or client_secret_post authentication";
    }
    return null;
  }
  if (!isHttpUrl(settings.entryPoint)) {
    return "SAML configuration requires either idpMetadata.metadata (IdP metadata XML), idpMetadata.singleSignOnService, or a valid entryPoint URL";
  }
  if (!settings.cert.trim()) {
    return "samlConfig requires either a signing certificate (cert or idpMetadata.cert) or an idpMetadata.metadata XML document.";
  }
  if (!settings.idpEntityId.trim()) {
    return "SAML manual IdP configuration requires idpMetadata.entityID; issuer identifies the service provider and cannot identify the IdP";
  }
  return samlIdentityRefusal(issuer, settings.idpEntityId) ?? certificateRefusal(settings.cert);
}

/** The refusal for an IdP entity id equal to our SP entity id (#8363). */
export const SSO_IDP_ENTITY_IS_SP_MESSAGE =
  "That is Alethia's SP entity ID. Enter your IdP's own entity ID here.";

/** The refusal for a signing certificate that does not parse. */
export const SSO_CERT_UNREADABLE_MESSAGE =
  "This is not a certificate. Paste the whole block from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.";

/** How a certificate's expiry is written in a refusal: "1 Mar 2025". */
const EXPIRY_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/**
 * The refusal for an IdP entity id that is the provider's own SP entity id, or null. The two are
 * different parties of one trust: an IdP configured with our id would be asked to vouch for itself.
 * Before #8363 the form asked one "issuer" for both, so a provider registered then may hold the
 * same value in each — an update that changes neither is not asked this (see `resolveUpdate`).
 */
export function samlIdentityRefusal(spEntityId: string, idpEntityId: string): string | null {
  return spEntityId.trim() === idpEntityId.trim() ? SSO_IDP_ENTITY_IS_SP_MESSAGE : null;
}

/**
 * The refusal for a signing certificate the plugin could not verify an assertion with: one that is
 * not an X.509 certificate, or one that has expired (sign-in through it would fail at once).
 *
 * @param cert the certificate as PEM or bare base64
 * @param now the moment the expiry is judged at
 */
export function certificateRefusal(cert: string, now: Date = new Date()): string | null {
  let notAfter: Date;
  try {
    notAfter = new Date(new X509Certificate(certificatePem(cert)).validTo);
  } catch {
    return SSO_CERT_UNREADABLE_MESSAGE;
  }
  if (Number.isNaN(notAfter.getTime())) return SSO_CERT_UNREADABLE_MESSAGE;
  if (notAfter.getTime() <= now.getTime()) {
    return `This certificate expired on ${EXPIRY_DATE.format(notAfter)}, so sign-in would fail. Download the current one from your IdP.`;
  }
  return null;
}

/** The stored OIDC config JSON the plugin writes for a discovered provider. */
function oidcConfigJson(
  hydrated: SsoDiscoveredOidc,
  settings: Extract<SsoProtocolSettings, { type: "oidc" }>,
): string {
  return JSON.stringify({
    issuer: hydrated.issuer,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    authorizationEndpoint: hydrated.authorizationEndpoint,
    tokenEndpoint: hydrated.tokenEndpoint,
    tokenEndpointAuthentication: hydrated.tokenEndpointAuthentication,
    jwksEndpoint: hydrated.jwksEndpoint,
    pkce: true,
    discoveryEndpoint: hydrated.discoveryEndpoint,
    mapping: cleanMapping(settings.mapping),
    userInfoEndpoint: hydrated.userInfoEndpoint,
    overrideUserInfo: false,
  });
}

/** The stored SAML config JSON the plugin writes for a manually configured provider. */
function samlConfigJson(issuer: string, settings: Extract<SsoProtocolSettings, { type: "saml" }>): string {
  return JSON.stringify({
    issuer,
    entryPoint: settings.entryPoint,
    cert: settings.cert,
    idpMetadata: { entityID: settings.idpEntityId },
    mapping: cleanMapping(settings.mapping),
  });
}

/** A string column of a row, or null. */
function text(row: unknown, column: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value: unknown = Reflect.get(row, column);
  return typeof value === "string" ? value : null;
}

/** A provider row as these functions read it. */
export interface ProviderRow {
  id: string;
  providerId: string;
  organizationId: string | null;
  domain: string;
  issuer: string;
  oidcConfig: string | null;
  samlConfig: string | null;
  domainVerified: boolean;
}

/** Reads a provider row, or throws on a row of a shape this module does not understand. */
function providerRow(row: unknown): ProviderRow {
  const id = text(row, "id");
  const providerId = text(row, "provider_id");
  const domain = text(row, "domain");
  const issuer = text(row, "issuer");
  const verified: unknown = typeof row === "object" && row !== null ? Reflect.get(row, "domain_verified") : undefined;
  if (!id || !providerId || domain === null || issuer === null || typeof verified !== "boolean") {
    throw new Error("sso provider-writes: provider row has an unexpected shape");
  }
  return {
    id,
    providerId,
    organizationId: text(row, "organization_id"),
    domain,
    issuer,
    oidcConfig: text(row, "oidc_config"),
    samlConfig: text(row, "saml_config"),
    domainVerified: verified,
  };
}

/** The columns every provider read selects. */
const PROVIDER_COLUMNS = sql`id::text as id, provider_id, organization_id::text as organization_id, domain, issuer, oidc_config, saml_config, domain_verified`;

/** The stored provider a write answers with. */
function stored(row: ProviderRow, organizationId: string): SsoStoredProvider {
  return {
    id: row.id,
    providerId: row.providerId,
    organizationId,
    domain: row.domain,
    issuer: row.issuer,
    type: row.oidcConfig ? "oidc" : "saml",
    domainVerified: row.domainVerified,
  };
}

/** A count column of the first row. */
function firstCount(rows: unknown[]): number {
  const row = rows[0];
  const n: unknown = typeof row === "object" && row !== null ? Reflect.get(row, "n") : undefined;
  if (typeof n !== "number") throw new Error("sso provider-writes: count query returned no number");
  return n;
}

/** Whether a thrown database error is a unique violation (a provider id another write took first). */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code: unknown = Reflect.get(error, "code");
  if (code === "23505") return true;
  const cause: unknown = Reflect.get(error, "cause");
  return cause !== error && isUniqueViolation(cause);
}

/** What `refusedOrRow` answers inside the registration transaction. */
type InsertOutcome = { ok: true; row: ProviderRow } | { ok: false; refusal: PortRefusal };

/**
 * Registers a provider for `input.organizationId` (whose entitlement the caller decided): the
 * plugin's checks, then the row, then the domain-verification token.
 *
 * @param db the service connection
 * @param input the provider to register
 * @param ctx the authentication server's parts these checks repeat
 * @param tokenPrefix the plugin's `domainVerification.tokenPrefix`
 */
export async function registerProvider(
  db: SsoWriteDb,
  input: SsoRegisterInput,
  ctx: SsoWriteContext,
  tokenPrefix: string,
): Promise<PortResult<SsoRegistered>> {
  const reserved = new Set([...BUILT_IN_ACCOUNT_PROVIDER_IDS, ...ctx.reservedProviderIds]);
  if (reserved.has(input.providerId)) return refuse("invalid", SSO_RESERVED_PROVIDER_ID_MESSAGE);
  const invalid = settingsRefusal(input.issuer, input.settings);
  if (invalid) return refuse("invalid", invalid);

  let oidcConfig: string | null = null;
  let samlConfig: string | null = null;
  if (input.settings.type === "oidc") {
    const discovered = await ctx.discoverOidc(input.issuer);
    if (!discovered.ok) return refuse("invalid", discovered.message);
    // The plugin refuses private_key_jwt without a key resolver, and index.ts configures none.
    if (discovered.config.tokenEndpointAuthentication === "private_key_jwt") {
      return refuse("invalid", SSO_PRIVATE_KEY_JWT_MESSAGE);
    }
    oidcConfig = oidcConfigJson(discovered.config, input.settings);
  } else {
    samlConfig = samlConfigJson(input.issuer, input.settings);
  }

  let outcome: InsertOutcome;
  try {
    outcome = await db.transaction(async (tx): Promise<InsertOutcome> => {
      // One registration per organization at a time, so the caps below are read and kept by the
      // same transaction (../sso-provider-cap.ts had to count twice around the plugin's own insert).
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`sso_provider:${input.organizationId}`}))`);
      const taken = await tx.execute(sql`select 1 from sso_provider where provider_id = ${input.providerId} limit 1`);
      if (taken.length > 0) return refuse("conflict", SSO_PROVIDER_ID_TAKEN_MESSAGE);
      const byUser = firstCount(
        await tx.execute(sql`select count(*)::int as n from sso_provider where user_id = ${ctx.actorUserId}::uuid`),
      );
      if (byUser >= SSO_PROVIDERS_PER_USER) return refuse("conflict", SSO_USER_LIMIT_MESSAGE);
      if ((await countOrgProviders(tx, input.organizationId)) >= SSO_PROVIDERS_MAX) {
        return refuse("conflict", SSO_PROVIDERS_FULL_MESSAGE);
      }
      const rows = await tx.execute(sql`
        insert into sso_provider (issuer, domain, provider_id, oidc_config, saml_config, user_id, organization_id, domain_verified)
        values (${input.issuer}, ${input.domain}, ${input.providerId}, ${oidcConfig}, ${samlConfig},
                ${ctx.actorUserId}::uuid, ${input.organizationId}::uuid, false)
        returning ${PROVIDER_COLUMNS}
      `);
      return { ok: true, row: providerRow(rows[0]) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) return refuse("conflict", SSO_PROVIDER_ID_TAKEN_MESSAGE);
    throw error;
  }
  if (!outcome.ok) return outcome;

  // The plugin mints the token after the row exists, outside its write, and so does this: a token
  // that failed to store leaves a provider whose verification an administrator re-requests.
  const record = `_${tokenPrefix}-${outcome.row.providerId}`;
  const token = generateRandomString(24);
  await ctx.storeVerificationValue({
    identifier: record,
    value: token,
    expiresAt: new Date(Date.now() + SSO_DOMAIN_TOKEN_TTL_MS),
  });
  return ok({ provider: stored(outcome.row, input.organizationId), domainVerification: { record, token } });
}

/** A JSON object column, parsed, or null when absent or not an object. */
function parseConfig(value: string | null): { [field: string]: unknown } | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const out: { [field: string]: unknown } = {};
    for (const [key, field] of Object.entries(parsed)) out[key] = field;
    return out;
  } catch {
    return null;
  }
}

/** A member of a parsed object, or undefined. */
function member(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** A canonical rendering of a value for comparison, independent of object key order. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(Reflect.get(value, key))}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

/** Whether `a` and `b` differ. */
function changed(a: unknown, b: unknown): boolean {
  return stable(a) !== stable(b);
}

/**
 * Who a SAML provider's identities are, for the linked-account rule: the IdP's entity id and the
 * sign-on service its assertions answer, plus the audience. A config that carries IdP metadata XML,
 * or no entity id at all, cannot be read without the plugin's SAML parser, so it answers null and the
 * caller treats any edit of it as a change of identity — the conservative reading.
 */
function samlIdentity(config: { [field: string]: unknown }): string | null {
  const idp = member(config, "idpMetadata");
  if (member(idp, "metadata")) return null;
  const entityId = member(idp, "entityID");
  if (typeof entityId !== "string" || entityId === "") return null;
  const services = member(idp, "singleSignOnService");
  return stable({
    entityId,
    services: Array.isArray(services) && services.length > 0 ? services : member(config, "entryPoint"),
    audience: member(config, "audience"),
  });
}

/** What an update resolved to before its write: the changed columns, and whether identity moved. */
interface ResolvedUpdate {
  columns: { domain?: string; issuer?: string; domainVerified?: false; oidcConfig?: string; samlConfig?: string };
  identityChanged: boolean;
}

/**
 * The merged columns of an edit of `row`, or the refusal the plugin would answer.
 *
 * @param row the stored provider, as the update's transaction holds it
 * @param input the edit
 * @param discovered the new issuer's discovery, which an edit moving an OIDC provider to another
 *   issuer needs: its endpoints replace the old issuer's
 */
export function resolveUpdate(
  row: ProviderRow,
  input: SsoUpdateInput,
  discovered?: SsoDiscoveredOidc,
): ResolvedUpdate | PortRefusal {
  const invalid = (message: string): PortRefusal => ({ reason: "invalid", capability: CAPABILITY, message });
  const columns: ResolvedUpdate["columns"] = {};
  let identityChanged = false;
  if (input.issuer !== undefined) {
    if (!isHttpUrl(input.issuer)) return invalid("The issuer must be a URL");
    columns.issuer = input.issuer;
    if (input.issuer !== row.issuer) identityChanged = true;
  }
  if (input.domain !== undefined) {
    columns.domain = input.domain;
    if (input.domain !== row.domain) columns.domainVerified = false;
  }
  const issuer = columns.issuer ?? row.issuer;

  // A SAML provider's SP entity id lives in its config as well as its column (the plugin builds the
  // SP from `samlConfig.issuer`), so an issuer edit rewrites the config even with no SAML section.
  const samlIssuerMoved = input.issuer !== undefined && row.samlConfig !== null && row.oidcConfig === null;
  if (input.saml || samlIssuerMoved) {
    const current = parseConfig(row.samlConfig);
    if (!current) return invalid("Cannot update SAML config for a provider that doesn't have SAML configured");
    const edit: NonNullable<SsoUpdateInput["saml"]> = input.saml ?? {};
    if (edit.entryPoint !== undefined && !isHttpUrl(edit.entryPoint)) {
      return invalid(
        "SAML configuration requires either idpMetadata.metadata (IdP metadata XML), idpMetadata.singleSignOnService, or a valid entryPoint URL",
      );
    }
    const currentIdp = member(current, "idpMetadata");
    const idpMetadata: { [field: string]: unknown } = {};
    if (typeof currentIdp === "object" && currentIdp !== null) {
      for (const [key, field] of Object.entries(currentIdp)) idpMetadata[key] = field;
    }
    if (edit.idpEntityId !== undefined) idpMetadata.entityID = edit.idpEntityId;
    const merged: { [field: string]: unknown } = {
      ...current,
      issuer,
      entryPoint: edit.entryPoint ?? member(current, "entryPoint"),
      cert: edit.cert ?? member(current, "cert"),
      idpMetadata,
      mapping: edit.mapping ? cleanMapping(edit.mapping) : member(current, "mapping"),
    };
    const hasCert = member(merged, "cert") !== undefined || idpMetadata.cert !== undefined || Boolean(idpMetadata.metadata);
    if (!hasCert) {
      return invalid(
        "samlConfig requires either a signing certificate (cert or idpMetadata.cert) or an idpMetadata.metadata XML document.",
      );
    }
    if (!idpMetadata.metadata && !idpMetadata.entityID) {
      return invalid(
        "SAML manual IdP configuration requires idpMetadata.entityID; issuer identifies the service provider and cannot identify the IdP",
      );
    }
    // Asked only of an edit that names one of the two ids: a provider registered before #8363 may
    // hold the same value in both, and an edit of its certificate must not be refused for that.
    const entityId = idpMetadata.entityID;
    if ((edit.idpEntityId !== undefined || input.issuer !== undefined) && typeof entityId === "string") {
      const same = samlIdentityRefusal(issuer, entityId);
      if (same) return invalid(same);
    }
    if (edit.cert !== undefined) {
      const badCert = certificateRefusal(edit.cert);
      if (badCert) return invalid(badCert);
    }
    const before = samlIdentity(current);
    const after = samlIdentity(merged);
    if (before === null || after === null || before !== after) identityChanged = true;
    columns.samlConfig = JSON.stringify(merged);
  }

  // An OIDC provider moved to another issuer takes that issuer's endpoints, never keeps the old ones.
  const rediscover = row.oidcConfig !== null && issuer !== row.issuer;
  if (rediscover && discovered?.issuer !== issuer) {
    // The caller discovered for a different issuer than the row now holds: the row moved under it.
    return { reason: "conflict", capability: CAPABILITY, message: SSO_EDITED_CONCURRENTLY_MESSAGE };
  }
  if (rediscover && discovered?.tokenEndpointAuthentication === "private_key_jwt") {
    return invalid(SSO_PRIVATE_KEY_JWT_MESSAGE);
  }

  if (input.oidc || rediscover) {
    const current = parseConfig(row.oidcConfig);
    if (!current) return invalid("Cannot update OIDC config for a provider that doesn't have OIDC configured");
    const edit: NonNullable<SsoUpdateInput["oidc"]> = input.oidc ?? {};
    const endpoints: { [field: string]: unknown } =
      rediscover && discovered
        ? {
            discoveryEndpoint: discovered.discoveryEndpoint,
            authorizationEndpoint: discovered.authorizationEndpoint,
            tokenEndpoint: discovered.tokenEndpoint,
            tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
            jwksEndpoint: discovered.jwksEndpoint,
            userInfoEndpoint: discovered.userInfoEndpoint,
          }
        : {};
    const merged: { [field: string]: unknown } = {
      ...current,
      ...endpoints,
      issuer,
      pkce: member(current, "pkce") ?? true,
      clientId: edit.clientId ?? member(current, "clientId"),
      clientSecret: edit.clientSecret ?? member(current, "clientSecret"),
      mapping: edit.mapping ? cleanMapping(edit.mapping) : member(current, "mapping"),
    };
    if (member(merged, "tokenEndpointAuthentication") !== "private_key_jwt" && !member(merged, "clientSecret")) {
      return invalid("clientSecret is required when using client_secret_basic or client_secret_post authentication");
    }
    if (OIDC_IDENTITY_FIELDS.some((field) => changed(member(current, field), member(merged, field)))) {
      identityChanged = true;
    }
    columns.oidcConfig = JSON.stringify(merged);
  }

  if (Object.keys(columns).length === 0) return invalid(SSO_NO_FIELDS_MESSAGE);
  return { columns, identityChanged };
}

/** Whether a resolved update is a refusal. */
function isRefusal(value: ResolvedUpdate | PortRefusal): value is PortRefusal {
  return "reason" in value;
}

/** What the update transaction answers. */
type UpdateOutcome = { ok: true; row: ProviderRow } | { ok: false; refusal: PortRefusal };

/**
 * The new issuer's discovery when the edit moves an OIDC provider to another issuer, read before the
 * update's transaction so no row lock is held across the network; undefined when none is needed, or
 * the refusal discovery answered.
 */
async function discoveryForEdit(
  db: SsoWriteDb,
  input: SsoUpdateInput,
  ctx: SsoWriteContext,
): Promise<{ ok: true; config?: SsoDiscoveredOidc } | { ok: false; refusal: PortRefusal }> {
  if (input.issuer === undefined) return { ok: true };
  const rows = await db.execute(sql`select ${PROVIDER_COLUMNS} from sso_provider where provider_id = ${input.providerId}`);
  if (rows.length === 0) return { ok: true };
  const row = providerRow(rows[0]);
  if (row.organizationId !== input.organizationId || row.oidcConfig === null || row.issuer === input.issuer) {
    return { ok: true };
  }
  if (!isHttpUrl(input.issuer)) return { ok: true }; // resolveUpdate refuses it with the plugin's sentence
  const discovered = await ctx.discoverOidc(input.issuer);
  if (!discovered.ok) return refuse("invalid", discovered.message);
  return { ok: true, config: discovered.config };
}

/**
 * Merges an edit into a provider of `input.organizationId` (whose entitlement the caller decided for
 * the provider's owner): the row is locked, the edit merged and checked, and written. An edit moving
 * an OIDC provider to another issuer discovers that issuer first, outside the lock.
 *
 * @param db the service connection
 * @param input the provider and the edit
 * @param ctx the authentication server's parts these checks repeat
 */
export async function updateProvider(
  db: SsoWriteDb,
  input: SsoUpdateInput,
  ctx: SsoWriteContext,
): Promise<PortResult<SsoStoredProvider>> {
  const discovery = await discoveryForEdit(db, input, ctx);
  if (!discovery.ok) return discovery;
  const outcome = await db.transaction(async (tx): Promise<UpdateOutcome> => {
    const rows = await tx.execute(
      sql`select ${PROVIDER_COLUMNS} from sso_provider where provider_id = ${input.providerId} for update`,
    );
    if (rows.length === 0) return refuse("not-found", SSO_PROVIDER_NOT_FOUND);
    const row = providerRow(rows[0]);
    if (row.organizationId !== input.organizationId) return refuse("not-found", SSO_PROVIDER_NOT_FOUND);
    const resolved = resolveUpdate(row, input, discovery.config);
    if (isRefusal(resolved)) return { ok: false, refusal: resolved };
    if (resolved.identityChanged) {
      const linked = await tx.execute(sql`select 1 from account where provider_id = ${row.providerId} limit 1`);
      if (linked.length > 0) return refuse("conflict", SSO_IDENTITY_LOCKED_MESSAGE);
    }
    const c = resolved.columns;
    // A domain change un-verifies the provider; not the last verified one while SSO is enforced.
    if (c.domainVerified === false && row.domainVerified && (await takesLastVerifiedProvider(tx, input.organizationId, row.id))) {
      return refuse("conflict", LAST_VERIFIED_PROVIDER_DOMAIN_MESSAGE);
    }
    const sets: SQL[] = [];
    if (c.domain !== undefined) sets.push(sql`domain = ${c.domain}`);
    if (c.issuer !== undefined) sets.push(sql`issuer = ${c.issuer}`);
    if (c.domainVerified === false) sets.push(sql`domain_verified = false`);
    if (c.oidcConfig !== undefined) sets.push(sql`oidc_config = ${c.oidcConfig}`);
    if (c.samlConfig !== undefined) sets.push(sql`saml_config = ${c.samlConfig}`);
    const updated = await tx.execute(
      sql`update sso_provider set ${sql.join(sets, sql`, `)} where id = ${row.id}::uuid returning ${PROVIDER_COLUMNS}`,
    );
    return { ok: true, row: providerRow(updated[0]) };
  });
  if (!outcome.ok) return outcome;
  return ok(stored(outcome.row, input.organizationId));
}

/**
 * Removes a provider of `input.organizationId` and the sign-in accounts linked through it, in one
 * transaction that holds the row. The last verified provider of an organization that enforces single
 * sign-on is refused instead.
 *
 * @param db the service connection
 * @param input the provider
 */
export async function deleteProvider(
  db: SsoWriteDb,
  input: SsoOwnedProviderRef,
): Promise<PortResult<{ deleted: true }>> {
  return db.transaction(async (tx): Promise<PortResult<{ deleted: true }>> => {
    const rows = await tx.execute(
      sql`select ${PROVIDER_COLUMNS} from sso_provider where provider_id = ${input.providerId} for update`,
    );
    if (rows.length === 0) return refuse("not-found", SSO_PROVIDER_NOT_FOUND);
    const row = providerRow(rows[0]);
    if (row.organizationId !== input.organizationId) return refuse("not-found", SSO_PROVIDER_NOT_FOUND);
    if (row.domainVerified && (await takesLastVerifiedProvider(tx, input.organizationId, row.id))) {
      return refuse("conflict", LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE);
    }
    await tx.execute(sql`delete from account where provider_id = ${row.providerId}`);
    await tx.execute(sql`delete from sso_provider where id = ${row.id}::uuid`);
    return ok({ deleted: true as const });
  });
}
