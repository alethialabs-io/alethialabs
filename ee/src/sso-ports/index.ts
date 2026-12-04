// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The single sign-on capability port (`SsoPort` in @alethia/enterprise-api) and the Better Auth
// guard in front of the SSO plugin's administration endpoints.
//
// Both decide the same question the same way: which organization does this request act for, and
// does that organization hold the `sso` entitlement? `register` names its organization in the
// body. Every other operation names a provider, and the organization is the one that owns that
// provider's row. The port answers a refusal as a value; the guard answers it as a 403.
//
// Registering, editing and deleting a provider are performed by the port itself
// (./provider-writes.ts), not through the plugin's endpoints, which sit behind its session
// middleware and so cannot serve a CLI token (#8317). The console's auth route answers those three
// endpoints 410; the guard still covers them, so nothing reaches them ungated either way.
//
// The guard's path list is DERIVED from the plugin as mounted (`ssoAdministrationPaths`): every
// endpoint that does not only read, minus the sign-in and sign-out flows. A new administration
// endpoint in a later plugin version is therefore guarded the day it appears, and one this module
// has no route for is refused until it gets one.

import type {
  PortRefusal,
  PortResult,
  SsoConfigFields,
  SsoPort,
  SsoPortOperation,
} from "@alethia/enterprise-api";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { sql } from "drizzle-orm";
import type { Entitlements } from "@/lib/authz/types";
import type { ScopeQueryRunner } from "../scope";
import type { EnterpriseAuthPlugin } from "../sso-provisioning";
import { runConnectionTest, type StoredSsoProvider } from "./connection-test";
import { deleteProvider, registerProvider, type SsoWriteDb, updateProvider } from "./provider-writes";
import { readIdpMetadata } from "./saml-metadata";

/** The entitlement every operation of the port requires. */
export const SSO_CAPABILITY = "sso";

/** The refusal an organization without the entitlement is given. */
export const SSO_NOT_ENTITLED_MESSAGE = "Single Sign-On requires an Enterprise plan.";

/** The refusal for an operation that names a provider no organization owns. */
export const SSO_PROVIDER_NOT_FOUND_MESSAGE = "Provider not found";

/** The prefix of the DNS TXT record that proves control of a provider's domain. */
export const SSO_DOMAIN_TOKEN_PREFIX = "alethia-sso";

/** The plugin id of the entitlement guard. */
export const SSO_ENTITLEMENT_GUARD_PLUGIN_ID = "alethia-sso-entitlement-guard";

/** What the port and the guard need from the enterprise module. */
export interface SsoPortDeps {
  /** The service connection: tagged SQL, and transactions for the provider writes. */
  db: SsoWriteDb;
  /** The entitlements an organization holds: the instance licence when it grants, else its plan. */
  resolveEntitlements: (orgId: string) => Promise<Entitlements>;
}

/**
 * Where a port operation's organization comes from: the `organizationId` the request names, or
 * the organization that owns the provider the request names by `providerId`.
 */
export type SsoTarget = "organization" | "provider";

/** The Better Auth endpoint a port operation is performed through, and where its target comes from. */
export interface SsoRoute {
  path: string;
  target: SsoTarget;
}

/**
 * The operations the port performs by writing the rows itself (./provider-writes.ts) rather than
 * through the plugin's endpoint. Their endpoints are retired by the console's auth route; the
 * routes below still name them, so the guard in front of the plugin decides them the same way.
 */
export const SSO_WRITE_OPERATIONS = ["register", "update", "delete"] as const satisfies readonly SsoPortOperation[];

/**
 * The endpoint behind each port operation — for the provider writes, the plugin endpoint they
 * replace. `test` and `readSamlMetadata` reach no endpoint: the port performs them itself. Typed over every operation, so a
 * new operation does not compile until it is given one.
 */
export const SSO_OPERATION_ROUTES: { readonly [K in SsoPortOperation]: SsoRoute | null } = {
  register: { path: "/sso/register", target: "organization" },
  update: { path: "/sso/update-provider", target: "provider" },
  delete: { path: "/sso/delete-provider", target: "provider" },
  requestDomainVerification: { path: "/sso/request-domain-verification", target: "provider" },
  verifyDomain: { path: "/sso/verify-domain", target: "provider" },
  test: null,
  readSamlMetadata: null,
};

/**
 * Where each operation's organization comes from — the same answer as its route's `target` for an
 * operation with an endpoint, and stated here for the two without one: `test` names a stored
 * provider, `readSamlMetadata` names the organization it reads a document for (#8363).
 */
export const SSO_OPERATION_TARGETS: { readonly [K in SsoPortOperation]: SsoTarget } = {
  register: "organization",
  update: "provider",
  delete: "provider",
  requestDomainVerification: "provider",
  verifyDomain: "provider",
  test: "provider",
  readSamlMetadata: "organization",
};

/**
 * The plugin endpoints that write but are part of signing in or out, not of administering a
 * provider. A person signs in through them, so they carry no entitlement gate here.
 */
