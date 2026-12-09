// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The clusters list's facets, as `ListToolbar` config (polish-wave spec §3, #7738): Cloud, Status
// and Region. It renders the selections and nothing else: the SERVER decides what they select
// (lib/queries/clusters.ts), and every count here was tallied over the scope's unfiltered clusters.

import type { ListToolbarFacet } from "@repo/ui/list-toolbar";
import type { EnvironmentsT } from "@/components/environments/environments-facets";
import { Activity, Cloud, Globe } from "lucide-react";
import { providerName } from "@/components/clusters/cloud-label";
import {
	CLUSTER_STATUS_KEYS,
	type ClusterStatusKey,
	type ComponentHealth,
	type PostureWord,
} from "@/components/clusters/cluster-posture";
import type { ClusterPageFilters } from "@/components/clusters/clusters-query";
import { type ClusterFacetSet, UNKNOWN_CLOUD } from "@/lib/queries/clusters";
import type { useClustersFilters } from "@/lib/stores/use-clusters-filters";

/** The store's setter: each facet writes its own key through it. */
type SetClusterFilter = ReturnType<typeof useClustersFilters.getState>["set"];

/**
 * What each filter status is called. A function over `ClusterStatusKey`, not a table keyed on
 * status words: what a status LOOKS like is `@repo/ui/status-badge`'s to say, and this only names
 * four groups of them for the toolbar.
 */
function clusterStatusLabel(t: EnvironmentsT, key: ClusterStatusKey): string {
	return t(`clusters.status.${key}`);
}

/** Narrows a facet value to one of the four statuses the toolbar labels. */
/** A posture word in the interface language. */
export function postureWordText(t: EnvironmentsT, word: PostureWord): string {
	if (word.key === null) return word.text;
	if (word.key === "failedCount") return t("clusters.posture.failedCount", { count: word.count });
	return t(`clusters.posture.${word.key}`);
}

/** "3 / 4 healthy" — a cluster's component health, in the interface language. */
export function healthDetail(t: EnvironmentsT, health: ComponentHealth): string {
	return t("clusters.healthyOf", { healthy: health.healthy, total: health.total });
}

function isStatusKey(value: string): value is ClusterStatusKey {
	return CLUSTER_STATUS_KEYS.some((key) => key === value);
}

/** The label of a status value, or the raw value for one the toolbar does not name. */
function statusOptionLabel(t: EnvironmentsT, value: string): string {
	return isStatusKey(value) ? clusterStatusLabel(t, value) : value;
}

/** The label of a cloud-facet value: the provider's short name, or the bucket for an unknown one. */
function cloudOptionLabel(t: EnvironmentsT, value: string): string {
	return value === UNKNOWN_CLOUD ? t("clusters.noCloudAccount") : providerName(value);
}

/**
 * The three facets of the clusters toolbar. `facets` is undefined until the first answer; the
 * facets then show with no options, and a value the link carried still reads by its label.
 */
export function clusterToolbarFacets(
	filters: ClusterPageFilters,
	set: SetClusterFilter,
	facets: ClusterFacetSet | undefined,
	t: EnvironmentsT,
): ListToolbarFacet[] {
	const cloudLabel = (value: string) => cloudOptionLabel(t, value);
	const statusLabel = (value: string) => statusOptionLabel(t, value);
	return [
		{
			label: t("clusters.facets.cloud"),
			icon: Cloud,
			options: (facets?.clouds ?? []).map((option) => ({
				value: option.value,
				label: cloudLabel(option.value),
				count: option.count,
			})),
			value: filters.clouds,
			onChange: (next) => set("clouds", next),
			formatValue: cloudLabel,
		},
		{
			label: t("clusters.facets.status"),
			icon: Activity,
			options: (facets?.statuses ?? [])
				.filter((option) => isStatusKey(option.value))
				.map((option) => ({ value: option.value, label: statusLabel(option.value), count: option.count })),
			value: filters.statuses,
			onChange: (next) => set("statuses", next),
			formatValue: statusLabel,
		},
		{
			label: t("clusters.facets.region"),
			icon: Globe,
			options: (facets?.regions ?? []).map((option) => ({
				value: option.value,
				label: option.value,
				count: option.count,
			})),
			value: filters.regions,
			onChange: (next) => set("regions", next),
		},
	];
}
