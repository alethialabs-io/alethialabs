// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The identity-provider writes the port performs itself (#8317): each check the plugin made, the
// rows written, and the refusal each broken rule answers. The database is an in-memory stand-in
// that answers the statements by their text, so what is asserted is the order of the decisions and
// the values written, not a live Postgres (the console's integration suite covers the SQL itself).

import type { SsoRegisterInput, SsoWriteContext } from "@alethia/enterprise-api";
import { DiscoveryError, discoverOIDCConfig } from "@better-auth/sso";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SSO_PROVIDERS_FULL_MESSAGE, SSO_PROVIDERS_MAX } from "../sso-provider-cap";
import {
  SSO_IDENTITY_LOCKED_MESSAGE,
  SSO_NO_FIELDS_MESSAGE,
  SSO_PRIVATE_KEY_JWT_MESSAGE,
  SSO_PROVIDER_ID_TAKEN_MESSAGE,
  SSO_PROVIDERS_PER_USER,
  SSO_RESERVED_PROVIDER_ID_MESSAGE,
  SSO_USER_LIMIT_MESSAGE,
  type ProviderRow,
  type SsoWriteDb,
  deleteProvider,
  discoveryRefusalMessage,
  registerProvider,
  resolveUpdate,
  settingsRefusal,
  updateProvider,
} from "./provider-writes";

vi.mock("@better-auth/sso", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@better-auth/sso")>();
  return { ...actual, discoverOIDCConfig: vi.fn() };
});

const ORG = "22222222-2222-4222-8222-222222222222";
const OTHER_ORG = "33333333-3333-4333-8333-333333333333";
const USER = "11111111-1111-4111-8111-111111111111";
const ROW_ID = "44444444-4444-4444-8444-444444444444";

/** Every string inside a built `SQL` (its text and its string parameters), joined. */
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
      for (const value of Object.values(node)) walk(value);
    }
  };
  walk(query);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** The state the stand-in database answers from. */
interface FakeState {
  /** The stored provider, when there is one. */
  row: { [column: string]: unknown } | null;
  /** Whether a provider with the registered id already exists. */
  idTaken: boolean;
  byUser: number;
  byOrg: number;
  /** Whether an account signs in through the provider. */
  linked: boolean;
  /** An error the insert raises. */
  insertError?: unknown;
}

/** The stand-in: answers each statement by its text and records every one. */
function fakeDb(state: FakeState): { db: SsoWriteDb; statements: string[]; transactions: () => number } {
  const statements: string[] = [];
  let transactions = 0;
  const runner = {
    execute: async (query: SQL): Promise<unknown[]> => {
      const text = queryText(query);
      statements.push(text);
      if (text.includes("pg_advisory_xact_lock")) return [];
      if (text.startsWith("select 1 from sso_provider")) return state.idTaken ? [{ "?column?": 1 }] : [];
      if (text.includes("where user_id")) return [{ n: state.byUser }];
      if (text.includes("count(*)::int as n from sso_provider where organization_id")) return [{ n: state.byOrg }];
      if (text.startsWith("insert into sso_provider")) {
        if (state.insertError) throw state.insertError;
        return [
          {
            id: ROW_ID,
            provider_id: "acme",
            organization_id: ORG,
            domain: "acme.test",
            issuer: "https://idp.acme.test",
            oidc_config: text.includes("clientId") ? "{}" : null,
            saml_config: text.includes("entryPoint") ? "{}" : null,
            domain_verified: false,
          },
        ];
      }
      if (text.startsWith("select 1 from account")) return state.linked ? [{ "?column?": 1 }] : [];
      if (text.startsWith("select") && text.includes("for update")) return state.row ? [state.row] : [];
      if (text.startsWith("update sso_provider")) return state.row ? [{ ...state.row, domain_verified: false }] : [];
      if (text.startsWith("delete from")) return [];
      throw new Error(`unexpected statement: ${text}`);
    },
  };
  const db: SsoWriteDb = {
    ...runner,
    transaction: async (run) => {
      transactions += 1;
      return run(runner);
    },
  };
  return { db, statements, transactions: () => transactions };
}