export const SSO_SIGN_IN_FLOW_PATHS: readonly string[] = [
  "/sign-in/sso",
  "/sso/callback",
  "/sso/callback/:providerId",
  "/sso/saml2/sp/acs/:providerId",
  "/sso/saml2/sp/slo/:providerId",
  "/sso/saml2/logout/:providerId",
];

/** The path and methods of one mounted endpoint, or null for a value that is not an endpoint. */
function endpointShape(endpoint: unknown): { path: string; methods: string[] } | null {
  if (typeof endpoint !== "function" && (typeof endpoint !== "object" || endpoint === null)) return null;
  const path: unknown = Reflect.get(endpoint, "path");
  if (typeof path !== "string") return null;
  const options: unknown = Reflect.get(endpoint, "options");
  const method: unknown = typeof options === "object" && options !== null ? Reflect.get(options, "method") : undefined;
  const listed: unknown[] = Array.isArray(method) ? method : [method];
  const methods = listed.filter((m): m is string => typeof m === "string");
  return { path, methods };
}

/**
 * The administration paths of the SSO plugin as mounted: every endpoint with a method other than
 * GET (an endpoint whose method cannot be read counts as one), minus {@link SSO_SIGN_IN_FLOW_PATHS}.
 *
 * @param endpoints the `endpoints` member of the mounted `sso()` plugin
 */
export function ssoAdministrationPaths(endpoints: object): string[] {
  const mounted: unknown[] = Object.values(endpoints);
  const paths = new Set<string>();
  for (const endpoint of mounted) {
    const shape = endpointShape(endpoint);
    if (shape === null) continue;
    const readsOnly = shape.methods.length > 0 && shape.methods.every((m) => m === "GET");
    if (readsOnly || SSO_SIGN_IN_FLOW_PATHS.includes(shape.path)) continue;
    paths.add(shape.path);
  }
  return [...paths].sort();
}

/** The route whose endpoint is `path`, or null when no port operation is performed through it. */
export function routeForPath(path: string): SsoRoute | null {
  for (const route of Object.values(SSO_OPERATION_ROUTES)) {
    if (route !== null && route.path === path) return route;
  }
  return null;
}

/** A string field of an unknown value, or null. */
function stringField(value: unknown, field: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const member: unknown = Reflect.get(value, field);
  return typeof member === "string" ? member : null;
}

/** A provider's owner and the columns the connection test reads, or null when no row has the id. */
export async function storedProvider(
  db: ScopeQueryRunner,
  providerId: string,
): Promise<(StoredSsoProvider & { organizationId: string | null }) | null> {
  const rows = await db.execute(
    sql`select organization_id, issuer, oidc_config, saml_config from sso_provider where provider_id = ${providerId} limit 1`,
  );
  const row: unknown = rows[0];
  if (row === undefined) return null;
  return {
    organizationId: stringField(row, "organization_id"),
    issuer: stringField(row, "issuer") ?? "",
    oidcConfig: stringField(row, "oidc_config"),
    samlConfig: stringField(row, "saml_config"),
  };
}

/** The refusal of `reason`. */
function refusal(reason: PortRefusal["reason"]): PortRefusal {
  return {
    reason,
    capability: SSO_CAPABILITY,
    message: reason === "not-found" ? SSO_PROVIDER_NOT_FOUND_MESSAGE : SSO_NOT_ENTITLED_MESSAGE,
  };
}

/**
 * The refusal for a request that acts for organization `orgId`, or null when that organization
 * holds the entitlement. No organization at all is refused.
 */
export async function entitlementRefusal(deps: SsoPortDeps, orgId: string | null): Promise<PortRefusal | null> {
  if (!orgId) return refusal("not-entitled");
  return (await deps.resolveEntitlements(orgId)).sso === true ? null : refusal("not-entitled");
}

/**
 * The refusal for a request with `body` sent to the endpoint of `route`, or null when it may run.
 * The organization comes from where the route says; a provider no row has is `not-found`.
 */
export async function routeRefusal(deps: SsoPortDeps, route: SsoRoute, body: unknown): Promise<PortRefusal | null> {
  if (route.target === "organization") return entitlementRefusal(deps, stringField(body, "organizationId"));
  const providerId = stringField(body, "providerId");
  if (!providerId) return refusal("not-entitled");
  const provider = await storedProvider(deps.db, providerId);
  if (provider === null) return refusal("not-found");
  return entitlementRefusal(deps, provider.organizationId);
}

/** A success. */
function ok<T>(value: T): PortResult<T> {
  return { ok: true, value };
}

/** The operations the port performs itself, with no endpoint behind them. */
type LocalOperation = "test" | "readSamlMetadata";

/** The route of an operation that is performed through an endpoint. */
function routeOf(operation: Exclude<SsoPortOperation, LocalOperation>): SsoRoute {
  const route = SSO_OPERATION_ROUTES[operation];
  if (route === null) throw new Error(`sso port: ${operation} has no endpoint`);
  return route;
}

