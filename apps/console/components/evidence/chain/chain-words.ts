"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The sentences the chain and the Receipt window share: a plan's counts, and who approved an apply.
// One place, so the step and the receipt's "What ran" / "Approved" rows cannot say it two ways.

import { useTranslations } from "next-intl";
import type { PlanCounts } from "@/lib/queries/approvals";
import type { EvidenceApproval } from "@/lib/queries/evidence";

/** A plan's counts in words ("2 created, 3 changed"), or "no changes". */
export function useCountsText(): (counts: PlanCounts) => string {
	const t = useTranslations("evidence.chain.counts");
	return (c) => {
		const parts = [
			c.create > 0 ? t("create", { count: c.create }) : null,
			c.update > 0 ? t("update", { count: c.update }) : null,
			c.replace > 0 ? t("replace", { count: c.replace }) : null,
			c.delete > 0 ? t("delete", { count: c.delete }) : null,
		].filter((p): p is string => p !== null);
		return parts.length > 0 ? parts.join(", ") : t("none");
	};
}

/** Who asked for an approved apply, in the words the Approved step uses. */
export function useApprovedText(): (a: EvidenceApproval) => string {
	const t = useTranslations("evidence.chain");
	return (a) => {
		const approver = a.approvedBy ?? t("someone");
		const requester = a.requestedBy ?? null;
		const client = a.via === "agent" || a.via === "token" ? (a.client ?? null) : a.via === "cli" ? t("theCli") : null;
		if (!requester) return t("approvedBy", { name: approver });
		return client
			? t("approvedRequestThrough", { approver, requester, client })
			: t("approvedRequest", { approver, requester });
	};
}