/** A write context with a recorded token store. */
function context(overrides: Partial<SsoWriteContext> = {}) {
  const storeVerificationValue = vi.fn(async (_value: { identifier: string; value: string; expiresAt: Date }) => undefined);
  const ctx: SsoWriteContext = {
    actorUserId: USER,
    isTrustedOrigin: () => true,
    reservedProviderIds: ["github"],
    storeVerificationValue,
    ...overrides,
  };
  return { ctx, storeVerificationValue };
}

const SAML: SsoRegisterInput = {
  organizationId: ORG,
  providerId: "acme",
  issuer: "https://idp.acme.test",
  domain: "acme.test",
  settings: {
    type: "saml",
    entryPoint: "https://idp.acme.test/sso",
    cert: "MIIC-PEM",
    idpEntityId: "urn:acme:idp",
    mapping: { email: "mail", name: "" },
  },
};

const OIDC: SsoRegisterInput = {
  organizationId: ORG,
  providerId: "acme",
  issuer: "https://idp.acme.test",
  domain: "acme.test",
  settings: { type: "oidc", clientId: "client-1", clientSecret: "s3cret" },
};

/** An empty database the registration can write into. */
function emptyState(): FakeState {
  return { row: null, idTaken: false, byUser: 0, byOrg: 0, linked: false };
}

beforeEach(() => {
  vi.mocked(discoverOIDCConfig).mockReset();
});

