// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// G7 (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md): every operation of a capability port refuses
// when its organization lacks the entitlement and proceeds when it holds it. This file holds the
// single sign-on port (./sso-ports), the Better Auth guard in front of the SSO plugin's
// administration endpoints, and the activity export port (./activity-export). The custom roles and
// advanced alerting ports keep their tables beside their modules
// (./custom-roles/custom-roles.test.ts, ./advanced-alerting/advanced-alerting.test.ts).
//
// Each port's table is typed over its operation names (`SsoPortOperation`,
// `ActivityExportPortOperation`), so an operation added to a port does not compile until it has a
// case here. The cases are also checked against the port the module BUILDS, so an
// operation the implementation grows without the interface is caught at run time. The guard's
// paths are taken from the `sso()` plugin as mounted, not from a list in this file.

import {
  ACTIVITY_EXPORT_PORT_OPERATIONS,
  GROUP_RECONCILE_UNCHANGED,
  type GroupReconcileResult,
  IDENTITY_GROUPS_PORT_OPERATIONS,
  type IdentityGroupsPort,
  type IdentityGroupsPortOperation,
  type ActivityExportEntry,
  type ActivityExportPortContext,
  type ActivityExportPortOperation,
  type PortResult,
  SSO_PORT_OPERATIONS,
  type SsoPortContext,
  type SsoPortOperation,
  type SsoWriteContext,
} from "@alethia/enterprise-api";
import { sso } from "@better-auth/sso";
import { APIError } from "better-auth/api";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";
import {
  ACTIVITY_EXPORT_CAPABILITY,
  ACTIVITY_EXPORT_COLUMNS,
  ACTIVITY_EXPORT_LIMIT,
  ACTIVITY_EXPORT_NOT_ENTITLED_MESSAGE,
  type ActivityExportPortDeps,
  activityCsv,
  activityExportPort,
  csvCell,
} from "./activity-export";
import {
  SSO_DOMAIN_TOKEN_PREFIX,
  SSO_ENTITLEMENT_GUARD_PLUGIN_ID,
  SSO_NOT_ENTITLED_MESSAGE,
  SSO_OPERATION_ROUTES,
  SSO_OPERATION_TARGETS,
  SSO_SIGN_IN_FLOW_PATHS,
  SSO_WRITE_OPERATIONS,
  type SsoPortDeps,
  ssoAdministrationPaths,
  ssoEntitlementGuardPlugin,
  ssoPort,
} from "./sso-ports";
import { certificatePem, runConnectionTest } from "./sso-ports/connection-test";
import { forwardingIdentityGroups } from "./index";

const ORG = "22222222-2222-4222-8222-222222222222";
const OTHER_ORG = "33333333-3333-4333-8333-333333333333";
const PROVIDER = "okta";

/** Every string inside a built `SQL`, joined, so a fake runner can tell queries apart. */
function queryText(query: SQL): string {
  const seen = new Set<object>();
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object" && node !== null && !seen.has(node)) {
      seen.add(node);
      const values: unknown[] = Object.values(node);
      for (const value of values) walk(value);
    }
  };
  walk(query);
  return parts.join(" ").replace(/\s+/g, " ");
}

/** Every switch off; the cases turn `sso` on for the organizations they name. */
const NO_PLAN: Entitlements = {
  organizations: false,
  teams: false,
  sso: false,
  customRoles: false,
  activityExport: false,
  alerting: false,
  advancedAlerting: false,
  byoRunners: false,
  managedPools: false,
  agentPolicy: false,
  enforcedSso: false,
  scim: false,
  groupMapping: false,
  auditStream: false,
  sessionPolicy: false,
  requireSecondFactor: false,
  quotas: {
    maxConcurrentJobs: 2,
    priorityLevel: 0,
    includedRunnerMinutes: 200,
    activityRetentionDays: 7,
  },
};

/**
 * The port's dependencies over one stored provider, {@link PROVIDER}, owned by `owner`. `entitled`
 * lists the organizations that hold `sso`.
 */
