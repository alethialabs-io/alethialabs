"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts hub's status and kind words in the interface language. `alerts-query.ts` keeps the
// English maps (the server-side facet builders and the tests read them); every client surface asks
// this hook instead, so a filter chip and the badge beside it say the same word in the same language.

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import type {
	ChannelStatusValue,
	PolicyKindValue,
	PolicyStatusValue,
} from "@/components/alerts/alerts-query";
import type { ChannelFormMessages } from "@/components/alerts/channel-form";
import type { PolicyFormMessages } from "@/components/alerts/policy-form";
import type { AlertDeliveryStatus } from "@/lib/db/schema/enums";

/** The hub's status and kind labels, one map per dimension. */
export interface AlertsLabels {
	channelStatus: Record<ChannelStatusValue, string>;
	policyStatus: Record<PolicyStatusValue, string>;
	policyKind: Record<PolicyKindValue, string>;
	deliveryStatus: Record<AlertDeliveryStatus, string>;
}

/** The hub's status and kind labels in the interface language. */
export function useAlertsLabels(): AlertsLabels {
	const t = useTranslations("alerts.status");
	return useMemo(
		() => ({
			channelStatus: { verified: t("verified"), unverified: t("unverified"), paused: t("paused") },
			policyStatus: { enabled: t("enabled"), off: t("off") },
			policyKind: { security: t("security"), operational: t("operational") },
			deliveryStatus: { pending: t("pending"), sent: t("sent"), failed: t("failed"), dead: t("dead") },
		}),
		[t],
	);
}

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
		}),
		[t],
	);
}

/** The policy form's validation messages in the interface language. */
export function usePolicyFormMessages(): PolicyFormMessages {
	const t = useTranslations("alerts.validation");
	return useMemo(
		() => ({ nameRequired: t("policyName"), eventRequired: t("event"), channelRequired: t("channel") }),
		[t],
	);
}