describe("registering a provider", () => {
  it("writes a SAML provider with the IdP entity id, unverified, and stores its verification token", async () => {
    const { db, statements, transactions } = fakeDb(emptyState());
    const { ctx, storeVerificationValue } = context();
    const result = await registerProvider(db, SAML, ctx, "alethia-sso");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.provider).toEqual({
      id: ROW_ID,
      providerId: "acme",
      organizationId: ORG,
      domain: "acme.test",
      issuer: "https://idp.acme.test",
      type: "saml",
      domainVerified: false,
    });
    expect(result.value.domainVerification.record).toBe("_alethia-sso-acme");
    expect(result.value.domainVerification.token).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(transactions()).toBe(1);
    const insert = statements.find((s) => s.startsWith("insert into sso_provider")) ?? "";
    expect(insert).toContain('"idpMetadata":{"entityID":"urn:acme:idp"}');
    // An empty mapping member is dropped, never stored as a blank override.
    expect(insert).toContain('"mapping":{"email":"mail"}');
    expect(insert).toContain(USER);
    expect(storeVerificationValue).toHaveBeenCalledTimes(1);
    const stored = storeVerificationValue.mock.calls[0]?.[0];
    expect(stored?.identifier).toBe("_alethia-sso-acme");
    expect(stored?.value).toBe(result.value.domainVerification.token);
    expect(stored?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });

  it("holds the organization's lock before it reads the caps", async () => {
    const { db, statements } = fakeDb(emptyState());
    await registerProvider(db, SAML, context().ctx, "alethia-sso");
    const lock = statements.findIndex((s) => s.includes("pg_advisory_xact_lock"));
    const firstCount = statements.findIndex((s) => s.includes("count(*)"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(firstCount);
    expect(statements[lock]).toContain(`sso_provider:${ORG}`);
  });

  it("writes an OIDC provider from the discovery document, through the server's trusted-origin check", async () => {
    vi.mocked(discoverOIDCConfig).mockResolvedValue({
      issuer: "https://idp.acme.test",
      discoveryEndpoint: "https://idp.acme.test/.well-known/openid-configuration",
      authorizationEndpoint: "https://idp.acme.test/authorize",
      tokenEndpoint: "https://idp.acme.test/token",
      jwksEndpoint: "https://idp.acme.test/jwks",
      userInfoEndpoint: "https://idp.acme.test/userinfo",
      tokenEndpointAuthentication: "client_secret_basic",
    });
    const isTrustedOrigin = vi.fn(() => true);
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, OIDC, context({ isTrustedOrigin }).ctx, "alethia-sso");
    expect(result.ok).toBe(true);
    const call = vi.mocked(discoverOIDCConfig).mock.calls[0]?.[0];
    expect(call?.issuer).toBe("https://idp.acme.test");
    call?.isTrustedOrigin("https://idp.acme.test/x");
    expect(isTrustedOrigin).toHaveBeenCalledWith("https://idp.acme.test/x");
    const insert = statements.find((s) => s.startsWith("insert into sso_provider")) ?? "";
    expect(insert).toContain('"tokenEndpoint":"https://idp.acme.test/token"');
    expect(insert).toContain('"pkce":true');
    expect(insert).toContain('"clientSecret":"s3cret"');
  });

  it("refuses an IdP whose discovery settles on private_key_jwt, which this server has no key for", async () => {
    vi.mocked(discoverOIDCConfig).mockResolvedValue({
      issuer: "https://idp.acme.test",
      discoveryEndpoint: "https://idp.acme.test/.well-known/openid-configuration",
      authorizationEndpoint: "https://idp.acme.test/authorize",
      tokenEndpoint: "https://idp.acme.test/token",
      jwksEndpoint: "https://idp.acme.test/jwks",
      tokenEndpointAuthentication: "private_key_jwt",
    });
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, OIDC, context().ctx, "alethia-sso");
    expect(result).toMatchObject({ ok: false, refusal: { reason: "invalid", message: SSO_PRIVATE_KEY_JWT_MESSAGE } });
    expect(statements).toEqual([]);
  });

  it("answers a discovery failure with the plugin's sentence and writes nothing", async () => {
    vi.mocked(discoverOIDCConfig).mockRejectedValue(
      new DiscoveryError("discovery_untrusted_origin", "not trusted", { url: "x" }),
    );
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, OIDC, context().ctx, "alethia-sso");
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "invalid", capability: "sso", message: "Untrusted OIDC discovery URL: not trusted" },
    });
    expect(statements).toEqual([]);
  });

  it("lets a failure that is not a discovery refusal propagate", async () => {
    const raised = new Error("boom");
    vi.mocked(discoverOIDCConfig).mockRejectedValue(raised);
    const { db } = fakeDb(emptyState());
    await expect(registerProvider(db, OIDC, context().ctx, "alethia-sso")).rejects.toBe(raised);
  });

  it.each([
    ["a built-in sign-in method's id", { ...SAML, providerId: "credential" }],
    ["a configured social provider's id", { ...SAML, providerId: "github" }],
  ])("refuses %s as reserved, before anything is read", async (_label, input) => {
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, input, context().ctx, "alethia-sso");
    expect(result).toMatchObject({ ok: false, refusal: { reason: "invalid", message: SSO_RESERVED_PROVIDER_ID_MESSAGE } });
    expect(statements).toEqual([]);
  });

  it.each([
    ["a taken provider id", { idTaken: true }, SSO_PROVIDER_ID_TAKEN_MESSAGE],
    ["a user at the plugin's per-user limit", { byUser: SSO_PROVIDERS_PER_USER }, SSO_USER_LIMIT_MESSAGE],
    ["an organization at its cap", { byOrg: SSO_PROVIDERS_MAX }, SSO_PROVIDERS_FULL_MESSAGE],
  ])("refuses %s as a conflict and inserts nothing", async (_label, patch, message) => {
    const { db, statements } = fakeDb({ ...emptyState(), ...patch });
    const { ctx, storeVerificationValue } = context();
    const result = await registerProvider(db, SAML, ctx, "alethia-sso");
    expect(result).toEqual({ ok: false, refusal: { reason: "conflict", capability: "sso", message } });
    expect(statements.some((s) => s.startsWith("insert"))).toBe(false);
    expect(storeVerificationValue).not.toHaveBeenCalled();
  });

  it("answers a provider id another registration committed first as taken", async () => {
    const { db } = fakeDb({ ...emptyState(), insertError: Object.assign(new Error("dup"), { code: "23505" }) });
    const result = await registerProvider(db, SAML, context().ctx, "alethia-sso");
    expect(result).toMatchObject({ ok: false, refusal: { reason: "conflict", message: SSO_PROVIDER_ID_TAKEN_MESSAGE } });
  });

  it("finds the unique violation under a wrapping error, and rethrows any other failure", async () => {
    const wrapped = new Error("query failed", { cause: Object.assign(new Error("dup"), { code: "23505" }) });
    const taken = await registerProvider(fakeDb({ ...emptyState(), insertError: wrapped }).db, SAML, context().ctx, "p");
    expect(taken).toMatchObject({ ok: false, refusal: { reason: "conflict" } });
    const other = new Error("connection reset");
    await expect(
      registerProvider(fakeDb({ ...emptyState(), insertError: other }).db, SAML, context().ctx, "p"),
    ).rejects.toBe(other);
  });
});