function deps(opts: { entitled: string[]; owner?: string | null }): SsoPortDeps {
  const owner = opts.owner === undefined ? ORG : opts.owner;
  const db = {
    execute: async (query: SQL): Promise<unknown[]> => {
      const text = queryText(query);
      if (!text.includes("from sso_provider where provider_id")) throw new Error(`unexpected query: ${text}`);
      if (!text.includes(PROVIDER)) return [];
      return [{ organization_id: owner, issuer: "https://idp.example.test", oidc_config: null, saml_config: null }];
    },
  };
  return {
    // The provider writes' own transactions are exercised in ./sso-ports/provider-writes.test.ts;
    // here a write that got past its refusal would hit `execute` and fail on the unexpected query.
    db: { ...db, transaction: async <T>(run: (tx: typeof db) => Promise<T>): Promise<T> => run(db) },
    resolveEntitlements: async (orgId: string): Promise<Entitlements> => ({
      ...NO_PLAN,
      sso: opts.entitled.includes(orgId),
    }),
  };
}

/** A context whose transport answers a minted token and whose fetch must not be reached. */
function context() {
  const transport = vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({
    domainVerificationToken: "tok-1",
  }));
  const fetch = vi.fn(async () => ({ ok: false, status: 599, json: async () => null }));
  const storeVerificationValue = vi.fn(async () => undefined);
  const ctx: SsoPortContext & SsoWriteContext = {
    transport,
    fetch,
    actorUserId: "11111111-1111-4111-8111-111111111111",
    discoverOidc: async () => ({ ok: false, message: "not under test" }),
    reservedProviderIds: [],
    storeVerificationValue,
  };
  return { ctx, transport, fetch, storeVerificationValue };
}

/**
 * How one operation is called. `providerId` is the stored provider an operation that targets one
 * names; `register` names a new provider and its organization instead.
 */
type Call = (
  port: ReturnType<typeof ssoPort>,
  ctx: SsoPortContext & SsoWriteContext,
  providerId: string,
) => Promise<PortResult<unknown>>;

/** An identity provider's metadata document, as `readSamlMetadata` is given one. */
const IDP_METADATA = `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="urn:idp">
  <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>MIIBmDCCAT6gAwIBAgIUUrbQyYYvab1rshmkYYaouhA/YhUwCgYIKoZIzj0EAwIwMTEZMBcGA1UEAwwQaWRwLmV4YW1wbGUudGVzdDEUMBIGA1UECgwLRXhhbXBsZSBJZFAwIBcNMjYxMjA0MTA0MzM0WhgPMjEyNjExMTAxMDQzMzRaMDExGTAXBgNVBAMMEGlkcC5leGFtcGxlLnRlc3QxFDASBgNVBAoMC0V4YW1wbGUgSWRQMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEeQ/XY1j7Aucuw/lfaYtw+mTyQObYZGSnht6zPTNRyxH/Q+D4ohEsPirk+PbkOwOr16p868oTE8joyyADwGuQC6MyMDAwHQYDVR0OBBYEFOUHVKu91HSJ2lrvt1QYjosHLu/wMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgNfDDgm99p/lJSVejXUUY8Jq+L64Ol30Kgs2WVmCxDwECIQDs4VAcvBdv5Rtj6uXLGuqRp9WRvQAP2Vk6JL5n4O1wWA==</X509Certificate></X509Data></KeyInfo></KeyDescriptor>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.test/sso"/>
  </IDPSSODescriptor>
</EntityDescriptor>`;

/** One case per port operation. Typed over every operation: a missing one does not compile. */
const CASES: { readonly [K in SsoPortOperation]: Call } = {
  register: (port, ctx) =>
    port.register(
      {
        organizationId: ORG,
        providerId: "new-idp",
        issuer: "https://idp.example.test",
        domain: "example.test",
        settings: { type: "saml", entryPoint: "https://idp.example.test/sso", cert: "PEM", idpEntityId: "urn:idp" },
      },
      ctx,
    ),
  update: (port, ctx, providerId) =>
    port.update({ providerId, organizationId: ORG, issuer: "https://idp2.example.test" }, ctx),
  delete: (port, _ctx, providerId) => port.delete({ providerId, organizationId: ORG }),
  requestDomainVerification: (port, ctx, providerId) => port.requestDomainVerification({ providerId }, ctx),
  verifyDomain: (port, ctx, providerId) => port.verifyDomain({ providerId }, ctx),
  test: (port, ctx, providerId) => port.test({ providerId }, ctx),
  readSamlMetadata: (port) => port.readSamlMetadata({ organizationId: ORG, xml: IDP_METADATA }),
};

