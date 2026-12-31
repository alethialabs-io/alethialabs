"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Revoking a service token: a yes/no question (`ConfirmAction level="confirm"`), because it cannot be
// taken back and a pipeline using the token stops at once. The row stays in the list, Revoked, for
// its audit trail.

import { useTranslations } from "next-intl";
import { revokeConsoleServiceToken } from "@/app/server/actions/agents/service-tokens";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ServiceTokenListItem } from "@/lib/queries/service-tokens";
import { SERVICE_TOKEN_READS } from "./token-reads";

/** The revoke confirmation for `token`; closed while it is null. */
export function RevokeTokenDialog({ token, onClose }: { token: ServiceTokenListItem | null; onClose: () => void }) {
	const t = useTranslations("settings.tokens");
	const revoke = useActionMutation(revokeConsoleServiceToken, {
		invalidates: SERVICE_TOKEN_READS,
		outcome: { on: "screen" },
	});
	return (
		<ConfirmAction
			open={token !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={token ? t("revokeTitle", { name: token.name }) : t("revokeTitleFallback")}
			description={token ? t("revokeDescription", { name: token.name }) : t("revokeDescriptionFallback")}
			confirmLabel={t("revokeConfirm")}
			pendingLabel={t("revoking")}
			severity={{ level: "confirm" }}
			mutation={revoke}
			variables={token ? { tokenId: token.id } : null}
		/>
	);
}
