// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// FETCHING A SAML IDENTITY PROVIDER'S METADATA URL (#8363). The provider sheet and the CLI let an
// admin give the IdP's metadata URL instead of typing its entity id, sign-on URL and certificate.
// This reads that URL ONCE, when it is given; the URL is not stored, only what the document says.
//
// The fetch is the one OIDC discovery uses for a customer's own IdP (./oidc-discovery.ts): through
// `safeFetch` (lib/net/ssrf-guard.ts) — https only, every resolved address public unicast, the
// socket pinned to the checked addresses, every redirect hop re-checked — with a deadline that also
// covers the body, and a size cap. Reading the document is the enterprise port's
// (`SsoPort.readSamlMetadata`): SAML is the enterprise tier's, and so is its XML parser.
//
// A refusal never says which address a host resolved to (the guard's own rule).

import "server-only";
import { SsrfError, safeFetch } from "@/lib/net/ssrf-guard";
import { log } from "@/lib/observability/log";
import { TimedOut, TooLarge, isAbort, readCapped } from "@/lib/sso/oidc-discovery";

/** How long reading a metadata URL may take, request and body together. */
export const SAML_METADATA_TIMEOUT_MS = 10_000;

/** The largest metadata document read — the enterprise reader's own cap. */
export const SAML_METADATA_MAX_BYTES = 512 * 1024;

/** The refusal for an address the server cannot or will not reach. */
export const METADATA_UNREACHABLE = "Could not reach that address from Alethia. It must be public and use https://.";

/** The refusal for an address that answered with a web page rather than XML. */
export const METADATA_IS_A_PAGE =
	"That address answered, but not with SAML metadata. It looks like a sign-in page: use your IdP's metadata URL, not its sign-on URL.";

/** What a fetch answers: the document's text, or the sentence that says why not. */
export type SamlMetadataFetch = { ok: true; xml: string } | { ok: false; message: string };

/** Whether a URL is an https URL with no credentials in it — the only kind this fetches. */
function fetchable(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && !parsed.username && !parsed.password;
	} catch {
		return false;
	}
}

/**
 * Fetches an identity provider's metadata document through the outbound guard. Never throws for
 * anything the address or the network did; the refusal's sentence is safe to show verbatim.
 *
 * @param url the metadata URL the administrator gave
 */
export async function fetchSamlMetadata(url: string): Promise<SamlMetadataFetch> {
	if (!fetchable(url.trim())) return { ok: false, message: METADATA_UNREACHABLE };
	const deadline = Date.now() + SAML_METADATA_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SAML_METADATA_TIMEOUT_MS);
	try {
		const response = await safeFetch(url.trim(), {
			method: "GET",
			headers: { accept: "application/samlmetadata+xml, application/xml, text/xml" },
			signal: controller.signal,
		});
		if (response.status < 200 || response.status >= 300) {
			await response.body?.cancel().catch(() => {});
			return { ok: false, message: `That address answered HTTP ${response.status}. Check it is your IdP's metadata URL.` };
		}
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.includes("text/html")) {
			await response.body?.cancel().catch(() => {});
			return { ok: false, message: METADATA_IS_A_PAGE };
		}
		const xml = await readCapped(response.body, SAML_METADATA_MAX_BYTES, deadline);
		return { ok: true, xml };
	} catch (error) {
		if (error instanceof SsrfError) {
			log.warn("[sso] SAML metadata refused by the outbound guard", { err: error });
			return { ok: false, message: METADATA_UNREACHABLE };
		}
		if (error instanceof TooLarge) {
			return { ok: false, message: "That metadata is larger than 512 KiB. Download the XML from your IdP's SAML app instead." };
		}
		if (error instanceof TimedOut || isAbort(error)) {
			return { ok: false, message: "That address took too long to answer. Try again, or upload the metadata file." };
		}
		log.warn("[sso] SAML metadata request failed", { err: error });
		return { ok: false, message: METADATA_UNREACHABLE };
	} finally {
		clearTimeout(timer);
	}
}