/** The operations whose organization is the owner of the provider they name. */
const PROVIDER_OPERATIONS = SSO_PORT_OPERATIONS.filter((operation) => SSO_OPERATION_TARGETS[operation] === "provider");

describe("the single sign-on port's operations", () => {
  it("are exactly the operations the protocol lists, and the table covers each", () => {
    const built = Object.keys(ssoPort(deps({ entitled: [] }))).sort();
    expect(built).toEqual([...SSO_PORT_OPERATIONS].sort());
    expect(Object.keys(CASES).sort()).toEqual(built);
    expect(Object.keys(SSO_OPERATION_ROUTES).sort()).toEqual(built);
    expect(Object.keys(SSO_OPERATION_TARGETS).sort()).toEqual(built);
  });

  it("states each endpoint-backed operation's target exactly as its route does", () => {
    for (const operation of SSO_PORT_OPERATIONS) {
      const route = SSO_OPERATION_ROUTES[operation];
      if (route !== null) expect(SSO_OPERATION_TARGETS[operation]).toBe(route.target);
    }
  });

  it.each([...SSO_PORT_OPERATIONS])("%s refuses when the organization lacks `sso`, and does nothing", async (operation) => {
    const { ctx, transport, fetch } = context();
    const result = await CASES[operation](ssoPort(deps({ entitled: [OTHER_ORG] })), ctx, PROVIDER);
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "not-entitled", capability: "sso", message: SSO_NOT_ENTITLED_MESSAGE },
    });
    expect(transport).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  /** The operations performed through the plugin's endpoint or the port's own fetch, not a write. */
  const TRANSPORTED = SSO_PORT_OPERATIONS.filter(
    (operation) => !SSO_WRITE_OPERATIONS.some((write) => write === operation),
  );

  it("splits the operations into writes and transported ones, both non-empty", () => {
    expect(TRANSPORTED.length).toBeGreaterThan(0);
    expect(TRANSPORTED.length + SSO_WRITE_OPERATIONS.length).toBe(SSO_PORT_OPERATIONS.length);
  });

  it.each(TRANSPORTED)("%s proceeds when the organization holds `sso`", async (operation) => {
    const { ctx, transport } = context();
    const result = await CASES[operation](ssoPort(deps({ entitled: [ORG] })), ctx, PROVIDER);
    expect(result.ok).toBe(true);
    const route = SSO_OPERATION_ROUTES[operation];
    if (route === null) {
      expect(transport).not.toHaveBeenCalled();
    } else {
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0]?.[0]).toBe(route.path);
    }
  });

  it("has operations that name a provider, so the next case is not vacuous", () => {
    expect(PROVIDER_OPERATIONS.length).toBeGreaterThan(0);
  });

  it.each(PROVIDER_OPERATIONS)(
    "%s decides for the provider's owner, and refuses a provider no row has",
    async (operation) => {
      const unowned = context();
      const noOwner = await CASES[operation](ssoPort(deps({ entitled: [ORG], owner: null })), unowned.ctx, PROVIDER);
      expect(noOwner).toMatchObject({ ok: false, refusal: { reason: "not-entitled" } });
      expect(unowned.transport).not.toHaveBeenCalled();

      const absent = context();
      const missing = await CASES[operation](ssoPort(deps({ entitled: [ORG] })), absent.ctx, "absent");
      expect(missing).toMatchObject({ ok: false, refusal: { reason: "not-found" } });
      expect(absent.transport).not.toHaveBeenCalled();
    },
  );

  it("names the domain-verification record with the plugin's token prefix", async () => {
    const { ctx } = context();
    const result = await ssoPort(deps({ entitled: [ORG] })).requestDomainVerification({ providerId: PROVIDER }, ctx);
    expect(result).toEqual({ ok: true, value: { record: `_${SSO_DOMAIN_TOKEN_PREFIX}-${PROVIDER}`, token: "tok-1" } });
  });

  it("lets a refusal the endpoint raised propagate unchanged", async () => {
    const { ctx, transport } = context();
    const raised = new Error("the TXT record is not visible yet");
    transport.mockRejectedValueOnce(raised);
    await expect(ssoPort(deps({ entitled: [ORG] })).verifyDomain({ providerId: PROVIDER }, ctx)).rejects.toBe(raised);
  });

  it.each(["update", "delete"] as const)(
    "%s answers not-found for a provider another organization owns, though that one is entitled",
    async (operation) => {
      const { ctx, transport } = context();
      const result = await CASES[operation](ssoPort(deps({ entitled: [ORG, OTHER_ORG], owner: OTHER_ORG })), ctx, PROVIDER);
      expect(result).toMatchObject({ ok: false, refusal: { reason: "not-found" } });
      expect(transport).not.toHaveBeenCalled();
    },
  );
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The guard in front of the plugin's own endpoints.

