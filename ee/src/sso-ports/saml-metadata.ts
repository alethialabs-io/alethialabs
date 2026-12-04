// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Reading a SAML identity provider's metadata into the three values a provider is configured with
// by hand (#8363): the IdP's entity id, its single sign-on URL and its signing certificates.
//
// The document is read with samlify — the library @better-auth/sso itself reads IdP metadata with,
// through the same XXE-safe parser (a parse error is fatal, no entity is expanded) — so what this
// reads is what the plugin would have read from the same document. Nothing of the document is
// stored: the stored config keeps the manual shape the port's writes accept.
//
// WHAT IS REFUSED, each with a sentence written for the person who pasted it:
//   - a document over MAX_METADATA_BYTES, or one that is not XML with one EntityDescriptor;
//   - a service provider's metadata (an SPSSODescriptor and no IDPSSODescriptor) — the exact
//     mistake of pasting Alethia's own metadata URL back into the form;
//   - an IdP with no single sign-on URL for the HTTP-Redirect binding, the binding the plugin sends
//     its sign-in request over for a manually configured IdP;
//   - an IdP with no signing certificate.

import { Extractor, IdPMetadata } from "samlify";
import type { SsoSamlIdpMetadata } from "@alethia/enterprise-api";

/** The largest metadata document read. Real IdP metadata is a few kilobytes; Entra's is under 10. */
export const MAX_METADATA_BYTES = 512 * 1024;

/** A refusal of a metadata document, worded for the person who supplied it. */
export const METADATA_NOT_SAML =
  "That is not SAML metadata. Download the XML from your IdP's SAML app, or copy its metadata URL.";
export const METADATA_IS_SP =
  "That metadata describes a service provider, not an identity provider. Use your IdP's metadata, not ours.";
export const METADATA_NO_REDIRECT_SSO =
  "That metadata names no single sign-on URL for the HTTP-Redirect binding. Enter the details manually instead.";
export const METADATA_NO_SIGNING_CERT =
  "That metadata names no signing certificate. Enter the details manually instead.";

/** What reading a document answers: its values, or the sentence that says why not. */
export type MetadataRead = { ok: true; value: SsoSamlIdpMetadata } | { ok: false; message: string };

/** The PEM form of a certificate as metadata carries it (bare base64, possibly wrapped). */
function pemOf(base64: string): string {
  const body = base64.replace(/\s+/g, "");
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
}

/** The non-empty strings among a value samlify answers as a string, a list, or nothing. */
function strings(value: unknown): string[] {
  const listed: unknown[] = Array.isArray(value) ? value : [value];
  return listed.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

/** Whether the document has an element at `path` under its root EntityDescriptor. */
function has(xml: string, path: string[]): boolean {
  const found = Extractor.extract(xml, [{ key: "node", localPath: path, attributes: [], context: true }]);
  const node: unknown = Reflect.get(found, "node");
  return strings(node).length > 0;
}

/**
 * Reads an identity provider's metadata document.
 *
 * @param xml the document, as the administrator supplied it or as the caller fetched it
 */
export function readIdpMetadata(xml: string): MetadataRead {
  if (new TextEncoder().encode(xml).byteLength > MAX_METADATA_BYTES) return { ok: false, message: METADATA_NOT_SAML };
  if (!xml.trim().startsWith("<")) return { ok: false, message: METADATA_NOT_SAML };
  let metadata: ReturnType<typeof IdPMetadata>;
  let isIdp: boolean;
  let isSp: boolean;
  try {
    metadata = IdPMetadata(xml);
    isIdp = has(xml, ["EntityDescriptor", "IDPSSODescriptor"]);
    isSp = has(xml, ["EntityDescriptor", "SPSSODescriptor"]);
  } catch {
    return { ok: false, message: METADATA_NOT_SAML };
  }
  const entityIds = strings(metadata.getEntityID());
  if (entityIds.length !== 1) return { ok: false, message: METADATA_NOT_SAML };
  if (!isIdp) return { ok: false, message: isSp ? METADATA_IS_SP : METADATA_NOT_SAML };

  // samlify answers the URL for a binding the document lists, and the whole service map otherwise.
  const ssoUrl: unknown = metadata.getSingleSignOnService("redirect");
  if (typeof ssoUrl !== "string" || !ssoUrl.trim()) return { ok: false, message: METADATA_NO_REDIRECT_SSO };

  const certificates = [...new Set(strings(metadata.getX509Certificate("signing")).map(pemOf))];
  if (certificates.length === 0) return { ok: false, message: METADATA_NO_SIGNING_CERT };
  return { ok: true, value: { entityId: (entityIds[0] ?? "").trim(), ssoUrl: ssoUrl.trim(), certificates } };
}
