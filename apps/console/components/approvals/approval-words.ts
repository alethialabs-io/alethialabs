"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals vocabulary in the interface language. `approval-vocabulary.ts` keeps the English
// words (its helpers default to them, and the server-side facet builders read them); every client
// surface hands this hook's words to those helpers, so a badge, a facet and a sentence agree.

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import type { ApprovalWords } from "@/components/approvals/approval-vocabulary";

/** The approvals vocabulary in the interface language. */
export function useApprovalWords(): ApprovalWords {
	const t = useTranslations("approvals.words");
	return useMemo(
		() => ({
			operation: {
				deploy: t("operation.deploy"),
				destroy: t("operation.destroy"),
				release: t("operation.release"),
				delete_project: t("operation.delete_project"),
			},
			credential: {
				session: t("credential.session"),
				cli_session: t("credential.cli_session"),
				agent_oauth: t("credential.agent_oauth"),
				agent_in_app: t("credential.agent_in_app"),
				service_token: t("credential.service_token"),
			},
			secondPerson: t("secondPerson"),
		}),
		[t],
	);
}
