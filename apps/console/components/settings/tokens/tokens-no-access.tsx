"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The service tokens page for a viewer without `org:manage_tokens` (design 2026-12-31, Δ6): who
// manages tokens, which permission it is, and who holds it by name. The route renders it on the first
// paint with the holders it read; the page renders it without names when a live read is refused.

import { EmptyState } from "@repo/ui/empty";
import { Lock } from "lucide-react";
import { useTranslations } from "next-intl";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";
import { useHolderPhrase } from "./token-holders";

/**
 * The no-access render — its own state, distinct from an empty list and from a failed read. It names
 * the permission the code checks and, when the viewer may see members, the people who hold it; it
 * never asks the viewer to find someone else to ask.
 */
export function TokensNoAccess({ holders = null }: { holders?: PermissionHolders | null }) {
	const t = useTranslations("settings.tokens");
	const phrase = useHolderPhrase(holders);
	return (
		<EmptyState
			className="border border-border"
			data-state="forbidden"
			icon={<Lock />}
			level={2}
			title={t("noAccessTitle")}
			description={
				phrase
					? `${t("noAccessDescription")} ${t("noAccessHolders", phrase)}`
					: t("noAccessDescription")
			}
		/>
	);
}
