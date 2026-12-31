"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The clusters list — the console filter standard: a filter store mirrored into the URL,
// server-side filtering and facet counts (`clusters.page`), the normalized query as the TanStack
// key, and the previous rows kept and dimmed while the next answer loads. One row per cluster under
// management (lib/queries/usage-counts.ts — the definition the Usage page counts), pending and
// failed ones included, each shown as such. A row opens its record, which is its own page
// (`/{org}/~/clusters/<id>`, clusters design 2026-12-29) — no drawer.
//
// Paged by the list standard's keyset contract (LST-3 #7485): `useKeysetList` + `<DataTable
// keyset>` and its `ListFooter`, one server page at a time, and no count.
//
// LIVE, with no poll: a cluster that changes is a `clusters` hint, and its environment's lifecycle
// and data services are `environments` hints; both invalidate every `clusters.*` key — a prefix of
// this list's infinite key (lib/query/topics.ts) — so the loaded pages are re-read from page one.

import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { cn } from "@repo/ui/utils";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { buildClusterColumns, type ClusterRow, clusterRows } from "@/components/clusters/cluster-columns";
import { ClustersFirstRunRegion } from "@/components/clusters/clusters-first-run";
import { clusterToolbarFacets } from "@/components/clusters/clusters-facets";
import { DEFAULT_CLUSTER_FILTERS, normalizeClustersQuery } from "@/components/clusters/clusters-query";
import { CLUSTERS_REGION, ClustersSkeleton } from "@/components/clusters/clusters-skeleton";
import { DataTable } from "@/components/data-table";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { clusterHref } from "@/lib/routing";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useClustersFilters } from "@/lib/stores/use-clusters-filters";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";

/**
 * The clusters list for the organization, or — given `projectId` — for one project. The project is
 * the route's SCOPE: it is in the read's input (so the rows and the facets are the project's own),
 * never in the filter store or the query string, and the Project column is dropped.
 *
 * Six distinct renders, so nothing reads as something it is not (RUBRIC B3/B4): pending is the
 * skeleton, a refusal says the viewer lacks access, a failure says it failed and offers a retry, no
 * clusters in scope is the path to a first cluster (components/clusters/clusters-first-run.tsx), clusters the filters exclude is "no
 * match" with a way back, and clusters are the table. A refresh that fails after data arrived keeps
 * the rows under the table's own notice; a later page that fails keeps them above the footer's retry.
 */
export function ClustersClient({ projectId }: { projectId?: string }) {
	const orgSlug = useActiveOrgSlug();
	const t = useTranslations("environments.clusters");
	const tAll = useTranslations("environments");
	const router = useRouter();

	const filters = useClustersFilters((s) => s.filters);
	const set = useClustersFilters((s) => s.set);
	const reset = useClustersFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	const urlRead = useFilterUrlSync(useClustersFilters, DEFAULT_CLUSTER_FILTERS);
	// Only TYPING waits: a search the link carried lands in the key at once (`urlRead`).
	const debouncedSearch = useDebouncedValue(filters.search, 250, { urlRead });
	const query = useMemo(
		() => normalizeClustersQuery(filters, debouncedSearch, projectId),
		[filters, debouncedSearch, projectId],
	);
	const list = useKeysetList(orpc.clusters.page, query);

	const rows = useMemo(() => clusterRows(list.rows.map((row) => row.cluster)), [list.rows]);
	// The table renders the loaded rows with their posture; the paging state is the list's own.
	const table = useMemo(() => ({ ...list, rows }), [list, rows]);
	/** Opens a row's record: the cluster's own page. */
	const open = (row: ClusterRow) => router.push(clusterHref(orgSlug, row.id));
	// Built once per route, so a cell keeps its identity (and its focus) while the page re-renders.
	const columns = useMemo(() => buildClusterColumns({ showProject: !projectId, orgSlug }), [projectId, orgSlug]);

	if (list.query.data === undefined) {
		const refusal = list.query.isError ? readRefusalOf(list.query.error) : null;
		if (refusal) {
			// An expected refusal, not a failure: retrying will not change it, so there is no button.
			return <RegionRefusal refusal={refusal} subject={t("refusalSubject")} className={CLUSTERS_REGION} />;
		}
		if (list.query.isError) {
			return (
				<RegionError
					className={CLUSTERS_REGION}
					title={t("failedTitle")}
					description={t("failedDescription")}
					onRetry={() => void list.query.refetch()}
				/>
			);
		}
		return <ClustersSkeleton showProject={!projectId} />;
	}

	const facets = list.facets ?? undefined;
	if (list.universeEmpty === true) {
		// Nothing in scope at all — onboarding, never "no match": the path to a first cluster from
		// where the org (or this project) stands, read from the setup guide's server facts.
		return <ClustersFirstRunRegion orgSlug={orgSlug} projectId={projectId} />;
	}

	// BUSY while what the table shows may not answer the URL and the bar: before the link has been
	// read into the store, while the rows are the previous query's, and while a typed search is still
	// inside its debounce.
	const busy = !urlRead || list.isPlaceholderData || filters.search !== debouncedSearch;

	return (
		<div className="space-y-6" aria-busy={busy}>
			{/* One row: search, facets, Reset · N. No count, no description (polish-wave spec §3). */}
			<ListToolbar
				search={{
					value: filters.search,
					onChange: (value) => set("search", value),
					placeholder: t("searchPlaceholder"),
					ariaLabel: t("searchLabel"),
					inputRef,
					shortcut,
				}}
				facets={clusterToolbarFacets(filters, set, facets, tAll)}
				reset={{ count: countActiveFilters(filters, DEFAULT_CLUSTER_FILTERS), onReset: reset }}
			/>
			{rows.length === 0 ? (
				<FilterEmpty className="min-h-[40vh]" noun={t("noun")} onClear={reset} />
			) : (
				<div className={cn("transition-opacity", list.isPlaceholderData && "opacity-60")}>
					<DataTable columns={columns} keyset={table} onRowClick={open} />
				</div>
			)}
		</div>
	);
}
