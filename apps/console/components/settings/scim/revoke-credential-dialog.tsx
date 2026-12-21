"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Revoking a SCIM credential (EDN-E7-UI, #8652; design board 8; destructive-actions.yaml
// `scim.credential.revoke`): a yes/no question (`ConfirmAction level="confirm"`), because it cannot be
// taken back and the identity provider loses it at once, as a bearer token and through OAuth. When it
// is the connection's ONLY live credential the question says so: provisioning stops, and signing in
// with SSO still adds nobody while the connection exists.
//
// Works without the entitlement (Q20): a lapsed organization can still shut off what it set up.

import { formatRelative } from "@repo/format";
import { createTranslator, useLocale, useTranslations } from "next-intl";
import { revokeScimCredential } from "@/app/server/actions/scim";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import { ACCESS_MESSAGES } from "@/i18n/messages/access";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ScimCredentialRow } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";

/** The credential being revoked, and what the question needs to know about its connection. */
export interface RevokeTarget {
	connectionId: string;
	/** How the question names the connection. */
	label: string;
	credential: ScimCredentialRow;
	/** Whether it is the connection's only live credential. */
	onlyLive: boolean;
}

/** What revoking does, as the question lists it. */
export function revokeConsequences(target: RevokeTarget, locale: Locale = "en"): string[] {
	const t = createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim.revoke" });
	const name = target.label;
	if (target.onlyLive) {
		return [t("onlyLive", { name }), t("replaceFirst"), t("final")];
	}
	return [t("noLongerUse", { name }), t("keeps", { name }), t("final")];
}

/** The revoke confirmation; closed while `target` is null. */
export function RevokeCredentialDialog({ target, onClose }: { target: RevokeTarget | null; onClose: () => void }) {
	const t = useTranslations("access.scim.revoke");
	const locale = useLocale();
	const revoke = useActionMutation(revokeScimCredential, {
		invalidates: [orpc.scim.key()],
		successMessage: t("success"),
	});
	const used = target?.credential.lastUsedAt
		? t("lastUsed", { when: formatRelative(target.credential.lastUsedAt, undefined, dateLocaleFor(locale)) })
		: t("neverUsed");
	return (
		<ConfirmAction<{ connectionId: string; credentialId: string }>
			open={target !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={t("title")}
			description={target ? `${target.credential.credentialId} · ${used}` : ""}
			confirmLabel={t("confirm")}
			pendingLabel={t("pending")}
			severity={{ level: "confirm" }}
			gateLabel={t("gate")}
			gate={
				target ? (
					<ul className="list-disc space-y-1 pl-5 text-ui-sm text-text-secondary">
						{revokeConsequences(target, locale).map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				) : undefined
			}
			mutation={revoke}
			variables={target ? { connectionId: target.connectionId, credentialId: target.credential.credentialId } : null}
		/>
	);
}
