// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No "use client": the route renders it on the server when the viewer lacks `org:manage_tokens`, and
// the page renders it when a live read is refused.

import { EmptyState } from "@repo/ui/empty";
import { ShieldOff } from "lucide-react";
import { useTranslations } from "next-intl";

/**
 * The service tokens page for a viewer without `org:manage_tokens` — its own render, distinct from an
 * empty list and from a failed read. Who holds the permission is the org's roles' answer; the page
 * says which permission it is, never asks who may.
 */
export function TokensNoAccess() {
	const t = useTranslations("settings.tokens");
	return (
		<EmptyState
			className="border border-border bg-surface-sunken"
			data-state="forbidden"
			icon={<ShieldOff />}
			level={2}
			title={t("noAccessTitle")}
			description={t("noAccessDescription")}
		/>
	);
}