/**
 * Performs one endpoint-backed operation: decides the refusal, and only when there is none sends
 * the request through the caller's transport. A refusal or failure the transport raises propagates.
 */
async function performed<T>(
  deps: SsoPortDeps,
  operation: Exclude<SsoPortOperation, LocalOperation>,
  request: SsoConfigFields,
  send: (path: string, request: SsoConfigFields) => Promise<unknown>,
  value: (answer: unknown) => T,
): Promise<PortResult<T>> {
  const route = routeOf(operation);
  const refused = await routeRefusal(deps, route, request);
  if (refused) return { ok: false, refusal: refused };
  return ok(value(await send(route.path, request)));
}

/**
 * The single sign-on port. Every operation decides its own entitlement before it does anything.
 *
 * @param deps the database and the entitlement resolver of the enterprise module
 */
export function ssoPort(deps: SsoPortDeps): SsoPort {
  /**
   * The refusal for a write to the provider `providerId` that `organizationId` believes it owns:
   * not-found for a provider no row has, the entitlement of the provider's ACTUAL owner, and
   * not-found again for a provider another organization owns.
   */
  const ownedRefusal = async (providerId: string, organizationId: string): Promise<PortRefusal | null> => {
    const provider = await storedProvider(deps.db, providerId);
    if (provider === null) return refusal("not-found");
    const refused = await entitlementRefusal(deps, provider.organizationId);
    if (refused) return refused;
    return provider.organizationId === organizationId ? null : refusal("not-found");
  };
  return {
    register: async (input, ctx) => {
      const refused = await entitlementRefusal(deps, input.organizationId);
      if (refused) return { ok: false, refusal: refused };
      return registerProvider(deps.db, input, ctx, SSO_DOMAIN_TOKEN_PREFIX);
    },
    update: async (input, ctx) => {
      const refused = await ownedRefusal(input.providerId, input.organizationId);
      if (refused) return { ok: false, refusal: refused };
      return updateProvider(deps.db, input, ctx);
    },
    delete: async (input) => {
      const refused = await ownedRefusal(input.providerId, input.organizationId);
      if (refused) return { ok: false, refusal: refused };
      return deleteProvider(deps.db, input);
    },
    requestDomainVerification: (input, ctx) =>
      performed(deps, "requestDomainVerification", { providerId: input.providerId }, ctx.transport, (answer) => {
        const token = stringField(answer, "domainVerificationToken");
        if (!token) throw new Error("Could not mint a verification token.");
        // The plugin names the record `_<tokenPrefix>-<providerId>` (RFC 8552 underscore prefix).
        return { record: `_${SSO_DOMAIN_TOKEN_PREFIX}-${input.providerId}`, token };
      }),
    verifyDomain: (input, ctx) =>
      performed(deps, "verifyDomain", { providerId: input.providerId }, ctx.transport, () => ({
        verified: true as const,
      })),
    test: async (input, ctx) => {
      const provider = await storedProvider(deps.db, input.providerId);
      if (provider === null) return { ok: false, refusal: refusal("not-found") };
      const refused = await entitlementRefusal(deps, provider.organizationId);
      if (refused) return { ok: false, refusal: refused };
      return ok(await runConnectionTest(provider, ctx.fetch));
    },
    readSamlMetadata: async (input) => {
      const refused = await entitlementRefusal(deps, input.organizationId);
      if (refused) return { ok: false, refusal: refused };
      const read = readIdpMetadata(input.xml);
      if (!read.ok) return { ok: false, refusal: { reason: "invalid", capability: SSO_CAPABILITY, message: read.message } };
      return ok(read.value);
    },
  };
}

/**
 * The Better Auth plugin that refuses every SSO administration request whose organization does not
 * hold the entitlement. It guards {@link ssoAdministrationPaths} of the plugin it is given; a path
 * there with no {@link SSO_OPERATION_ROUTES} entry is refused outright. It must be listed after
 * `sso()`.
 *
 * @param endpoints the `endpoints` member of the mounted `sso()` plugin
 * @param deps the database and the entitlement resolver of the enterprise module
 */
export function ssoEntitlementGuardPlugin(endpoints: object, deps: SsoPortDeps): EnterpriseAuthPlugin {
  const guarded = new Set(ssoAdministrationPaths(endpoints));
  return {
    id: SSO_ENTITLEMENT_GUARD_PLUGIN_ID,
    hooks: {
      before: [
        {
          matcher: (context: { path?: string }) => context.path !== undefined && guarded.has(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            const path: unknown = ctx.path;
            const route = typeof path === "string" ? routeForPath(path) : null;
            const refused = route ? await routeRefusal(deps, route, ctx.body) : refusal("not-entitled");
            if (refused === null) return;
            throw new APIError(refused.reason === "not-found" ? "NOT_FOUND" : "FORBIDDEN", {
              message: refused.message,
            });
          }),
        },
      ],
    },
  };
}
