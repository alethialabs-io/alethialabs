"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence surface — the org-wide "keep proving it" roll-up, and the reference
// implementation of the console filter standard: a URL-synced zustand filter store
// feeds a filter-in-key TanStack query (server-side filtering), the table dims while
// a refetch is in flight. No result count beside the Environments heading: the console carries no
// list counts (#7481; the status facet's option counts are where the numbers live). The posture table
// pages on the console list standard (#7755): `useKeysetList` walks the server's pages of PROJECT
// GROUPS, ordered worst-first over the whole filtered roll-up before the cut (lib/queries/
// evidence-posture.ts), and `ListFooter` pulls the next one. The recorded-waivers panel below it is a
// list of its own, read page by page too (evidence-waivers.tsx). Read-only: the data is produced by
// the PLAN/DEPLOY + drift jobs.
//
// FOUR RENDERS, NEVER CONFUSED (#6126): the rows (or onboarding / no-match when there are none);
// the skeleton while the read has not answered; the refusal when the read router said FORBIDDEN;
// and the region error, with a retry, when the read failed. The first paint is the route's
// prefetched data, so the skeleton only shows when that prefetch did not land. A refresh that fails
// behind rows keeps the rows and says they may be out of date.

import { ORPCError } from "@orpc/client";
import { useParams, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { ListFooter } from "@/components/list/list-footer";
import { StaleRefreshNotice } from "@/components/list/stale-refresh-notice";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { SectionHeading } from "@repo/ui/section-heading";
import { RegionError } from "@repo/ui/region-error";
import { DEFAULT_EVIDENCE_FILTERS } from "@/components/evidence/evidence-query";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import type { EvidenceWaiver } from "@/lib/queries/evidence";
import type { EvidenceGroupRow } from "@/lib/queries/evidence-posture";
import { useEvidenceQuery } from "@/lib/query/use-evidence-query";
import {
	hrefWithParamPatch,
	type ParamPatch,
	selectionFromUrl,
	selectionPatch,
} from "@/lib/query/view-url-params";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useEvidenceFilters } from "@/lib/stores/use-evidence-filters";
import { EvidenceDrawer } from "./drawer/evidence-drawer";
import type { EvidenceEnvRow } from "./evidence-derive";
import { EVIDENCE_EMPTY_CARD, EvidenceForbidden, EvidenceOnboarding } from "./evidence-empty";
import { EvidenceFunnel } from "./evidence-funnel";
import { EvidenceSkeleton } from "./evidence-skeleton";
import { EvidenceTable } from "./evidence-table";
import { EvidenceWaivers } from "./evidence-waivers";
import { downloadReceipt } from "./receipt-download";

/** The URL param holding the open drawer's tab (R6 C-32). */
const EVIDENCE_TAB_PARAM = "tab";

/** The drawer's tabs, in order; anything else in the URL falls back to the row's default. */
const DRAWER_TABS = ["report", "receipt", "drift", "security"] as const;

/** Narrows a URL value to one of the drawer's tabs. */
function isDrawerTab(value: string | null): value is (typeof DRAWER_TABS)[number] {
	return DRAWER_TABS.some((t) => t === value);
}

/**
 * Applies a param patch to the address bar in place — `history.replaceState`, not a router
 * navigation, so opening a drawer does not re-render the server route; Next keeps
 * `useSearchParams` in step with the native call.
 */
function patchUrl(patch: ParamPatch): void {
	window.history.replaceState(
		null,
		"",
		hrefWithParamPatch(window.location.pathname, window.location.search, patch),
	);
}

/** The default drawer tab for a row — Report if verified, else Receipt, else Drift. */
function defaultTab(row: EvidenceEnvRow): string {
	if (row.verify?.report) return "report";
	if (row.verify?.receipt) return "receipt";
	return "drift";
}

/** The loaded row a `?selected=` id names, with its project's in-force waivers — or null. */
function findDrawerRow(
	groups: readonly EvidenceGroupRow[],
	environmentId: string | null,
): { row: EvidenceEnvRow; waivers: EvidenceWaiver[] } | null {
	for (const g of groups) {
		const row = g.rows.find((r) => r.environmentId === environmentId);
		if (row) return { row, waivers: g.waivers };
	}
	return null;
}

/** Whether a read failed because the read router REFUSED it (a typed FORBIDDEN, lib/rpc/base.ts). */
function isForbiddenRead(error: unknown): boolean {
	return error instanceof ORPCError && error.defined && error.code === "FORBIDDEN";
}

