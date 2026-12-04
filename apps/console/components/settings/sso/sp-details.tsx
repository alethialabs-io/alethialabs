"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Alethia's details for your IdP" (#8363): the values an identity provider's admin copies from
// Alethia into the SAML or OIDC app they create. Read-only, each with Copy, each hint naming what
// the big IdPs call the field. The provider sheet shows them before saving; the settings page shows
// them for a stored provider. One component, so the two cannot word the same value differently.

import { CopyButton } from "@repo/ui/copy-button";
import { oidcRedirectUri, samlSpUrls } from "@/lib/sso/sp-urls";

/** What each IdP calls the value, shown under its label. */
const SP_HINTS = {
	acsUrl: "Okta: Single sign-on URL · Entra: Reply URL · Google: ACS URL",
	spEntityId: "Okta: Audience URI (SP Entity ID) · Entra: Identifier (Entity ID)",
	metadataUrl: "For an IdP that can read our metadata instead of the two values above",
	redirectUri: "Okta: Sign-in redirect URIs · Entra: Redirect URI (Web) · Auth0: Allowed Callback URLs",
} as const;

/** Where a provider id goes in a URL shown before one is typed. */
const ID_SLOT = "‹provider id›";

/** A URL built for `providerId`, or, with none typed yet, the same URL with a visible slot for it. */
function withId(providerId: string, build: (id: string) => string): { value: string; complete: boolean } {
	if (providerId) return { value: build(providerId), complete: true };
	return { value: build("__provider_id__").replace("__provider_id__", ID_SLOT), complete: false };
}

/**
 * One value to copy. An incomplete one (no provider id typed yet) shows where the id will go and
 * offers nothing to copy.
 */
export function CopyRow({
	label,
	hint,
	value,
	complete = true,
	badge,
}: {
	label: string;
	hint?: string;
	value: string;
	/** False while the value still has a slot for the provider id: nothing to copy yet. */
	complete?: boolean;
	/** A short qualifier beside the label, e.g. "stored". */
	badge?: string;
}) {
	return (
		<div className="flex items-start justify-between gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
			<div className="min-w-0 space-y-0.5">
				<div className="flex items-center gap-2 text-ui-sm text-text-secondary">
					{label}
					{badge && (
						<span className="rounded border border-border px-1 font-mono text-ui-3xs uppercase text-text-tertiary">
							{badge}
						</span>
					)}
				</div>
				{hint && <p className="text-ui-xs text-text-tertiary">{hint}</p>}
				<p className="break-all font-mono text-ui-xs text-text-primary">{value}</p>
			</div>
			{complete && <CopyButton text={value} className="mt-0.5 shrink-0" />}
		</div>
	);
}

/**
 * A SAML provider's SP values. `spEntityId` is the provider's own — the stored one for a provider
 * registered before #8363, Alethia's standard one otherwise.
 */
export function SamlSpRows({
	origin,
	providerId,
	spEntityId,
	spEntityIdBadge,
	showMetadataUrl = true,
}: {
	origin: string;
	/** The provider id, or "" when none is typed yet. */
	providerId: string;
	/** The SP entity id, or null for a new provider (it is the SP metadata URL). */
	spEntityId: string | null;
	spEntityIdBadge?: string;
	showMetadataUrl?: boolean;
}) {
	const acs = withId(providerId, (id) => samlSpUrls(origin, id).acsUrl);
	const metadata = withId(providerId, (id) => samlSpUrls(origin, id).metadataUrl);
	const entity = spEntityId ? { value: spEntityId, complete: true } : metadata;
	return (
		<>
			<CopyRow label="ACS URL" hint={SP_HINTS.acsUrl} {...acs} />
			<CopyRow label="SP entity ID" hint={SP_HINTS.spEntityId} {...entity} badge={spEntityIdBadge} />
			{showMetadataUrl && <CopyRow label="SP metadata URL" hint={SP_HINTS.metadataUrl} {...metadata} />}
		</>
	);
}

/** An OIDC provider's one value: the redirect URI its IdP must allow. */
export function OidcSpRows({ origin, providerId }: { origin: string; providerId: string }) {
	return (
		<CopyRow label="Redirect URI" hint={SP_HINTS.redirectUri} {...withId(providerId, (id) => oidcRedirectUri(origin, id))} />
	);
}