/** The SSO plugin with the options production mounts that change which endpoints exist. */
const mounted = sso({ domainVerification: { enabled: true, tokenPrefix: SSO_DOMAIN_TOKEN_PREFIX } });

/** The guard's one before-hook. */
function guardHook(d: SsoPortDeps) {
  const plugin = ssoEntitlementGuardPlugin(mounted.endpoints, d);
  expect(plugin.id).toBe(SSO_ENTITLEMENT_GUARD_PLUGIN_ID);
  const hook = plugin.hooks?.before?.[0];
  if (!hook) throw new Error("the guard registers no before-hook");
  return hook;
}

/** Runs the hook's handler as better-auth's dispatcher does: the request's path and body. */
async function runGuard(d: SsoPortDeps, path: string, body: unknown): Promise<void> {
  const { handler } = guardHook(d);
  if (typeof handler !== "function") throw new Error("the hook handler is not callable");
  await Reflect.apply(handler, undefined, [{ path, body, context: {} }]);
}

/** The APIError `promise` rejected with. */
async function refusal(promise: Promise<unknown>): Promise<APIError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof APIError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

/** The body a request to `path` carries: its organization for register, else the provider. */
function bodyFor(path: string): { [field: string]: string } {
  const route = Object.values(SSO_OPERATION_ROUTES).find((r) => r?.path === path);
  return route?.target === "organization" ? { organizationId: ORG, providerId: "new-idp" } : { providerId: PROVIDER };
}

const GUARDED = ssoAdministrationPaths(mounted.endpoints);