describe("a configuration's own rules", () => {
  it.each([
    ["an issuer that is not a URL", "idp.acme.test", SAML.settings, "The issuer must be a URL"],
    ["an OIDC provider with no client id", OIDC.issuer, { type: "oidc", clientId: " ", clientSecret: "s" }, "The client ID is required"],
    [
      "an OIDC provider with no client secret",
      OIDC.issuer,
      { type: "oidc", clientId: "c", clientSecret: "" },
      "clientSecret is required when using client_secret_basic or client_secret_post authentication",
    ],
    [
      "a SAML sign-on URL that is not a URL",
      SAML.issuer,
      { type: "saml", entryPoint: "nope", cert: "c", idpEntityId: "e" },
      "SAML configuration requires either idpMetadata.metadata (IdP metadata XML), idpMetadata.singleSignOnService, or a valid entryPoint URL",
    ],
    [
      "a SAML provider with no certificate",
      SAML.issuer,
      { type: "saml", entryPoint: "https://idp/sso", cert: "", idpEntityId: "e" },
      "samlConfig requires either a signing certificate (cert or idpMetadata.cert) or an idpMetadata.metadata XML document.",
    ],
    [
      "a SAML provider with no IdP entity id",
      SAML.issuer,
      { type: "saml", entryPoint: "https://idp/sso", cert: "c", idpEntityId: "" },
      "SAML manual IdP configuration requires idpMetadata.entityID; issuer identifies the service provider and cannot identify the IdP",
    ],
  ] as const)("refuses %s", (_label, issuer, settings, message) => {
    expect(settingsRefusal(issuer, settings)).toBe(message);
  });

  it("accepts each protocol's complete settings", () => {
    expect(settingsRefusal(SAML.issuer, SAML.settings)).toBeNull();
    expect(settingsRefusal(OIDC.issuer, OIDC.settings)).toBeNull();
  });

  it("refuses an unusable configuration before discovery or any read", async () => {
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(
      db,
      { ...OIDC, settings: { type: "oidc", clientId: "c", clientSecret: "" } },
      context().ctx,
      "p",
    );
    expect(result).toMatchObject({ ok: false, refusal: { reason: "invalid" } });
    expect(discoverOIDCConfig).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it.each([
    ["discovery_timeout", "OIDC discovery timed out: m"],
    ["discovery_not_found", "OIDC discovery endpoint not found. The issuer may not support OIDC discovery, or the URL is incorrect. m"],
    ["discovery_invalid_url", "Invalid OIDC endpoint URL: m"],
    ["discovery_invalid_json", "OIDC discovery returned invalid data: m"],
    ["discovery_incomplete", "OIDC discovery document is missing required fields: m"],
    ["issuer_mismatch", "OIDC issuer mismatch: m"],
    ["unsupported_token_auth_method", "Incompatible OIDC provider: m"],
    ["discovery_unexpected_error", "OIDC discovery failed: m"],
    ["discovery_private_host", "m"],
    ["oidc_endpoint_redirect", "m"],
  ] as const)("words a %s discovery failure as the plugin does", (code, message) => {
    expect(discoveryRefusalMessage(new DiscoveryError(code, "m"))).toBe(message);
  });
});

/** A stored SAML provider row as the reads return it. */
function samlRow(config: object = { issuer: "https://idp.acme.test", entryPoint: "https://idp.acme.test/sso", cert: "OLD", idpMetadata: { entityID: "urn:acme:idp" } }) {
  return {
    id: ROW_ID,
    provider_id: "acme",
    organization_id: ORG,
    domain: "acme.test",
    issuer: "https://idp.acme.test",
    oidc_config: null,
    saml_config: JSON.stringify(config),
    domain_verified: true,
  };
}

/** A stored OIDC provider row as the reads return it. */
function oidcRow() {
  return {
    id: ROW_ID,
    provider_id: "acme",
    organization_id: ORG,
    domain: "acme.test",
    issuer: "https://idp.acme.test",
    oidc_config: JSON.stringify({ issuer: "https://idp.acme.test", clientId: "client-1", clientSecret: "OLD", pkce: true }),
    saml_config: null,
    domain_verified: true,
  };
}

/** A row in the typed shape `resolveUpdate` takes. */
function typed(row: ReturnType<typeof samlRow> | ReturnType<typeof oidcRow>): ProviderRow {
  return {
    id: row.id,
    providerId: row.provider_id,
    organizationId: row.organization_id,
    domain: row.domain,
    issuer: row.issuer,
    oidcConfig: row.oidc_config,
    samlConfig: row.saml_config,
    domainVerified: row.domain_verified,
  };
}

describe("editing a provider", () => {
  it("merges a new certificate into the stored SAML config and keeps the rest", () => {
    const resolved = resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, saml: { cert: "NEW" } });
    expect("columns" in resolved && JSON.parse(resolved.columns.samlConfig ?? "{}")).toMatchObject({
      cert: "NEW",
      entryPoint: "https://idp.acme.test/sso",
      idpMetadata: { entityID: "urn:acme:idp" },
    });
    // A new signing certificate does not change who the provider's identities are.
    expect("identityChanged" in resolved && resolved.identityChanged).toBe(false);
  });

  it("keeps a stored client secret when the edit names none", () => {
    const resolved = resolveUpdate(typed(oidcRow()), {
      providerId: "acme",
      organizationId: ORG,
      oidc: { mapping: { email: "upn" } },
    });
    expect("columns" in resolved && JSON.parse(resolved.columns.oidcConfig ?? "{}")).toMatchObject({
      clientSecret: "OLD",
      clientId: "client-1",
      mapping: { email: "upn" },
    });
    expect("identityChanged" in resolved && resolved.identityChanged).toBe(false);
  });

  it.each([
    ["the issuer", { issuer: "https://other.acme.test" }],
    ["the OIDC client id", { oidc: { clientId: "client-2" } }],
  ])("counts a change of %s as a change of identity", (_label, edit) => {
    const resolved = resolveUpdate(typed(oidcRow()), { providerId: "acme", organizationId: ORG, ...edit });
    expect("identityChanged" in resolved && resolved.identityChanged).toBe(true);
  });

  it.each([
    ["the IdP entity id", { idpEntityId: "urn:other" }],
    ["the sign-on URL", { entryPoint: "https://idp.acme.test/other" }],
  ])("counts a change of SAML %s as a change of identity", (_label, saml) => {
    const resolved = resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, saml });
    expect("identityChanged" in resolved && resolved.identityChanged).toBe(true);
  });

  it("treats any SAML edit of a config it cannot read the identity of as a change of identity", () => {
    const legacy = samlRow({ issuer: "https://idp.acme.test", entryPoint: "https://idp.acme.test/sso", cert: "OLD" });
    const resolved = resolveUpdate(typed(legacy), {
      providerId: "acme",
      organizationId: ORG,
      saml: { idpEntityId: "urn:acme:idp" },
    });
    expect("identityChanged" in resolved && resolved.identityChanged).toBe(true);
  });

  it("un-verifies a provider whose domain changes, and only then", () => {
    const moved = resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, domain: "new.test" });
    expect("columns" in moved && moved.columns.domainVerified).toBe(false);
    const same = resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, domain: "acme.test" });
    expect("columns" in same && same.columns.domainVerified).toBeUndefined();
  });

  it.each([
    ["an edit with no fields", {}, SSO_NO_FIELDS_MESSAGE],
    ["an issuer that is not a URL", { issuer: "nope" }, "The issuer must be a URL"],
    ["an OIDC section for a SAML provider", { oidc: { clientId: "x" } }, "Cannot update OIDC config for a provider that doesn't have OIDC configured"],
    [
      "a sign-on URL that is not a URL",
      { saml: { entryPoint: "nope" } },
      "SAML configuration requires either idpMetadata.metadata (IdP metadata XML), idpMetadata.singleSignOnService, or a valid entryPoint URL",
    ],
    [
      "an empty IdP entity id",
      { saml: { idpEntityId: "" } },
      "SAML manual IdP configuration requires idpMetadata.entityID; issuer identifies the service provider and cannot identify the IdP",
    ],
  ])("refuses %s on a SAML provider", (_label, edit, message) => {
    expect(resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, ...edit })).toEqual({
      reason: "invalid",
      capability: "sso",
      message,
    });
  });

  it("refuses a SAML section for an OIDC provider", () => {
    expect(resolveUpdate(typed(oidcRow()), { providerId: "acme", organizationId: ORG, saml: { cert: "x" } })).toMatchObject({
      message: "Cannot update SAML config for a provider that doesn't have SAML configured",
    });
  });

  it("refuses a SAML config left with no certificate source", () => {
    const noCert = samlRow({ issuer: "https://idp.acme.test", entryPoint: "https://idp/sso", idpMetadata: { entityID: "e" } });
    expect(resolveUpdate(typed(noCert), { providerId: "acme", organizationId: ORG, saml: { entryPoint: "https://idp/x" } })).toMatchObject({
      message: "samlConfig requires either a signing certificate (cert or idpMetadata.cert) or an idpMetadata.metadata XML document.",
    });
  });

  it("writes the merged columns inside one locked transaction", async () => {
    const { db, statements, transactions } = fakeDb({ ...emptyState(), row: samlRow() });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, domain: "new.test" });
    expect(result).toMatchObject({ ok: true, value: { id: ROW_ID, type: "saml", organizationId: ORG } });
    expect(transactions()).toBe(1);
    expect(statements[0]).toContain("for update");
    const update = statements.find((s) => s.startsWith("update sso_provider")) ?? "";
    expect(update).toContain("domain = ");
    expect(update).toContain("domain_verified = false");
    expect(update).not.toContain("saml_config =");
  });

  it("refuses an identity change while an account signs in through the provider, and writes nothing", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: oidcRow(), linked: true });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, oidc: { clientId: "client-2" } });
    expect(result).toEqual({ ok: false, refusal: { reason: "conflict", capability: "sso", message: SSO_IDENTITY_LOCKED_MESSAGE } });
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });

  it("allows the same identity change once no account is linked", async () => {
    const { db } = fakeDb({ ...emptyState(), row: oidcRow() });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, oidc: { clientId: "client-2" } });
    expect(result.ok).toBe(true);
  });

  it.each([
    ["no row", null],
    ["another organization's row", { ...samlRow(), organization_id: OTHER_ORG }],
  ])("answers not-found for %s", async (_label, row) => {
    const { db, statements } = fakeDb({ ...emptyState(), row });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, domain: "x.test" });
    expect(result).toMatchObject({ ok: false, refusal: { reason: "not-found" } });
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });

  it("answers an invalid edit inside the transaction without writing", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: samlRow() });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG });
    expect(result).toMatchObject({ ok: false, refusal: { reason: "invalid", message: SSO_NO_FIELDS_MESSAGE } });
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });
});

