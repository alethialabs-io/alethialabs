// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Environments list's facets, as `ListToolbar` config (polish-wave spec §3, #7738): Stage and
// Status. They render the selections; the SERVER decides what they select
// (lib/queries/environments.ts), and every count here was tallied over every environment of the
// project.

import type { ListToolbarFacet } from "@repo/ui/list-toolbar";
import type { useTranslations } from "next-intl";
import { Activity, Layers } from "lucide-react";
import { envLifecycleKey, namedStage } from "@/components/environments/environment-status";
import type { EnvironmentPageFilters } from "@/components/environments/environments-query";
import type { EnvironmentFacetSet } from "@/lib/queries/environments";
import type { useEnvironmentsFilters } from "@/lib/stores/use-environments-filters";

/** The store's setter: each facet writes its own key through it. */
type SetEnvironmentFilter = ReturnType<typeof useEnvironmentsFilters.getState>["set"];

/** The environments catalogue's translator. */
export type EnvironmentsT = ReturnType<typeof useTranslations<"environments">>;

/** A lifecycle status's label, as its badge words it, in the interface language. */
export function envStatusLabel(t: EnvironmentsT, status: string): string {
	return t(`lifecycle.${envLifecycleKey(status)}`);
}

/** A stage's label in the interface language, or the stage itself when it is not one of the three. */
export function envStageLabel(t: EnvironmentsT, stage: string): string {
	const named = namedStage(stage);
	return named ? t(`stages.${named}`) : stage;
}

/**
 * The two facets of the Environments toolbar. `facets` is undefined until the first answer; the
 * facets then show with no options, and a value the link carried still reads by its label.
 */
export function environmentToolbarFacets(
	filters: EnvironmentPageFilters,
	set: SetEnvironmentFilter,
	facets: EnvironmentFacetSet | undefined,
	t: EnvironmentsT,
): ListToolbarFacet[] {
	const statusLabel = (status: string) => envStatusLabel(t, status);
	const stageLabel = (stage: string) => envStageLabel(t, stage);
	return [
		{
			label: t("facets.stage"),
			icon: Layers,
			options: (facets?.stages ?? []).map((option) => ({
				value: option.value,
				label: stageLabel(option.value),
				count: option.count,
			})),
			value: filters.stages,
			onChange: (next) => set("stages", next),
			formatValue: stageLabel,
		},
		{
			label: t("facets.status"),
			icon: Activity,
			options: (facets?.statuses ?? []).map((option) => ({
				value: option.value,
				label: statusLabel(option.value),
				count: option.count,
			})),
			value: filters.statuses,
			onChange: (next) => set("statuses", next),
			formatValue: statusLabel,
		},
	];
}