describe("the single sign-on entitlement guard", () => {
  it("covers every administration endpoint the plugin mounts, each of them a port operation's", () => {
    const routed = Object.values(SSO_OPERATION_ROUTES)
      .flatMap((route) => (route === null ? [] : [route.path]))
      .sort();
    expect(GUARDED.length).toBeGreaterThan(0);
    expect(GUARDED).toEqual(routed);
  });

  it("matches those paths and none of the sign-in flows", () => {
    const { matcher } = guardHook(deps({ entitled: [] }));
    for (const path of GUARDED) expect(Reflect.apply(matcher, undefined, [{ path }])).toBe(true);
    for (const path of [...SSO_SIGN_IN_FLOW_PATHS, "/sso/providers", "/sso/get-provider", "/sso/saml2/sp/metadata"]) {
      expect(Reflect.apply(matcher, undefined, [{ path }])).toBe(false);
    }
  });

  it.each(GUARDED)("refuses %s when the organization lacks `sso`", async (path) => {
    const err = await refusal(runGuard(deps({ entitled: [OTHER_ORG] }), path, bodyFor(path)));
    expect(err.statusCode).toBe(403);
    expect(err.message).toBe(SSO_NOT_ENTITLED_MESSAGE);
  });

  it.each(GUARDED)("lets %s through when the organization holds `sso`", async (path) => {
    await expect(runGuard(deps({ entitled: [ORG] }), path, bodyFor(path))).resolves.toBeUndefined();
  });

  it("decides a provider's request for the provider's owner, whatever organization the body names", async () => {
    const err = await refusal(
      runGuard(deps({ entitled: [OTHER_ORG] }), "/sso/update-provider", { providerId: PROVIDER, organizationId: OTHER_ORG }),
    );
    expect(err.statusCode).toBe(403);
  });

  it("refuses a request that names no organization or no provider, and a provider no row has", async () => {
    const d = deps({ entitled: [ORG] });
    expect((await refusal(runGuard(d, "/sso/register", { providerId: "new-idp" }))).statusCode).toBe(403);
    expect((await refusal(runGuard(d, "/sso/delete-provider", {}))).statusCode).toBe(403);
    expect((await refusal(runGuard(d, "/sso/verify-domain", { providerId: "absent" }))).statusCode).toBe(404);
  });

  it("refuses a path it guards but has no port operation for", async () => {
    expect((await refusal(runGuard(deps({ entitled: [ORG] }), "/sso/new-admin-endpoint", {}))).statusCode).toBe(403);
  });

  it("derives a new writing endpoint as guarded, and leaves reads and sign-in flows out", () => {
    const endpoints = {
      read: Object.assign(() => undefined, { path: "/sso/read", options: { method: "GET" } }),
      write: Object.assign(() => undefined, { path: "/sso/write", options: { method: "POST" } }),
      both: Object.assign(() => undefined, { path: "/sso/both", options: { method: ["GET", "POST"] } }),
      unknown: Object.assign(() => undefined, { path: "/sso/unknown", options: {} }),
      signIn: Object.assign(() => undefined, { path: "/sign-in/sso", options: { method: "POST" } }),
      notAnEndpoint: 42,
    };
    expect(ssoAdministrationPaths(endpoints)).toEqual(["/sso/both", "/sso/unknown", "/sso/write"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The connection test the port performs.

describe("the connection test", () => {
  const discovery = (doc: unknown, status = 200) =>
    vi.fn(async () => ({ ok: status < 400, status, json: async () => doc }));

  it("checks an OIDC provider's discovery document and issuer", async () => {
    const fetch = discovery({
      issuer: "https://idp.example.test/",
      authorization_endpoint: "https://idp.example.test/authorize",
      token_endpoint: "https://idp.example.test/token",
      jwks_uri: "https://idp.example.test/jwks",
    });
    const result = await runConnectionTest(
      { issuer: "https://idp.example.test", oidcConfig: "{}", samlConfig: null },
      fetch,
    );
    expect(fetch).toHaveBeenCalledWith("https://idp.example.test/.well-known/openid-configuration", {
      headers: { accept: "application/json" },
    });
    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.id)).toEqual([
      "discovery",
      "authorization_endpoint",
      "token_endpoint",
      "jwks_uri",
      "issuer",
    ]);
  });

  it("reports a missing endpoint, a mismatched issuer, a failed fetch and an error status", async () => {
    const partial = await runConnectionTest(
      { issuer: "https://idp.example.test", oidcConfig: "{}", samlConfig: null },
      discovery({ issuer: "https://other.example.test", authorization_endpoint: "https://a" }),
    );
    expect(partial.ok).toBe(false);
    expect(partial.checks.filter((check) => !check.ok).map((check) => check.id)).toEqual([
      "token_endpoint",
      "jwks_uri",
      "issuer",
    ]);

    const down = await runConnectionTest(
      { issuer: "https://idp.example.test", oidcConfig: "{}", samlConfig: null },
      discovery(null, 503),
    );
    expect(down.checks).toEqual([
      expect.objectContaining({ id: "discovery", ok: false, detail: expect.stringContaining("HTTP 503") }),
    ]);

    const refused = await runConnectionTest(
      { issuer: "https://10.0.0.1", oidcConfig: "{}", samlConfig: null },
      vi.fn(async () => {
        throw new Error("blocked address");
      }),
    );
    expect(refused.checks).toEqual([expect.objectContaining({ id: "discovery", ok: false, detail: "blocked address" })]);
  });

  it("checks a SAML provider's certificate and sign-on URL", async () => {
    const fetch = discovery(null);
    const result = await runConnectionTest(
      { issuer: "x", oidcConfig: null, samlConfig: JSON.stringify({ cert: "not-a-cert", entryPoint: "http://idp" }) },
      fetch,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.checks).toEqual([
      expect.objectContaining({ id: "cert", ok: false, detail: "could not be parsed" }),
      expect.objectContaining({ id: "entrypoint", ok: false }),
    ]);
    const https = await runConnectionTest(
      { issuer: "x", oidcConfig: null, samlConfig: JSON.stringify({ entryPoint: "https://idp/sso" }) },
      fetch,
    );
    expect(https.checks[1]).toMatchObject({ id: "entrypoint", ok: true, detail: "https://idp/sso" });
  });

  it("reports a provider with neither configuration", async () => {
    const result = await runConnectionTest({ issuer: "x", oidcConfig: null, samlConfig: null }, discovery(null));
    expect(result).toEqual({ ok: false, checks: [expect.objectContaining({ id: "config", ok: false })] });
  });

  it("wraps a bare base64 certificate as PEM and leaves a PEM one alone", () => {
    expect(certificatePem("AB CD\nEF")).toBe("-----BEGIN CERTIFICATE-----\nABCDEF\n-----END CERTIFICATE-----");
    const pem = "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----";
    expect(certificatePem(pem)).toBe(pem);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The activity export port.

/** One activity log entry, with `over` applied. */
function entry(over: Partial<ActivityExportEntry> = {}): ActivityExportEntry {
  return {
    ts: new Date("2026-06-20T10:00:00.000Z"),
    actorId: "u-1",
    actorEmail: "boris@example.test",
    action: "deploy",
    resourceType: "project",
    resourceId: "p-1",
    decision: true,
    reason: null,
    resourceName: "web",
    ...over,
  };
}

/** The port's dependencies. `entitled` lists the organizations that hold `activityExport`. */
function exportDeps(entitled: string[]): ActivityExportPortDeps {
  return {
    resolveEntitlements: async (orgId: string): Promise<Entitlements> => ({
      ...NO_PLAN,
      activityExport: entitled.includes(orgId),
    }),
  };
}

/** A context whose reader answers `entries`. */
function exportContext(entries: ActivityExportEntry[] = [entry()]) {
  const readEntries = vi.fn(async (_query: { organizationId: string; limit: number }) => entries);
  const ctx: ActivityExportPortContext = { readEntries };
  return { ctx, readEntries };
}

/** How one operation is called, for the organization `orgId`. */
type ExportCall = (
  port: ReturnType<typeof activityExportPort>,
  ctx: ActivityExportPortContext,
  orgId: string,
) => Promise<PortResult<unknown>>;

/** One case per port operation. Typed over every operation: a missing one does not compile. */
const EXPORT_CASES: { readonly [K in ActivityExportPortOperation]: ExportCall } = {
  exportCsv: (port, ctx, orgId) => port.exportCsv({ organizationId: orgId }, ctx),
};

describe("the activity export port's operations", () => {
  it("are exactly the operations the protocol lists, and the table covers each", () => {
    const built = Object.keys(activityExportPort(exportDeps([]))).sort();
    expect(built).toEqual([...ACTIVITY_EXPORT_PORT_OPERATIONS].sort());
    expect(Object.keys(EXPORT_CASES).sort()).toEqual(built);
  });

  it.each([...ACTIVITY_EXPORT_PORT_OPERATIONS])(
    "%s refuses when the organization lacks `activityExport`, and reads nothing",
    async (operation) => {
      const { ctx, readEntries } = exportContext();
      const result = await EXPORT_CASES[operation](activityExportPort(exportDeps([OTHER_ORG])), ctx, ORG);
      expect(result).toEqual({
        ok: false,
        refusal: {
          reason: "not-entitled",
          capability: ACTIVITY_EXPORT_CAPABILITY,
          message: ACTIVITY_EXPORT_NOT_ENTITLED_MESSAGE,
        },
      });
      expect(readEntries).not.toHaveBeenCalled();
    },
  );

  it.each([...ACTIVITY_EXPORT_PORT_OPERATIONS])(
    "%s proceeds when the organization holds `activityExport`, reading that organization's log",
    async (operation) => {
      const { ctx, readEntries } = exportContext();
      const result = await EXPORT_CASES[operation](activityExportPort(exportDeps([ORG])), ctx, ORG);
      expect(result.ok).toBe(true);
      expect(readEntries).toHaveBeenCalledTimes(1);
      expect(readEntries).toHaveBeenCalledWith({ organizationId: ORG, limit: ACTIVITY_EXPORT_LIMIT });
    },
  );

  it.each([...ACTIVITY_EXPORT_PORT_OPERATIONS])("%s refuses a request that names no organization", async (operation) => {
    const { ctx, readEntries } = exportContext();
    const result = await EXPORT_CASES[operation](activityExportPort(exportDeps([""])), ctx, "");
    expect(result).toMatchObject({ ok: false, refusal: { reason: "not-entitled" } });
    expect(readEntries).not.toHaveBeenCalled();
  });

  it("answers the CSV document of the entries the reader returned", async () => {
    const { ctx } = exportContext([entry({ action: "deploy", decision: false, reason: "nope" })]);
    const result = await activityExportPort(exportDeps([ORG])).exportCsv({ organizationId: ORG }, ctx);
    if (!result.ok) throw new Error("the export was refused");
    const lines = result.value.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("time,actor,action,resource_type,resource_id,decision,reason,resource_name");
    expect(lines[1]).toBe(
      '"2026-06-20T10:00:00.000Z","boris@example.test","deploy","project","p-1","deny","nope","web"',
    );
  });
});

describe("the activity export CSV", () => {
  it("is the header alone for an empty log", () => {
    expect(activityCsv([])).toBe(ACTIVITY_EXPORT_COLUMNS.join(","));
  });

  it("names a deleted user by id, writes an allow, and leaves absent fields empty", () => {
    const [, line] = activityCsv([
      entry({ actorEmail: null, decision: true, resourceId: null, resourceName: null }),
    ]).split("\n");
    expect(line).toBe('"2026-06-20T10:00:00.000Z","u-1","deploy","project","","allow","",""');
  });

  it("doubles inner quotes and defuses a value a spreadsheet would read as a formula", () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    for (const lead of ["=", "+", "-", "@", "\t", "\r"]) {
      expect(csvCell(`${lead}SUM(A1)`)).toBe(`"'${lead}SUM(A1)"`);
    }
    expect(csvCell(null)).toBe('""');
    expect(csvCell(true)).toBe('"true"');
  });
});

// ── EDN-S4: the identity group port, as the registry hands it to the modules ─────────────────
//
// Every module is built from one context whose `identityGroups` forwards to the module that
// provides the port. Until one does, it answers "nothing changed" and "not managed" — the answer
// core's team roster relies on to keep every team editable by hand.

describe("the identity group port in the registry's feature context", () => {
  /** What each operation asks, typed over the protocol's operation names. */
  const CASES: { [K in IdentityGroupsPortOperation]: (port: IdentityGroupsPort) => Promise<unknown> } = {
    reconcileGroups: (port) => port.reconcileGroups({ organizationId: ORG, userId: "u-1" }),
    isTeamManaged: (port) => port.isTeamManaged({ organizationId: ORG, teamId: "t-1" }),
  };

  it("covers every operation the protocol lists", () => {
    expect(Object.keys(CASES).sort()).toEqual([...IDENTITY_GROUPS_PORT_OPERATIONS].sort());
  });

  it("answers nothing changed and not managed while no module provides the port", async () => {
    const { port } = forwardingIdentityGroups();
    expect(await CASES.reconcileGroups(port)).toEqual({ ok: true, value: GROUP_RECONCILE_UNCHANGED });
    expect(await CASES.isTeamManaged(port)).toBe(false);
  });

  it("forwards every operation to the module that provides the port once bound", async () => {
    const { port, bind } = forwardingIdentityGroups();
    const reconciled: PortResult<GroupReconcileResult> = {
      ok: true,
      value: { teamsAdded: ["t-1"], teamsRemoved: [], roleSet: "admin" },
    };
    const provided: IdentityGroupsPort = {
      reconcileGroups: vi.fn(async () => reconciled),
      isTeamManaged: vi.fn(async () => true),
    };
    bind(provided);
    expect(await CASES.reconcileGroups(port)).toEqual(reconciled);
    expect(await CASES.isTeamManaged(port)).toBe(true);
    expect(provided.reconcileGroups).toHaveBeenCalledWith({ organizationId: ORG, userId: "u-1" });
    expect(provided.isTeamManaged).toHaveBeenCalledWith({ organizationId: ORG, teamId: "t-1" });
  });
});
