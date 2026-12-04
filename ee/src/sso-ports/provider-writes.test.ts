// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The identity-provider writes the port performs itself (#8317): each check the plugin made, the
// rows written, and the refusal each broken rule answers. The database is an in-memory stand-in
// that answers the statements by their text, so what is asserted is the order of the decisions and
// the values written, not a live Postgres (the console's integration suite covers the SQL itself).

import type { SsoDiscoveredOidc, SsoOidcDiscovery, SsoRegisterInput, SsoWriteContext } from "@alethia/enterprise-api";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LAST_VERIFIED_PROVIDER_DOMAIN_MESSAGE, LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE } from "../enforced-sso/provider-guard";
import { SSO_PROVIDERS_FULL_MESSAGE, SSO_PROVIDERS_MAX } from "../sso-provider-cap";
import {
  SSO_CERT_UNREADABLE_MESSAGE,
  SSO_EDITED_CONCURRENTLY_MESSAGE,
  SSO_IDENTITY_LOCKED_MESSAGE,
  SSO_IDP_ENTITY_IS_SP_MESSAGE,
  SSO_NO_FIELDS_MESSAGE,
  SSO_PRIVATE_KEY_JWT_MESSAGE,
  SSO_PROVIDER_ID_TAKEN_MESSAGE,
  SSO_PROVIDERS_PER_USER,
  SSO_RESERVED_PROVIDER_ID_MESSAGE,
  SSO_USER_LIMIT_MESSAGE,
  type ProviderRow,
  type SsoWriteDb,
  certificateRefusal,
  deleteProvider,
  registerProvider,
  resolveUpdate,
  settingsRefusal,
  updateProvider,
} from "./provider-writes";

/** The core's discovery, stood in for: the network and its guard are the console's tests (#8362). */
const discoverOidc = vi.fn<(issuer: string) => Promise<SsoOidcDiscovery>>();

/** A discovered configuration for `issuer`. */
function discovered(issuer: string, patch: Partial<SsoDiscoveredOidc> = {}): SsoDiscoveredOidc {
  return {
    issuer,
    discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    jwksEndpoint: `${issuer}/jwks`,
    userInfoEndpoint: `${issuer}/userinfo`,
    tokenEndpointAuthentication: "client_secret_basic",
    ...patch,
  };
}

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
  /** Whether the organization enforces single sign-on (its `org_sign_in_policy` row). */
  enforced?: boolean;
  /** How many verified providers the organization holds besides the one being written. */
  otherVerified?: number;
}

/** An `org_sign_in_policy` row with single sign-on enforced and every other column at its default. */
function enforcedPolicyRow() {
  return {
    sso_enforced: true,
    require_second_factor: false,
    second_factor_phishing_resistant_only: false,
    require_idp_mfa_claim: false,
    session_max_age_minutes: null,
    session_idle_minutes: null,
    jit_provisioning: true,
    group_source: "none",
    group_claim: "groups",
  };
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
      if (text.includes("from org_sign_in_policy")) return state.enforced ? [enforcedPolicyRow()] : [];
      if (text.includes("as verified from sso_provider")) return [{ verified: state.otherVerified ?? 0 }];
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
      // The pre-read of an edit that moves the issuer, outside the transaction.
      if (text.startsWith("select") && text.includes("from sso_provider where provider_id")) return state.row ? [state.row] : [];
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
    discoverOidc,
    reservedProviderIds: ["github"],
    storeVerificationValue,
    ...overrides,
  };
  return { ctx, storeVerificationValue };
}

