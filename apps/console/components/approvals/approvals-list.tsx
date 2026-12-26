"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE APPROVALS LIST (AGT-L2 spec §1.3) — the home of every request waiting for a person, plus their
// history, for one org. On the console list standard end to end (lib/query/README.md): a filter
// store mirrored into the URL, the normalized query as the key, server-side filtering with facet
// counts over the unfiltered universe (`approvals.list`), keyset paging through `useKeysetList` and
// `<DataTable keyset>` (an invisible scroll sentinel plus a visible "Load more"), the previous rows
// kept and dimmed while a new filter loads, and no count anywhere — not on the toolbar, not in the
// sidebar (§1.5, maintainer ruling 2).
//
// A row opens the decision sheet over the list; the open request is in the URL (`?selected=<id>`),
// so a link, a refresh and Back reproduce it. The sheet reads the approval by id, so a request the
// loaded pages do not reach opens all the same.

import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { cn } from "@repo/ui/utils";
import { CircleCheck, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo, useRef } from "react";
import { DataTable } from "@/components/data-table";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import type { ApprovalListItem } from "@/lib/queries/approvals";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import {
	FILTER_DEPENDENT_PARAMS,
	hrefWithParamPatch,
	selectionFromUrl,
	selectionPatch,
} from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useApprovalsFilters } from "@/lib/stores/use-approvals-filters";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { AccessChangePanel } from "./access-change-panel";
import { useTranslations } from "next-intl";
import { buildApprovalColumns } from "./approval-columns";
import { useApprovalWords } from "./approval-words";
import { ApprovalSheet } from "./approval-sheet";
import { approvalToolbarFacets } from "./approvals-facets";
import { ApprovalsPhoneList } from "./approvals-phone-list";
import {
	CLEARED_APPROVALS_FILTERS,
	DEFAULT_APPROVALS_FILTERS,
	isDefaultApprovalsView,
	normalizeApprovalsQuery,
} from "./approvals-query";

/** The minimum height of the list's whole-region states, so a state change does not jump the page. */
const REGION = "min-h-[60vh]";

/**
 * The approvals list and its decision sheet. States, one each: first page pending (the table's
 * placeholder rows), first page refused or failed, an org with no requests at all, nothing waiting
 * (the default view, empty), no request matching the filters, and the rows — with a failed later page
 * told under them by the footer, and a failed refresh by the table's stale notice.
 */
