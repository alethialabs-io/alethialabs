"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHERE THE IDENTITY PROVIDER'S HAND SHOWS on Teams and Members (EDN-E6-UI, #8651 Q3; design
// artboards team-managed, member-managed): one mark for a team linked to an identity-provider group,
// the same on the Teams row, in the Manage team dialog and on a member's team chip. A StatusBadge with
// the ringed dot — "managed", neither on nor off — never a colour.

import { StatusBadge } from "@repo/ui/status-badge";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { GROUP_MAPPING_ANCHOR, MANAGED_BY_IDP } from "@/components/settings/sso-group-mapping/group-mapping-copy";
import type { TeamManagedBy } from "@/lib/queries/idp-managed";

/** The "Managed by IdP" mark. */
export function IdpManagedBadge({ title }: { title?: string }) {
	return <StatusBadge status="managed" tier="idle" label={MANAGED_BY_IDP} title={title} />;
}

/** The line under a linked team's name: which group it follows, linking to where the link is managed. */
export function IdpManagedLine({ managedBy, orgSlug }: { managedBy: TeamManagedBy; orgSlug: string | null }) {
	const t = useTranslations("settings.teams");
	const group = managedBy.group ?? t("deletedScimGroup");
	return (
		<span className="block truncate text-ui-xs text-text-secondary">
			{t("follows", { group })}
			{managedBy.providerId ? ` (${managedBy.providerId})` : null}
			{orgSlug ? (
				<>
					{" · "}
					<Link
						href={`/${orgSlug}/~/settings/sso#${GROUP_MAPPING_ANCHOR}`}
						className="underline underline-offset-2 hover:text-text-primary"
					>
						{t("groupMapping")}
					</Link>
				</>
			) : null}
		</span>
	);
}