/** A self-signed test certificate (CN=idp.example.test), DER in base64, valid until 2126. */
const CERT = "MIIBmDCCAT6gAwIBAgIUUrbQyYYvab1rshmkYYaouhA/YhUwCgYIKoZIzj0EAwIwMTEZMBcGA1UEAwwQaWRwLmV4YW1wbGUudGVzdDEUMBIGA1UECgwLRXhhbXBsZSBJZFAwIBcNMjYxMjA0MTA0MzM0WhgPMjEyNjExMTAxMDQzMzRaMDExGTAXBgNVBAMMEGlkcC5leGFtcGxlLnRlc3QxFDASBgNVBAoMC0V4YW1wbGUgSWRQMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEeQ/XY1j7Aucuw/lfaYtw+mTyQObYZGSnht6zPTNRyxH/Q+D4ohEsPirk+PbkOwOr16p868oTE8joyyADwGuQC6MyMDAwHQYDVR0OBBYEFOUHVKu91HSJ2lrvt1QYjosHLu/wMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgNfDDgm99p/lJSVejXUUY8Jq+L64Ol30Kgs2WVmCxDwECIQDs4VAcvBdv5Rtj6uXLGuqRp9WRvQAP2Vk6JL5n4O1wWA==";
/** A test certificate (CN=old.example.test), DER in base64, that expired on 1 Mar 2025. */
const EXPIRED_CERT = "MIIBajCCARCgAwIBAgIUC3C+tLbvGpsM/eA95na0Z2lCvPEwCgYIKoZIzj0EAwIwGzEZMBcGA1UEAwwQb2xkLmV4YW1wbGUudGVzdDAeFw0yNDAxMDEwMDAwMDBaFw0yNTAzMDEwMDAwMDBaMBsxGTAXBgNVBAMMEG9sZC5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQfKNL6Aiw4AfFNmqJIyeHeBVIb4lCH5qcw15zQ8AwgtvmT1jsEGLjkwafG1zvIiCBZOPrVTsKFeNjNAu8ZeVneozIwMDAdBgNVHQ4EFgQUyZI+AH2+aLcu3x6RIHkW3BDRHZYwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiB5ELHx6ogzCG5IqHxs8tXaFH7qEEfE/N34Pyh1Ocyz0QIhAJZDe+wbnYMkiUWzkiS7+7a3ugqZvPFSUQt1iDuOqe7m";

