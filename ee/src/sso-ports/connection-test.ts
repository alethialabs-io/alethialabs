// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The connection test of the single sign-on port: a real preflight of one stored identity provider.
//
//  - OIDC: fetch the issuer's discovery document and check that the endpoints are there and that
//    the issuer matches.
//  - SAML: parse the signing certificate and check that it has not expired, and that the IdP
//    sign-on URL is https.
//
// The OIDC fetch targets a URL the tenant supplied, so it goes through the fetch the caller hands
// the port (`SsoPortContext.fetch`), which the console backs with its SSRF-hardened sink.

import { X509Certificate } from "node:crypto";
import type { SsoConnectionCheck, SsoConnectionTestResult, SsoFetch } from "@alethia/enterprise-api";

/** The stored columns of one identity provider that the test reads. */
export interface StoredSsoProvider {
  issuer: string;
  /** The OIDC configuration as stored (JSON text), or null for a SAML provider. */
  oidcConfig: string | null;
  /** The SAML configuration as stored (JSON text), or null for an OIDC provider. */
  samlConfig: string | null;
}

/** The discovery-document fields the OIDC test checks, in the order it reports them. */
const DISCOVERY_FIELDS = [
  ["authorization_endpoint", "Authorization endpoint"],
  ["token_endpoint", "Token endpoint"],
  ["jwks_uri", "JWKS URI"],
] as const;

/** A string member of an unknown object, or undefined. */
function stringField(value: unknown, field: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const member: unknown = Reflect.get(value, field);
  return typeof member === "string" ? member : undefined;
}

/** Parses stored JSON text, or answers null for text that is absent or not JSON. */
function parseStored(text: string | null): unknown {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}

/** The PEM form of a SAML signing certificate stored as PEM or as bare base64. */
export function certificatePem(cert: string): string {
  return cert.includes("BEGIN CERTIFICATE")
    ? cert
    : `-----BEGIN CERTIFICATE-----\n${cert.replace(/\s+/g, "")}\n-----END CERTIFICATE-----`;
}

/** An issuer URL without its trailing slash, the form the issuer comparison uses. */
function bareIssuer(issuer: string): string {
  return issuer.replace(/\/$/, "");
}

/** The checks of an OIDC provider: its discovery document, the endpoints in it, and its issuer. */
async function oidcChecks(issuer: string, fetch: SsoFetch): Promise<SsoConnectionCheck[]> {
  const url = `${bareIssuer(issuer)}/.well-known/openid-configuration`;
  const checks: SsoConnectionCheck[] = [];
  try {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    checks.push({
      id: "discovery",
      label: "Discovery document",
      ok: res.ok,
      detail: res.ok ? `HTTP ${res.status}` : `HTTP ${res.status} from ${url}`,
    });
    if (!res.ok) return checks;
    const doc: unknown = await res.json();
    for (const [key, label] of DISCOVERY_FIELDS) {
      const value = stringField(doc, key);
      checks.push({ id: key, label, ok: Boolean(value), detail: value ?? "missing from the discovery document" });
    }
    const documented = stringField(doc, "issuer");
    const matches = documented !== undefined && bareIssuer(documented) === bareIssuer(issuer);
    checks.push({
      id: "issuer",
      label: "Issuer matches",
      ok: matches,
      detail: matches ? issuer : `document says "${documented ?? "—"}", provider says "${issuer}"`,
    });
  } catch (err) {
    checks.push({
      id: "discovery",
      label: "Discovery document",
      ok: false,
      detail: err instanceof Error ? err.message : "request failed",
    });
  }
  return checks;
}

/** The checks of a SAML provider: its signing certificate and its IdP sign-on URL. */
function samlChecks(samlConfig: string | null, now: Date): SsoConnectionCheck[] {
  const saml = parseStored(samlConfig);
  const checks: SsoConnectionCheck[] = [];
  try {
    const cert = new X509Certificate(certificatePem(stringField(saml, "cert") ?? ""));
    const notAfter = new Date(cert.validTo);
    const valid = notAfter.getTime() > now.getTime();
    const day = notAfter.toISOString().slice(0, 10);
    checks.push({
      id: "cert",
      label: "Signing certificate",
      ok: valid,
      detail: valid ? `valid until ${day}` : `EXPIRED on ${day}`,
    });
  } catch {
    checks.push({ id: "cert", label: "Signing certificate", ok: false, detail: "could not be parsed" });
  }
  const entry = stringField(saml, "entryPoint") ?? "";
  const https = entry.startsWith("https://");
  checks.push({ id: "entrypoint", label: "IdP sign-on URL", ok: https, detail: https ? entry : "must be an https:// URL" });
  return checks;
}

/**
 * Runs the connection test of one stored identity provider.
 *
 * @param provider the provider's stored columns
 * @param fetch the hardened fetch the caller provides, used for the OIDC discovery document
 * @param now the instant a SAML certificate's end is compared against
 */
export async function runConnectionTest(
  provider: StoredSsoProvider,
  fetch: SsoFetch,
  now: Date = new Date(),
): Promise<SsoConnectionTestResult> {
  let checks: SsoConnectionCheck[];
  if (provider.oidcConfig) {
    checks = await oidcChecks(provider.issuer, fetch);
  } else if (provider.samlConfig) {
    checks = samlChecks(provider.samlConfig, now);
  } else {
    checks = [
      {
        id: "config",
        label: "Provider configuration",
        ok: false,
        detail: "neither an OIDC nor a SAML config is stored — re-register this provider",
      },
    ];
  }
  return { ok: checks.every((check) => check.ok), checks };
}
