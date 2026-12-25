"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { unpricedSentence } from "@/lib/plan/cost-estimate";
import type { PlanCostUnpricedReason } from "@/types/jsonb.types";

/**
 * Why a plan has no cost, in one sentence, the same on the board's review and on the plan's job page
 * (one plan used to read "not priced because…" on one and nothing on the other, 2026-12-23). The
 * reason is the runner's (`execution_metadata.cost_estimate`, lib/plan/cost-estimate.ts); the pricing
 * key is named only to someone who runs the runner ({@link unpricedSentence}).
 */
export function PlanUnpriced({
	reason,
	selfHostedRunner,
}: {
	reason: PlanCostUnpricedReason | null;
	/** True when the org's own runner ran the plan; false for an Alethia-operated or unknown one. */
	selfHostedRunner: boolean;
}) {
	const t = useTranslations("jobs.planCost.notPricedBecause");
	return <>{t(unpricedSentence(reason, selfHostedRunner))}</>;
}