/** The Evidence page client (data comes hydrated from the route's prefetch). */
export function EvidenceClient() {
	const { org } = useParams<{ org: string }>();
	const filters = useEvidenceFilters((s) => s.filters);
	const set = useEvidenceFilters((s) => s.set);
	const reset = useEvidenceFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	const urlRead = useFilterUrlSync(useEvidenceFilters, DEFAULT_EVIDENCE_FILTERS);
	const list = useEvidenceQuery(urlRead);
	const { rows: groups, facets, universeEmpty, isPlaceholderData } = list;
	const { isError, error, refetch } = list.query;

	// Row interaction. The open drawer (`?selected=`) and its tab are URL state (R6 C-32), so a link to an
	// environment's evidence opens on it and Back/refresh keep what was open.
	const searchParams = useSearchParams();
	const drawerId = selectionFromUrl(searchParams);
	const urlTab = searchParams.get(EVIDENCE_TAB_PARAM);

	// The drawer opens on a LOADED row (a row of a page the walk has read), with the in-force waivers
	// of its project — which the group carries, so the drawer needs nothing the page does not hold.
	const drawer = findDrawerRow(groups, drawerId);
	const drawerRow = drawer?.row ?? null;
	const drawerTab = isDrawerTab(urlTab) ? urlTab : drawerRow ? defaultTab(drawerRow) : "report";

	/** Opens the detail drawer — every row opens it; empty tabs show explained states. */
	const openDrawer = (row: EvidenceEnvRow) => {
		patchUrl({ ...selectionPatch(row.environmentId), [EVIDENCE_TAB_PARAM]: defaultTab(row) });
	};

	/**
	 * Saves the row's signed receipt and says what happened: the file name once the browser has
	 * been handed the file, or that it could not be saved — never "downloaded" for a save that threw.
	 */
	const download = (row: EvidenceEnvRow) => {
		if (!row.verify?.receipt) return;
		// The shared `Toaster` (mounted bottom-center in `app/layout.tsx`) replaces the
		// fixed-position z-index-95 div this page used to hand-roll — one toast surface, one
		// dismiss affordance, one place in the layer scale.
		try {
			const fileName = downloadReceipt(row.verify.receipt, row.verify.jobId);
			toast.success(`Receipt saved as ${fileName}`);
		} catch {
			toast.error("Couldn't save the receipt. Try again.");
		}
	};

	// No first page yet (or it failed): `facets` and `universeEmpty` land with page one only.
	if (facets === null || universeEmpty === null) {
		// A refusal is its own render: not empty, not a failure, and not worth a retry.
		if (isError && isForbiddenRead(error)) return <EvidenceForbidden />;
		// A failed read must not render as a blank page or fall through to onboarding.
		if (isError) {
			return (
				<RegionError
					title="Couldn't load evidence"
					description="Something went wrong fetching your environment evidence. Check your connection and try again."
					onRetry={() => refetch()}
				/>
			);
		}
		// Not answered yet: the page's own shape, never an empty state.
		return <EvidenceSkeleton />;
	}

	const activeFilters = countActiveFilters(filters, DEFAULT_EVIDENCE_FILTERS);
	const filtersActive = activeFilters > 0;
	const onboarding = universeEmpty;

	return (
		<div className="pb-20">
			{onboarding ? (
				<EvidenceOnboarding org={org} />
			) : (
				<>
					{/* One row: search, the Cloud / Stage / Status funnel (the page's `extra`), Reset · N. */}
					<ListToolbar
						search={{
							value: filters.search,
							onChange: (value) => set("search", value),
							placeholder: "Filter by project or environment…",
							inputRef,
							shortcut,
						}}
						extra={
							<EvidenceFunnel
								statusOptions={facets.statusOptions}
								stageOptions={facets.stageOptions}
								providerOptions={facets.providerOptions}
							/>
						}
						reset={{ count: activeFilters, onReset: reset }}
					/>

					{isError && (
						// A refresh failed behind rows that are still the last good answer: keep them.
						// The console's one stale-refresh line (R6 C-35), as the runners grid and the tables say it.
						<StaleRefreshNotice
							slot="evidence-stale"
							className="mb-2.5 rounded-md border px-3 py-1.5"
							onRetry={() => void refetch()}
						/>
					)}
					<div
						className={
							isPlaceholderData
								? "opacity-60 transition-opacity"
								: "transition-opacity"
						}
					>
						<SectionHeading className="mb-2.5" level={2} title="Environments" />

						{groups.length === 0 && filtersActive ? (
							<FilterEmpty className={EVIDENCE_EMPTY_CARD} noun="environments" onClear={reset} />
						) : (
							<>
								<EvidenceTable groups={groups} onOpen={openDrawer} />
								<ListFooter list={list} />
							</>
						)}

						<div className="mt-6">
							<EvidenceWaivers org={org} />
						</div>
					</div>
				</>
			)}

			<EvidenceDrawer
				org={org}
				row={drawerRow}
				waivers={drawer?.waivers ?? []}
				tab={drawerTab}
				onTab={(tab) => patchUrl({ [EVIDENCE_TAB_PARAM]: tab })}
				onClose={() => patchUrl({ ...selectionPatch(null), [EVIDENCE_TAB_PARAM]: null })}
				onDownload={download}
			/>
		</div>
	);
}