const SAML: SsoRegisterInput = {
  organizationId: ORG,
  providerId: "acme",
  issuer: "https://idp.acme.test",
  domain: "acme.test",
  settings: {
    type: "saml",
    entryPoint: "https://idp.acme.test/sso",
    cert: CERT,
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
  discoverOidc.mockReset();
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

  it("writes an OIDC provider from the caller's discovery of exactly the issuer registered", async () => {
    discoverOidc.mockResolvedValue({ ok: true, config: discovered("https://idp.acme.test") });
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, OIDC, context().ctx, "alethia-sso");
    expect(result.ok).toBe(true);
    expect(discoverOidc).toHaveBeenCalledTimes(1);
    expect(discoverOidc).toHaveBeenCalledWith("https://idp.acme.test");
    const insert = statements.find((s) => s.startsWith("insert into sso_provider")) ?? "";
    expect(insert).toContain('"tokenEndpoint":"https://idp.acme.test/token"');
    expect(insert).toContain('"pkce":true');
    expect(insert).toContain('"clientSecret":"s3cret"');
  });

  it("refuses an IdP whose discovery settles on private_key_jwt, which this server has no key for", async () => {
    discoverOidc.mockResolvedValue({
      ok: true,
      config: discovered("https://idp.acme.test", { tokenEndpointAuthentication: "private_key_jwt" }),
    });
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, OIDC, context().ctx, "alethia-sso");
    expect(result).toMatchObject({ ok: false, refusal: { reason: "invalid", message: SSO_PRIVATE_KEY_JWT_MESSAGE } });
    expect(statements).toEqual([]);
  });

  it("answers a discovery refusal with the caller's sentence and writes nothing", async () => {
    discoverOidc.mockResolvedValue({ ok: false, message: "OIDC discovery timed out" });
    const { db, statements } = fakeDb(emptyState());
    const result = await registerProvider(db, OIDC, context().ctx, "alethia-sso");
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "invalid", capability: "sso", message: "OIDC discovery timed out" },
    });
    expect(statements).toEqual([]);
  });

  it("lets a failure that is not a discovery refusal propagate", async () => {
    const raised = new Error("boom");
    discoverOidc.mockRejectedValue(raised);
    const { db } = fakeDb(emptyState());
    await expect(registerProvider(db, OIDC, context().ctx, "alethia-sso")).rejects.toBe(raised);
  });

  it("never discovers for a SAML provider", async () => {
    const { db } = fakeDb(emptyState());
    await registerProvider(db, SAML, context().ctx, "alethia-sso");
    expect(discoverOidc).not.toHaveBeenCalled();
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

  it.each([
    ["an IdP entity id equal to the SP entity id", { ...SAML.settings, idpEntityId: ` ${SAML.issuer}` }, SSO_IDP_ENTITY_IS_SP_MESSAGE],
    ["a certificate that does not parse", { ...SAML.settings, cert: "MIIC-not-a-cert" }, SSO_CERT_UNREADABLE_MESSAGE],
    [
      "an expired certificate",
      { ...SAML.settings, cert: EXPIRED_CERT },
      "This certificate expired on 1 Mar 2025, so sign-in would fail. Download the current one from your IdP.",
    ],
  ] as const)("refuses %s (#8363)", (_label, settings, message) => {
    expect(settingsRefusal(SAML.issuer, settings)).toBe(message);
  });

  it("judges a certificate's expiry at the moment it is asked", () => {
    expect(certificateRefusal(CERT, new Date("2127-01-01T00:00:00Z"))).toMatch(/^This certificate expired on /);
    expect(certificateRefusal(EXPIRED_CERT, new Date("2025-02-28T00:00:00Z"))).toBeNull();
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
    expect(discoverOidc).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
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
    const resolved = resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, saml: { cert: CERT } });
    expect("columns" in resolved && JSON.parse(resolved.columns.samlConfig ?? "{}")).toMatchObject({
      cert: CERT,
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
    const resolved = resolveUpdate(
      typed(oidcRow()),
      { providerId: "acme", organizationId: ORG, ...edit },
      discovered("https://other.acme.test"),
    );
    expect("identityChanged" in resolved && resolved.identityChanged).toBe(true);
  });

  it("moves an OIDC provider to another issuer's endpoints, keeping its client", () => {
    const resolved = resolveUpdate(
      typed(oidcRow()),
      { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" },
      discovered("https://other.acme.test"),
    );
    expect("columns" in resolved && JSON.parse(resolved.columns.oidcConfig ?? "{}")).toMatchObject({
      issuer: "https://other.acme.test",
      discoveryEndpoint: "https://other.acme.test/.well-known/openid-configuration",
      tokenEndpoint: "https://other.acme.test/token",
      jwksEndpoint: "https://other.acme.test/jwks",
      clientId: "client-1",
      clientSecret: "OLD",
    });
  });

  it("refuses to move an OIDC provider to an issuer nobody discovered", () => {
    expect(
      resolveUpdate(typed(oidcRow()), { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" }),
    ).toEqual({ reason: "conflict", capability: "sso", message: SSO_EDITED_CONCURRENTLY_MESSAGE });
    expect(
      resolveUpdate(
        typed(oidcRow()),
        { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" },
        discovered("https://third.acme.test"),
      ),
    ).toMatchObject({ reason: "conflict" });
  });

  it("refuses to move an OIDC provider to an issuer that settles on private_key_jwt", () => {
    expect(
      resolveUpdate(
        typed(oidcRow()),
        { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" },
        discovered("https://other.acme.test", { tokenEndpointAuthentication: "private_key_jwt" }),
      ),
    ).toMatchObject({ reason: "invalid", message: SSO_PRIVATE_KEY_JWT_MESSAGE });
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

  // #8363 — the SP entity id and the IdP entity id are two parties' ids.
  describe("the SP and IdP entity ids", () => {
    /** A provider registered before #8363: one value stored as both ids. */
    const conflated = () =>
      samlRow({ issuer: "urn:acme:idp", entryPoint: "https://idp.acme.test/sso", cert: CERT, idpMetadata: { entityID: "urn:acme:idp" } });

    it("refuses an edit that sets the IdP entity id to the SP entity id", () => {
      expect(
        resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, saml: { idpEntityId: "https://idp.acme.test" } }),
      ).toEqual({ reason: "invalid", capability: "sso", message: SSO_IDP_ENTITY_IS_SP_MESSAGE });
    });

    it("lets a provider registered before the split change its certificate without touching either id", () => {
      const row = { ...typed(conflated()), issuer: "urn:acme:idp" };
      const resolved = resolveUpdate(row, { providerId: "acme", organizationId: ORG, saml: { cert: CERT } });
      expect("columns" in resolved).toBe(true);
    });

    it("moves a SAML provider to another SP entity id in its config too, as a change of identity", () => {
      const row = { ...typed(conflated()), issuer: "urn:acme:idp" };
      const standard = "https://console.acme.test/api/auth/sso/saml2/sp/metadata?providerId=acme";
      const resolved = resolveUpdate(row, { providerId: "acme", organizationId: ORG, issuer: standard });
      expect("columns" in resolved && resolved.columns.issuer).toBe(standard);
      expect("columns" in resolved && JSON.parse(resolved.columns.samlConfig ?? "{}")).toMatchObject({
        issuer: standard,
        idpMetadata: { entityID: "urn:acme:idp" },
      });
      expect("identityChanged" in resolved && resolved.identityChanged).toBe(true);
    });

    it("refuses a new certificate that has expired", () => {
      expect(
        resolveUpdate(typed(samlRow()), { providerId: "acme", organizationId: ORG, saml: { cert: EXPIRED_CERT } }),
      ).toMatchObject({ reason: "invalid", message: expect.stringMatching(/^This certificate expired on 1 Mar 2025/) });
    });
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
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, domain: "new.test" }, context().ctx);
    expect(result).toMatchObject({ ok: true, value: { id: ROW_ID, type: "saml", organizationId: ORG } });
    expect(transactions()).toBe(1);
    expect(statements[0]).toContain("for update");
    const update = statements.find((s) => s.startsWith("update sso_provider")) ?? "";
    expect(update).toContain("domain = ");
    expect(update).toContain("domain_verified = false");
    expect(update).not.toContain("saml_config =");
  });

  it("refuses a domain change that would un-verify the last verified provider while SSO is enforced", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: samlRow(), enforced: true, otherVerified: 0 });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, domain: "new.test" }, context().ctx);
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "conflict", capability: "sso", message: LAST_VERIFIED_PROVIDER_DOMAIN_MESSAGE },
    });
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });

  it("allows that domain change while another verified provider remains", async () => {
    const { db } = fakeDb({ ...emptyState(), row: samlRow(), enforced: true, otherVerified: 1 });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, domain: "new.test" }, context().ctx);
    expect(result.ok).toBe(true);
  });

  it("does not read the policy for an edit that keeps the domain", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: oidcRow(), enforced: true });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, oidc: { clientId: "client-2" } }, context().ctx);
    expect(result.ok).toBe(true);
    expect(statements.some((s) => s.includes("org_sign_in_policy"))).toBe(false);
  });

  it("refuses an identity change while an account signs in through the provider, and writes nothing", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: oidcRow(), linked: true });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, oidc: { clientId: "client-2" } }, context().ctx);
    expect(result).toEqual({ ok: false, refusal: { reason: "conflict", capability: "sso", message: SSO_IDENTITY_LOCKED_MESSAGE } });
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });

  it("allows the same identity change once no account is linked", async () => {
    const { db } = fakeDb({ ...emptyState(), row: oidcRow() });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, oidc: { clientId: "client-2" } }, context().ctx);
    expect(result.ok).toBe(true);
  });

  it.each([
    ["no row", null],
    ["another organization's row", { ...samlRow(), organization_id: OTHER_ORG }],
  ])("answers not-found for %s", async (_label, row) => {
    const { db, statements } = fakeDb({ ...emptyState(), row });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG, domain: "x.test" }, context().ctx);
    expect(result).toMatchObject({ ok: false, refusal: { reason: "not-found" } });
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });

  it("discovers the new issuer outside the lock before moving an OIDC provider to it", async () => {
    discoverOidc.mockResolvedValue({ ok: true, config: discovered("https://other.acme.test") });
    const { db, statements } = fakeDb({ ...emptyState(), row: oidcRow() });
    const result = await updateProvider(
      db,
      { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" },
      context().ctx,
    );
    expect(result.ok).toBe(true);
    expect(discoverOidc).toHaveBeenCalledWith("https://other.acme.test");
    expect(statements[0]).not.toContain("for update");
    const update = statements.find((s) => s.startsWith("update sso_provider")) ?? "";
    expect(update).toContain("https://other.acme.test/token");
  });

  it("refuses a move to an issuer whose discovery fails, and writes nothing", async () => {
    discoverOidc.mockResolvedValue({ ok: false, message: "OIDC issuer mismatch: nope" });
    const { db, statements, transactions } = fakeDb({ ...emptyState(), row: oidcRow() });
    const result = await updateProvider(
      db,
      { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" },
      context().ctx,
    );
    expect(result).toEqual({ ok: false, refusal: { reason: "invalid", capability: "sso", message: "OIDC issuer mismatch: nope" } });
    expect(transactions()).toBe(0);
    expect(statements.some((s) => s.startsWith("update"))).toBe(false);
  });

  it.each([
    ["a SAML provider", samlRow()],
    ["an OIDC provider whose issuer stays", { ...oidcRow(), issuer: "https://other.acme.test" }],
  ])("does not discover for %s", async (_label, row) => {
    const { db } = fakeDb({ ...emptyState(), row });
    await updateProvider(db, { providerId: "acme", organizationId: ORG, issuer: "https://other.acme.test" }, context().ctx);
    expect(discoverOidc).not.toHaveBeenCalled();
  });

  it("answers an invalid edit inside the transaction without writing", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: samlRow() });
    const result = await updateProvider(db, { providerId: "acme", organizationId: ORG }, context().ctx);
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
    expect(statements.filter((s) => s.startsWith("delete")).map((s) => s.split(" ").slice(0, 3).join(" "))).toEqual([
      "delete from account",
      "delete from sso_provider",
    ]);
    expect(statements[0]).toContain("for update");
  });

  it("refuses the last verified provider while single sign-on is enforced, and deletes nothing", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: samlRow(), enforced: true, otherVerified: 0 });
    const result = await deleteProvider(db, { providerId: "acme", organizationId: ORG });
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "conflict", capability: "sso", message: LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE },
    });
    expect(statements.some((s) => s.startsWith("delete"))).toBe(false);
    // The organization's provider lock is taken before the policy is read, so a switch-on that holds
    // it is seen.
    const lock = statements.findIndex((s) => s.includes("pg_advisory_xact_lock"));
    const policy = statements.findIndex((s) => s.includes("from org_sign_in_policy"));
    expect(lock).toBeGreaterThan(0);
    expect(policy).toBeGreaterThan(lock);
  });

  it.each([
    ["enforcement is off", { enforced: false, otherVerified: 0 }],
    ["another verified provider remains", { enforced: true, otherVerified: 1 }],
  ])("removes a verified provider when %s", async (_label, patch) => {
    const { db } = fakeDb({ ...emptyState(), row: samlRow(), ...patch });
    expect(await deleteProvider(db, { providerId: "acme", organizationId: ORG })).toEqual({ ok: true, value: { deleted: true } });
  });

  it("removes an unverified provider without reading the policy, enforcement or not", async () => {
    const { db, statements } = fakeDb({ ...emptyState(), row: { ...samlRow(), domain_verified: false }, enforced: true });
    expect(await deleteProvider(db, { providerId: "acme", organizationId: ORG })).toEqual({ ok: true, value: { deleted: true } });
    expect(statements.some((s) => s.includes("org_sign_in_policy"))).toBe(false);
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
