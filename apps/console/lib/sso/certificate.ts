// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A SAML signing certificate as a person reads it (#8363): who it names, its SHA-256 fingerprint and
// when it expires — never the PEM. The provider sheet shows this under the certificate field as it
// is pasted or read from metadata, and the settings page shows it for a stored provider.

import "server-only";
import { X509Certificate } from "node:crypto";

/** What the console shows of a signing certificate. */
export interface SamlCertificateSummary {
	/** The subject's common name and organization, e.g. "CN=acme.okta.com · O=Okta". */
	subject: string;
	/** The SHA-256 fingerprint, colon-separated upper-case hex. */
	sha256: string;
	/** When it stops being valid, as an ISO timestamp. */
	notAfter: string;
	/** Whether it has already expired, judged when it was read. */
	expired: boolean;
}

/** The PEM form of a SAML signing certificate stored as PEM or as bare base64. */
export function samlCertPem(cert: string): string {
	return cert.includes("BEGIN CERTIFICATE")
		? cert
		: `-----BEGIN CERTIFICATE-----\n${cert.replace(/\s+/g, "")}\n-----END CERTIFICATE-----`;
}

/** The CN and O of a distinguished name as Node prints it (one `KEY=value` per line). */
function subjectOf(dn: string): string {
	const parts = dn
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("CN=") || line.startsWith("O="));
	return parts.length > 0 ? parts.join(" · ") : dn.replace(/\n/g, ", ");
}

/**
 * A certificate's summary, or null when the text is not an X.509 certificate.
 *
 * @param cert the certificate as PEM or bare base64
 * @param now the moment `expired` is judged at
 */
export function summarizeSamlCertificate(cert: string, now: Date = new Date()): SamlCertificateSummary | null {
	if (!cert.trim()) return null;
	try {
		const parsed = new X509Certificate(samlCertPem(cert.trim()));
		const notAfter = new Date(parsed.validTo);
		if (Number.isNaN(notAfter.getTime())) return null;
		return {
			subject: subjectOf(parsed.subject),
			sha256: parsed.fingerprint256,
			notAfter: notAfter.toISOString(),
			expired: notAfter.getTime() <= now.getTime(),
		};
	} catch {
		return null;
	}
}

/**
 * The certificate an IdP rotating its key should be configured with: of the ones that have not
 * expired, the one valid longest; if every one has expired, the first. Null for an empty list.
 *
 * @param summaries the certificates' summaries, in the order the metadata lists them
 */
export function preferredCertificate<T extends SamlCertificateSummary>(summaries: readonly T[]): T | null {
	const live = summaries.filter((summary) => !summary.expired);
	if (live.length === 0) return summaries[0] ?? null;
	return live.reduce((best, next) => (next.notAfter > best.notAfter ? next : best));
}
