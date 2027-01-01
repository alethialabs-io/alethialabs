"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO CAN CHANGE WHAT, SAID ONCE AND BY NAME (org settings design 2026-12-31, Δ3; shared rule S6). The
// page holds two kinds of setting:
//
//   · owner-only — sign-in requirements and enforcement (an ACTIVE owner, `canEdit` / `canManage` on
//     their reads);
//   · Manage members — identity providers, group mapping and SCIM (`member:manage_members`).
//
// It used to say so per section, in three wordings ("Only an owner…", "Owners decide this setting.",
// "Only owners and admins change this."), naming nobody. Now one notice under the page description
// says which of the page's settings the viewer cannot change and who can, and the sections show values
// with no buttons. The names come from the SSO bootstrap, read on the server (`readSsoBootstrap`): the
// owners, and the holders of `member:manage_members` as the PDP answers per member — so the server's
// render and the browser's say the same thing. An owner who manages members sees no notice.

import { Notice } from "@repo/ui/notice";
import { useTranslations } from "next-intl";
import type { SsoBootstrap } from "@/app/server/actions/sso";
import { useHolderPhrase } from "@/components/settings/tokens/token-holders";

/** Which owner-only settings the page shows. */
export type OwnerScope = "both" | "requirements" | "enforcement";

/** Which Manage members settings the page shows. */
export type ManageScope = "all" | "scim";

/** The props of {@link SsoAccessNotice}. */
export interface SsoAccessNoticeProps {
	bootstrap: Pick<SsoBootstrap, "canManage" | "viewerIsOwner" | "owners" | "managers">;
	/** The owner-only settings on this page, or null when it shows none. */
	ownerScope: OwnerScope | null;
	/** The Manage members settings on this page, or null when it shows none. */
	manageScope: ManageScope | null;
}

/**
 * The page's one read-only notice: nothing for a viewer who can change everything on the page; for an
 * admin, which settings are owner-only and which owners can change them; for anyone without Manage
 * members, that they can see but not change, then who holds each permission.
 */
export function SsoAccessNotice({ bootstrap, ownerScope, manageScope }: SsoAccessNoticeProps) {
	const t = useTranslations("access.ssoPage.notice");
	const owners = useHolderPhrase(bootstrap.owners);
	const managers = useHolderPhrase(bootstrap.managers);
	const ownerPart = ownerScope !== null && !bootstrap.viewerIsOwner;
	const managePart = manageScope !== null && !bootstrap.canManage;
	if (!ownerPart && !managePart) return null;

	if (!managePart && ownerScope !== null) {
		// An admin: they manage members, so only the owner-only settings are out of reach.
		return (
			<div data-slot="sso-access-notice">
				<Notice tone="info">
					<span className="font-medium text-text-primary">{t("ownerOnly", { scope: ownerScope })}</span>
					{owners ? ` ${t("ownersCan", { scope: ownerScope, ...owners })}` : null}
				</Notice>
			</div>
		);
	}

	return (
		<div data-slot="sso-access-notice">
			<Notice tone="info">
			<span className="font-medium text-text-primary">{t("readOnly")}</span>{" "}
			{manageScope !== null
				? managers
					? t("manageNamed", { scope: manageScope, ...managers })
					: t("manageUnnamed", { scope: manageScope })
				: null}
			{ownerPart && ownerScope !== null
				? ` ${owners ? t("ownersTail", { scope: ownerScope, ...owners }) : t("ownerOnly", { scope: ownerScope })}`
				: null}
			</Notice>
		</div>
	);
}
