// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";

/** How the admin gives a SAML IdP's details: its metadata URL, its metadata file, or by hand. */
const SAML_IDP_SOURCES = ["url", "file", "manual"] as const;

/** One of {@link SAML_IDP_SOURCES}. */
export type SamlIdpSource = (typeof SAML_IDP_SOURCES)[number];

/**
 * The SSO provider editor form. Deliberately FLAT (not a discriminated union) so the accordion's
 * per-section field paths stay simple, with conditional validation in `superRefine` — only the
 * ACTIVE protocol's fields are required, so switching OIDC↔SAML mid-edit never validates the
 * hidden branch's fields.
 *
 * SAML HAS NO "ISSUER" FIELD (#8363). On a SAML provider the plugin's `issuer` is OUR service-
 * provider entity id, which Alethia sets; the admin gives the IdP's entity id, its single sign-on
 * URL and its signing certificate — typed, or filled in from the IdP's metadata (`idpSource`). The
 * metadata itself is never submitted: it only fills those three fields. `issuer` is OIDC's issuer
 * URL alone.
 *
 * Secrets (`clientSecret`, `cert`) are required only when CREATING. On edit they're optional: the
 * stored value is preserved (the update merges into the existing config), so we never round-trip a
 * secret to the browser just to save it back.
 */
const base = z.object({
	type: z.enum(["oidc", "saml"]),
	providerId: z
		.string()
		.trim()
		.min(1, "Give the provider an id")
		.max(64)
		.regex(/^[a-z0-9-]+$/, "Lowercase letters, numbers and dashes only"),
	domain: z
		.string()
		.trim()
		.min(1, "The email domain your IdP asserts for")
		.regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i, "Must be a domain, e.g. acme.com"),
	/** OIDC only: the issuer URL its discovery document is read from. */
	issuer: z.string().trim().optional(),
	clientId: z.string().trim().optional(),
	clientSecret: z.string().trim().optional(),
	/** SAML: where the IdP's details come from. Only the UI reads it; nothing is stored. */
	idpSource: z.enum(SAML_IDP_SOURCES),
	/** SAML: the IdP's metadata URL, read once when given. Not stored. */
	idpMetadataUrl: z.string().trim().optional(),
	/** SAML: the IdP's entity id — never Alethia's SP entity id. */
	idpEntityId: z.string().trim().optional(),
	/** SAML: the IdP's single sign-on URL. */
	entryPoint: z.string().trim().optional(),
	/** SAML: the IdP's signing certificate (PEM or bare base64). */
	cert: z.string().trim().optional(),
	/** SAML edit: move a provider registered before #8363 to the standard SP entity id. */
	useStandardSpEntityId: z.boolean(),
	/** IdP claim (OIDC) or attribute (SAML) → user field. Empty strings are dropped before saving. */
	mappingEmail: z.string().trim().optional(),
	mappingName: z.string().trim().optional(),
});

export type SsoProviderInput = z.infer<typeof base>;

/** What the schema needs to know that the form does not hold. */
export interface SsoSchemaContext {
	/** The SP entity id the provider will have (or has), for the "that is ours" check. */
	spEntityId: (providerId: string) => string;
}

/** The message under an IdP entity id field that holds Alethia's own SP entity id. */
const IDP_ENTITY_IS_OURS = "That is Alethia's SP entity ID. Enter your IdP's own entity ID here.";

/** Builds the resolver schema; `create` additionally requires the protocol's secret. */
export function ssoProviderSchema(mode: "create" | "edit", context: SsoSchemaContext) {
	return base.superRefine((v, ctx) => {
		const httpsUrl = (s: string | undefined) => Boolean(s && /^https:\/\//.test(s));
		if (v.type === "oidc") {
			if (!httpsUrl(v.issuer)) {
				ctx.addIssue({ code: "custom", path: ["issuer"], message: "Must be an https:// issuer URL" });
			}
			if (!v.clientId) {
				ctx.addIssue({ code: "custom", path: ["clientId"], message: "Client ID is required" });
			}
			if (mode === "create" && !v.clientSecret) {
				ctx.addIssue({ code: "custom", path: ["clientSecret"], message: "Client secret is required" });
			}
			return;
		}
		if (!v.idpEntityId) {
			ctx.addIssue({
				code: "custom",
				path: ["idpEntityId"],
				message: "Enter your IdP's entity ID. Copy it from your IdP; it is not one of the values above.",
			});
		} else if (v.providerId && v.idpEntityId === context.spEntityId(v.providerId)) {
			ctx.addIssue({ code: "custom", path: ["idpEntityId"], message: IDP_ENTITY_IS_OURS });
		}
		if (!httpsUrl(v.entryPoint)) {
			ctx.addIssue({ code: "custom", path: ["entryPoint"], message: "Must be an https:// address." });
		}
		if (mode === "create" && !v.cert) {
			ctx.addIssue({ code: "custom", path: ["cert"], message: "Your IdP's signing certificate is required." });
		}
	});
}
