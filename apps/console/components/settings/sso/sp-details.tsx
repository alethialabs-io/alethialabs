"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Alethia's details for your IdP" (#8363): the values an identity provider's admin copies from
// Alethia into the SAML or OIDC app they create. Read-only, each with Copy, each hint naming what
// the big IdPs call the field. The provider modal shows them before saving and for a stored provider.
// One component, so no two places word the same value differently.

import { useTranslations } from "next-intl";
import { CopyButton } from "@repo/ui/copy-button";
import { oidcRedirectUri, samlSpUrls } from "@/lib/sso/sp-urls";

/** A URL built for `providerId`, or, with none typed yet, the same URL with a visible slot for it. */
function withId(
	providerId: string,
	slot: string,
	build: (id: string) => string,
): { value: string; complete: boolean } {
	if (providerId) return { value: build(providerId), complete: true };
	return { value: build("__provider_id__").replace("__provider_id__", slot), complete: false };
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
}: {
	origin: string;
	/** The provider id, or "" when none is typed yet. */
	providerId: string;
	/** The SP entity id, or null for a new provider (it is the SP metadata URL). */
	spEntityId: string | null;
	spEntityIdBadge?: string;
}) {
	const t = useTranslations("access.sso.sp");
	const slot = t("idSlot");
	const acs = withId(providerId, slot, (id) => samlSpUrls(origin, id).acsUrl);
	const metadata = withId(providerId, slot, (id) => samlSpUrls(origin, id).metadataUrl);
	const entity = spEntityId ? { value: spEntityId, complete: true } : metadata;
	// A VALUE IS SHOWN ONCE (org settings design 2026-12-30, Δ3). Alethia's SP entity id IS its
	// metadata URL, so for every provider but one registered before #8363 the two rows were one URL
	// twice; the entity row's hint now says it doubles as the metadata URL. A provider whose stored
	// entity id differs keeps both rows, because they are two values.
	const same = entity.value === metadata.value;
	return (
		<>
			<CopyRow label={t("acsUrl")} hint={t("acsHint")} {...acs} />
			<CopyRow
				label={t("spEntityId")}
				hint={same ? t("spEntityIdIsMetadataHint") : t("spEntityIdHint")}
				{...entity}
				badge={spEntityIdBadge}
			/>
			{same ? null : <CopyRow label={t("spMetadataUrl")} hint={t("metadataUrlHint")} {...metadata} />}
		</>
	);
}

/** An OIDC provider's one value: the redirect URI its IdP must allow. */
export function OidcSpRows({ origin, providerId }: { origin: string; providerId: string }) {
	const t = useTranslations("access.sso.sp");
	return (
		<CopyRow
			label={t("redirectUri")}
			hint={t("redirectUriHint")}
			{...withId(providerId, t("idSlot"), (id) => oidcRedirectUri(origin, id))}
		/>
	);
}
