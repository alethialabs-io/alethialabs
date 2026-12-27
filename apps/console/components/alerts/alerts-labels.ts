"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's form messages in the interface language: the destination form's validation
// words, which `channel-form.ts` takes as plain strings so it stays React- and i18n-free.

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import type { ChannelFormMessages } from "@/components/alerts/channel-form";

/** The channel form's validation messages in the interface language. */
export function useChannelFormMessages(): ChannelFormMessages {
	const t = useTranslations("alerts.validation");
	return useMemo(
		() => ({
			nameRequired: t("channelName"),
			recipientRequired: t("recipient"),
			routingKeyRequired: t("routingKey"),
			urlRequired: t("urlRequired"),
			urlInvalid: t("urlInvalid"),
			sourceRequired: t("sourceRequired"),
			sourceInvalid: t("sourceInvalid"),
			tokenRequired: t("tokenRequired"),
		}),
		[t],
	);
}


/** The `alerts.open.resolvedReason` key that says why an alert resolved; a reason it does not know reads as on its own. */
export function resolvedReasonKey(reason: string | null): "auto" | "person" | "rule" | "expired" {
	if (reason === "person" || reason === "expired") return reason;
	return reason === "rule_changed" ? "rule" : "auto";
}