export function ApprovalsList() {
	const orgSlug = useActiveOrgSlug();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();

	const filters = useApprovalsFilters((s) => s.filters);
	const set = useApprovalsFilters((s) => s.set);
	const replace = useApprovalsFilters((s) => s.replace);
	const reset = useApprovalsFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	// A filter change drops `?selected=`: the open request was chosen under the old filters.
	const urlRead = useFilterUrlSync(useApprovalsFilters, DEFAULT_APPROVALS_FILTERS, undefined, {
		resetParams: FILTER_DEPENDENT_PARAMS,
	});
	// Only TYPING waits: a search the link carried lands in the key at once (`urlRead`).
	const debouncedSearch = useDebouncedValue(filters.search, 250, { urlRead });
	const view = useMemo(() => ({ ...filters, search: debouncedSearch }), [filters, debouncedSearch]);
	const query = useMemo(() => normalizeApprovalsQuery(view), [view]);
	const list = useKeysetList(orpc.approvals.list, query);

	const selectedId = selectionFromUrl(searchParams);
	// The element that opened the sheet, so focus goes back to it on close (spec §1.4, accessibility).
	const opener = useRef<HTMLElement | null>(null);

	/** Writes one view param, leaving the filters and every other param alone. */
	const patchUrl = (patch: Record<string, string | null>) => {
		router.replace(hrefWithParamPatch(pathname, searchParams.toString(), patch), { scroll: false });
	};
	const openRow = (row: ApprovalListItem, from?: HTMLElement | null) => {
		opener.current = from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
		patchUrl(selectionPatch(row.id));
	};
	const t = useTranslations("approvals.list");
	const tf = useTranslations("approvals.facets");
	const tw = useTranslations("approvals.words.status");
	const words = useApprovalWords();
	const columns = useMemo(
		() =>
			buildApprovalColumns({
				status: t("colStatus"),
				request: t("colRequest"),
				requestedFor: t("colRequestedFor"),
				digest: t("colDigest"),
				requested: t("colRequested"),
				outcome: t("colOutcome"),
			}),
		[t],
	);

	const firstPageFailed = list.query.isError && list.query.data === undefined;
	const refusal = firstPageFailed ? readRefusalOf(list.query.error) : null;
	const firstRun = !list.isPending && list.universeEmpty === true;
	const noMatch = !list.isPending && list.universeEmpty === false && list.rows.length === 0;
	const busy = !urlRead || list.isPending || list.isPlaceholderData || filters.search !== debouncedSearch;

	// The access changes an agent asked for wait above every state of the list, with their own sheet
	// (`?change=<id>`), so a viewer who must decide one sees it whatever the plan approvals show.
	const sheet = (
		<ApprovalSheet
			approvalId={selectedId}
			orgSlug={orgSlug}
			onClose={() => patchUrl(selectionPatch(null))}
			returnFocus={opener}
		/>
	);
	const accessChanges = <AccessChangePanel />;

	if (refusal) {
		return (
			<>
				{accessChanges}
				<RegionRefusal className={REGION} refusal={refusal} subject={t("subject")} />
				{sheet}
			</>
		);
	}
	if (firstPageFailed) {
		return (
			<>
				{accessChanges}
				<RegionError
					className={REGION}
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => void list.query.refetch()}
				/>
				{sheet}
			</>
		);
	}
	if (firstRun) {
		return (
			<>
				{accessChanges}
				<EmptyState
					className={REGION}
					data-state="first-run"
					icon={<ShieldCheck />}
					level={2}
					title={t("emptyTitle")}
					description={t("emptyDescription")}
					action={
						<span className="flex flex-wrap items-center justify-center gap-3">
							{/* Connectors' Add connection picker, on its agents (#7625): every app Alethia knows, with its setup. */}
							<Button size="sm" nativeButton={false} render={<Link href={`/${orgSlug}/~/connectors?kind=agents&add=1`} />}>
								{t("connectAgent")}
							</Button>
							<code className="rounded border px-2 py-1 font-mono text-ui-sm text-text-primary">alethia agent setup</code>
						</span>
					}
				/>
				{sheet}
			</>
		);
	}

	return (
		<div className="space-y-6" aria-busy={busy}>
			{accessChanges}
			{/* One row: search, facets, Reset · N. No count (totals live only in the facet options) and no
			    description line (polish-wave spec §3). */}
			<ListToolbar
				search={{
					value: filters.search,
					onChange: (value) => set("search", value),
					placeholder: t("searchPlaceholder"),
					ariaLabel: t("searchLabel"),
					inputRef,
					shortcut,
				}}
				facets={approvalToolbarFacets(filters, set, list.facets ?? undefined, words, tf, (s) => tw(s))}
				reset={{ count: countActiveFilters(filters, DEFAULT_APPROVALS_FILTERS), onReset: reset }}
			/>
			{noMatch ? (
				isDefaultApprovalsView(filters) ? (
					<EmptyState
						className="min-h-[40vh]"
						data-state="nothing-waiting"
						icon={<CircleCheck />}
						level={2}
						title={t("nothingWaitingTitle")}
						description={t("nothingWaitingDescription")}
						action={
							<Button variant="outline" size="sm" onClick={() => replace(CLEARED_APPROVALS_FILTERS)}>
								{t("showAll")}
							</Button>
						}
					/>
				) : (
					// "Clear filters" clears EVERY filter, Status included — Reset goes back to Waiting.
					<div data-state="no-match">
						<FilterEmpty
							className="min-h-[40vh]"
							level={2}
							noun={t("noun")}
							onClear={() => replace(CLEARED_APPROVALS_FILTERS)}
						/>
					</div>
				)
			) : (
				<div className={cn("transition-opacity", list.isPlaceholderData && "opacity-60")}>
					<div className="hidden md:block">
						<DataTable
							columns={columns}
							keyset={list}
							onRowClick={(row) => openRow(row)}
							selectedRowId={selectedId ?? undefined}
						/>
					</div>
					<ApprovalsPhoneList list={list} onOpen={openRow} />
				</div>
			)}
			{sheet}
		</div>
	);
}
