// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connectors board's facets, as `ListToolbar` config (polish-wave spec §3, #7738): Status (the
// health buckets), Group (the seven presentation groups) and Vendor (the long vendor list, which
// `FacetFilter` gives a search box past eight options). Counts come from the UNFILTERED universe, so
// an option never vanishes as you select it. State lives in the page's URL-synced zustand store.

import type { ListToolbarFacet } from "@repo/ui/list-toolbar";
import { Activity, Building2, Layers } from "lucide-react";
import type { ConnectorFacetOption, ConnectorFacets, ConnectorFilters } from "@/components/connectors/connectors-query";
import type { useConnectorFilters } from "@/lib/stores/use-connector-filters";
import type { useTranslations } from "next-intl";
import type { ConnectorGroup } from "@/app/server/actions/connectors";
import { CONNECTOR_GROUP_VALUES, CONNECTOR_HEALTH_VALUES } from "@/components/connectors/connectors-query";

/** The connectors catalogue's translator, as the helpers below take it. */
export type ConnectorsT = ReturnType<typeof useTranslations<"connectors">>;

/** A health bucket's label in the interface language, or null for a value the catalogue does not name. */
export function connectorHealthLabel(t: ConnectorsT, value: string): string | null {
	const health = CONNECTOR_HEALTH_VALUES.find((h) => h === value);
	return health ? t(`health.${health}`) : null;
}

/** A group's label in the interface language, or null for a value the catalogue does not name. */
export function connectorGroupLabel(t: ConnectorsT, value: string): string | null {
	const group = CONNECTOR_GROUP_VALUES.find((g) => g === value);
	return group ? t(`groups.${group}.label`) : null;
}

/** A group section's heading, one-line description and docs-link name, in the interface language. */
export function connectorGroupCopy(
	t: ConnectorsT,
	group: ConnectorGroup,
): { label: string; description: string; learn: string } {
	return {
		label: t(`groups.${group}.label`),
		description: t(`groups.${group}.description`),
		learn: t(`groups.${group}.learn`),
	};
}

/** The store's setter: each facet writes its own key through it. */
type SetConnectorFilter = ReturnType<typeof useConnectorFilters.getState>["set"];

/** One server facet option as a `FacetFilter` option, its count in the trailing mono figure. */
function facetOption(option: ConnectorFacetOption): { value: string; label: string; count: number } {
	return { value: option.value, label: option.label, count: option.count };
}

/** The three facets of the connectors toolbar, in the row's order. */
export function connectorToolbarFacets(
	filters: ConnectorFilters,
	set: SetConnectorFilter,
	facets: ConnectorFacets,
	t: ConnectorsT,
): ListToolbarFacet[] {
	/** A server option with its label in the interface language, when the catalogue names its value. */
	const health = (option: ConnectorFacetOption) => ({
		...facetOption(option),
		label: connectorHealthLabel(t, option.value) ?? option.label,
	});
	const group = (option: ConnectorFacetOption) => ({
		...facetOption(option),
		label: connectorGroupLabel(t, option.value) ?? option.label,
	});
	return [
		{
			label: t("facets.status"),
			icon: Activity,
			options: facets.health.map(health),
			value: filters.health,
			onChange: (next) => set("health", next),
		},
		{
			label: t("facets.group"),
			icon: Layers,
			options: facets.groups.map(group),
			value: filters.groups,
			onChange: (next) => set("groups", next),
			searchPlaceholder: t("facets.searchGroups"),
			emptyText: t("facets.noGroups"),
		},
		{
			label: t("facets.vendor"),
			icon: Building2,
			options: facets.vendors.map(facetOption),
			value: filters.vendors,
			onChange: (next) => set("vendors", next),
			searchPlaceholder: t("facets.searchVendors"),
			emptyText: t("facets.noVendors"),
		},
	];
}

/** The status sentences `connectorState` speaks in, keyed by their catalogue key under `connectors.state`. */
const STATE_LABEL_KEY: ReadonlyMap<string, "connected" | "attention" | "disconnected" | "unavailable" | "comingSoon" | "notEnabled" | "needsReconnection" | "limited" | "verifyFailed" | "verifying" | "linkedNotInstalled" | "pendingOwner" | "suspended"> = new Map([
	["Connected", "connected"],
	["Needs attention", "attention"],
	["Not connected", "disconnected"],
	["Unavailable here", "unavailable"],
	["Coming soon", "comingSoon"],
	["Not enabled on this instance", "notEnabled"],
	["Needs reconnection", "needsReconnection"],
	["Limited permissions", "limited"],
	["Verification failed", "verifyFailed"],
	["Verifying…", "verifying"],
	["Account linked · App not installed", "linkedNotInstalled"],
	["Waiting for a GitHub owner", "pendingOwner"],
	["Suspended on GitHub", "suspended"],
]);

/**
 * A connector's status line in the interface language. `connectorState` stays English (the status
 * ladder the tests and the facet share); a sentence it does not name is shown as given.
 */
export function connectorStateLabel(t: ConnectorsT, label: string): string {
	const key = STATE_LABEL_KEY.get(label);
	return key ? t(`state.${key}`) : label;
}
