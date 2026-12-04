// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// #8363 — reading an identity provider's metadata into the three manual values. Each document here
// is written out by hand in the shape a real IdP publishes (Okta and Entra both list the signing
// key with use="signing" and both an HTTP-Redirect and an HTTP-POST sign-on service).

import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_METADATA_BYTES,
  METADATA_IS_SP,
  METADATA_NOT_SAML,
  METADATA_NO_REDIRECT_SSO,
  METADATA_NO_SIGNING_CERT,
  readIdpMetadata,
} from "./saml-metadata";

/** A self-signed test certificate (CN=idp.example.test), DER in base64, valid until 2126. */
const CERT = "MIIBmDCCAT6gAwIBAgIUUrbQyYYvab1rshmkYYaouhA/YhUwCgYIKoZIzj0EAwIwMTEZMBcGA1UEAwwQaWRwLmV4YW1wbGUudGVzdDEUMBIGA1UECgwLRXhhbXBsZSBJZFAwIBcNMjYxMjA0MTA0MzM0WhgPMjEyNjExMTAxMDQzMzRaMDExGTAXBgNVBAMMEGlkcC5leGFtcGxlLnRlc3QxFDASBgNVBAoMC0V4YW1wbGUgSWRQMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEeQ/XY1j7Aucuw/lfaYtw+mTyQObYZGSnht6zPTNRyxH/Q+D4ohEsPirk+PbkOwOr16p868oTE8joyyADwGuQC6MyMDAwHQYDVR0OBBYEFOUHVKu91HSJ2lrvt1QYjosHLu/wMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgNfDDgm99p/lJSVejXUUY8Jq+L64Ol30Kgs2WVmCxDwECIQDs4VAcvBdv5Rtj6uXLGuqRp9WRvQAP2Vk6JL5n4O1wWA==";
/** A second test certificate (CN=old.example.test), DER in base64, expired 1 Mar 2025. */
const OTHER_CERT = "MIIBajCCARCgAwIBAgIUC3C+tLbvGpsM/eA95na0Z2lCvPEwCgYIKoZIzj0EAwIwGzEZMBcGA1UEAwwQb2xkLmV4YW1wbGUudGVzdDAeFw0yNDAxMDEwMDAwMDBaFw0yNTAzMDEwMDAwMDBaMBsxGTAXBgNVBAMMEG9sZC5leGFtcGxlLnRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQfKNL6Aiw4AfFNmqJIyeHeBVIb4lCH5qcw15zQ8AwgtvmT1jsEGLjkwafG1zvIiCBZOPrVTsKFeNjNAu8ZeVneozIwMDAdBgNVHQ4EFgQUyZI+AH2+aLcu3x6RIHkW3BDRHZYwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiB5ELHx6ogzCG5IqHxs8tXaFH7qEEfE/N34Pyh1Ocyz0QIhAJZDe+wbnYMkiUWzkiS7+7a3ugqZvPFSUQt1iDuOqe7m";

const REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
const POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";

/** A signing KeyDescriptor carrying `cert`. */
function key(cert: string, use = ' use="signing"'): string {
  return `<md:KeyDescriptor${use}><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${cert}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`;
}

/** An IdP metadata document with the given descriptor body. */
function idp(body: string, entityId = "http://www.okta.com/exk1a2b3c4d5e6f7g8h9"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${entityId}">
  <md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    ${body}
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;
}

const SSO = `<md:SingleSignOnService Binding="${POST}" Location="https://acme.okta.com/app/x/sso/saml"/>
    <md:SingleSignOnService Binding="${REDIRECT}" Location="https://acme.okta.com/app/x/sso/saml?redirect"/>`;

describe("readIdpMetadata", () => {
  it("reads the entity id, the HTTP-Redirect sign-on URL and the signing certificate as PEM", () => {
    const read = readIdpMetadata(idp(`${key(CERT)}\n    ${SSO}`));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.entityId).toBe("http://www.okta.com/exk1a2b3c4d5e6f7g8h9");
    expect(read.value.ssoUrl).toBe("https://acme.okta.com/app/x/sso/saml?redirect");
    expect(read.value.certificates).toHaveLength(1);
    const pem = read.value.certificates[0] ?? "";
    expect(pem.startsWith("-----BEGIN CERTIFICATE-----\n")).toBe(true);
    expect(new X509Certificate(pem).subject).toContain("CN=idp.example.test");
  });

  it("lists both signing certificates of an IdP rotating its key, in document order", () => {
    const read = readIdpMetadata(idp(`${key(CERT)}${key(OTHER_CERT)}\n    ${SSO}`));
    expect(read.ok && read.value.certificates.map((pem) => new X509Certificate(pem).subject)).toEqual([
      expect.stringContaining("CN=idp.example.test"),
      expect.stringContaining("CN=old.example.test"),
    ]);
  });

  it("reads a key with no `use` as the signing key", () => {
    const read = readIdpMetadata(idp(`${key(CERT, "")}\n    ${SSO}`));
    expect(read.ok && read.value.certificates).toHaveLength(1);
  });

  it("refuses a service provider's metadata — pasting ours back", () => {
    const sp = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://alethialabs.io/api/auth/sso/saml2/sp/metadata?providerId=okta">
  <md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:AssertionConsumerService Binding="${POST}" Location="https://alethialabs.io/api/auth/sso/saml2/sp/acs/okta" index="0"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>`;
    expect(readIdpMetadata(sp)).toEqual({ ok: false, message: METADATA_IS_SP });
  });

  it.each([
    ["an HTML page", "<!doctype html><html><body>Sign in</body></html>"],
    ["JSON", '{"issuer":"https://acme.okta.com"}'],
    ["malformed XML", "<md:EntityDescriptor"],
    ["an empty document", ""],
  ])("refuses %s as not SAML metadata", (_name, xml) => {
    expect(readIdpMetadata(xml)).toEqual({ ok: false, message: METADATA_NOT_SAML });
  });

  it("refuses a document that declares an entity, without expanding it", () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]>${idp(`${key(CERT)}${SSO}`, "&x;")}`;
    expect(readIdpMetadata(xxe)).toEqual({ ok: false, message: METADATA_NOT_SAML });
  });

  it("refuses a document over the size cap before parsing it", () => {
    const padded = idp(`${key(CERT)}${SSO}<!--${"x".repeat(MAX_METADATA_BYTES)}-->`);
    expect(readIdpMetadata(padded)).toEqual({ ok: false, message: METADATA_NOT_SAML });
  });

  it("refuses an IdP whose only sign-on service is HTTP-POST", () => {
    const postOnly = `<md:SingleSignOnService Binding="${POST}" Location="https://idp.example.test/sso"/>`;
    expect(readIdpMetadata(idp(`${key(CERT)}${postOnly}`))).toEqual({ ok: false, message: METADATA_NO_REDIRECT_SSO });
  });

  it("refuses an IdP with no signing certificate", () => {
    expect(readIdpMetadata(idp(SSO))).toEqual({ ok: false, message: METADATA_NO_SIGNING_CERT });
  });
});