describe("deleting a provider", () => {
  it("removes its linked accounts and the row, in one transaction", async () => {
    const { db, statements, transactions } = fakeDb({ ...emptyState(), row: samlRow() });
    const result = await deleteProvider(db, { providerId: "acme", organizationId: ORG });
    expect(result).toEqual({ ok: true, value: { deleted: true } });
    expect(transactions()).toBe(1);
    expect(statements.map((s) => s.split(" ").slice(0, 3).join(" "))).toEqual([
      expect.stringContaining("select"),
      "delete from account",
      "delete from sso_provider",
    ]);
  });

  it.each([
    ["no row", null],
    ["another organization's row", { ...samlRow(), organization_id: OTHER_ORG }],
  ])("answers not-found for %s and deletes nothing", async (_label, row) => {
    const { db, statements } = fakeDb({ ...emptyState(), row });
    const result = await deleteProvider(db, { providerId: "acme", organizationId: ORG });
    expect(result).toMatchObject({ ok: false, refusal: { reason: "not-found" } });
    expect(statements.some((s) => s.startsWith("delete"))).toBe(false);
  });

  it("refuses a row of a shape it does not understand rather than guessing", async () => {
    const { db } = fakeDb({ ...emptyState(), row: { id: ROW_ID } });
    await expect(deleteProvider(db, { providerId: "acme", organizationId: ORG })).rejects.toThrow(/unexpected shape/);
  });
});
