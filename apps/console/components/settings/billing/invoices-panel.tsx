"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Invoices page body — the org's full mirrored-invoice history, on the console filter
// standard (lib/query/README.md → "Server-side filters") and its paging standard ("Paging", #7493):
// a URL-synced zustand store → `normalizeInvoiceQuery` → `useKeysetList` over the `billing.invoices`
// GET procedure, which filters by status and paid-date range SERVER-SIDE and pages by keyset. The
// route prefetches the URL's first page with the same key, so the first paint carries rows and
// facet counts. Every invoice is reachable: the table renders each loaded page and the shared
// footer (scroll sentinel + "Load more") fetches the next — the list used to read up to 200 rows
// and page them in the browser, with a note apologising for the rest.
//
// The status facet's counts come from the FIRST page's facet pass, which the server counts over
// the org's unfiltered invoices — an option that disappears the moment you select it is unusable.
// There is no search box: `InvoiceListParams` has no `search`, and inventing a client-side one over
// a server-paged list is the thing this standard exists to stop. No count pill either: the console
// carries no list counts (README → "Counts").

import { CircleDot } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { DataTable } from "@/components/data-table";
import { RegionRefusal, refusalOf } from "@/components/settings/billing/read-state";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { orpc } from "@/lib/rpc/client";
import type { InvoiceInfo } from "@/lib/rpc/procedures/billing";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useInvoiceFilters } from "@/lib/stores/use-settings-filters";
import { type DateRangeLabels, DateRangeFilter } from "@repo/ui/date-range-filter";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { QuickRangeFilter, type QuickRangeLabels } from "@repo/ui/quick-range-filter";
import { type DateRange, DEFAULT_PRESET, presetRange, RANGE_PRESETS, type RangePreset } from "@repo/ui/range";
import { cn } from "@repo/ui/utils";
import {
	parseRangeFilter,
	rangeFilterLabel,
	rangeFromPick,
	rangeWindowValue,
} from "@/lib/query/range-filter";
import {
	DEFAULT_INVOICE_FILTERS,
	INVOICE_STATUS_OPTIONS,
	invoiceStatusCounts,
	normalizeInvoiceQuery,
} from "./invoices-filters";
import { InvoicePreviewDialog } from "./invoice-preview-dialog";
import { useInvoiceColumns } from "./invoices-table";

/** The Invoices page: the filter bar over the org's invoice history. */
export function InvoicesPanel() {
	const t = useTranslations("billingSettings.invoices");
	const tStatus = useTranslations("billingSettings.invoiceStatus");
	const presets = useRangePresets();
	const quickRangeLabels = useQuickRangeLabels();
	const dateRangeLabels = useDateRangeLabels();
	// Filter state lives in the store; the URL mirrors it so a filtered view is shareable.
	const filters = useInvoiceFilters((s) => s.filters);
	const set = useInvoiceFilters((s) => s.set);
	const reset = useInvoiceFilters((s) => s.reset);
	const urlRead = useFilterUrlSync(useInvoiceFilters, DEFAULT_INVOICE_FILTERS);

	// The preview dialog (open state + selected invoice).
	const [selected, setSelected] = useState<InvoiceInfo | null>(null);
	const [previewOpen, setPreviewOpen] = useState(false);
	const openPreview = useCallback((row: InvoiceInfo) => {
		setSelected(row);
		setPreviewOpen(true);
	}, []);
	const columns = useInvoiceColumns(openPreview);

	const query = useMemo(() => normalizeInvoiceQuery(filters), [filters]);
	const activeFilters = countActiveFilters(filters, DEFAULT_INVOICE_FILTERS);

	// The filtered list, one keyset page at a time. A filter change is a new key, so the walk
	// restarts at page one; `keepPreviousData` holds the old rows on screen (dimmed) meanwhile.
	const invoices = useKeysetList(orpc.billing.invoices, query);
	const refusal = invoices.query.isError ? refusalOf(invoices.query.error) : null;
	const counts = useMemo(() => invoiceStatusCounts(invoices.facets), [invoices.facets]);

	// The list is BUSY while what it shows may not answer the URL and the bar: before the link has
	// been read into the store, before the first answer, and while the rows are the previous
	// query's placeholder — the jobs, runners, members, alerts and activity lists' rule (#4980,
	// #5045, #5471), without the debounce term because this list has no search box. Before the
	// first answer the panel is placeholder rows, which nothing else on screen tells apart from a
	// page that failed to render a list; `aria-busy` says which, for assistive tech and for the
	// audit's F8–F9 `settle()` (#5494).
	const busy = !urlRead || invoices.isPending || invoices.isPlaceholderData;

	// The paid-date choice (#6731): all time (the default — no bound), a relative preset, or an
	// explicit window. Only an explicit window is a set of dates the pickers can show as such; a
	// preset shows the window it means right now, and all time shows none.
	const choice = useMemo(() => parseRangeFilter(filters.range), [filters.range]);
	// The pickers still need a concrete value to open on. Resolved ONCE, as every other page
	// carrying this filter bar does (activity-log.tsx, usage-panel.tsx, jobs-client.tsx): called in
	// the render body it re-read the clock on every paint, so each render produced a new `to`.
	const [now] = useState(() => new Date());
	const range: DateRange = useMemo(() => {
		if (choice.kind === "window") return { from: new Date(choice.from), to: new Date(choice.to) };
		return presetRange(choice.kind === "preset" ? choice.preset : DEFAULT_PRESET, now);
	}, [choice, now]);

	return (
		// The page's tab names this list (Invoices / Payments), so it carries no second heading of the
		// same name; the region keeps it as its accessible name.
		<section aria-label={t("title")} className="mb-[18px]">
			<div aria-busy={busy}>
				{/* No search (see the header): the row is the Status facet, then the paid-date range in
				    `extra` — its "All time" unbounded choice is this page's own variation. */}
				<ListToolbar
					facets={[
						{
							label: t("statusFacet"),
							icon: CircleDot,
							options: INVOICE_STATUS_OPTIONS.map((value) => ({
								value,
								label: tStatus(value),
								hint: String(counts[value] ?? 0),
							})),
							value: filters.statuses,
							onChange: (next: string[]) => set("statuses", next),
							searchPlaceholder: t("statusSearch"),
							emptyText: t("statusEmpty"),
						},
					]}
					extra={
						<>
							<QuickRangeFilter
								label={rangeFilterLabel(choice, t("allTime"), presets, t("customRange"))}
								value={range}
								onChange={(r, label) => set("range", rangeFromPick(r, label, presets))}
								unbounded={{ label: t("allTime"), onSelect: () => set("range", "") }}
								presets={presets}
								labels={quickRangeLabels}
							/>
							<DateRangeFilter
								value={range}
								onChange={(r) => set("range", rangeWindowValue(r))}
								emptyLabel={choice.kind === "default" ? t("pickDates") : undefined}
								labels={dateRangeLabels}
							/>
						</>
					}
					reset={{ count: activeFilters, onReset: reset, label: t("reset") }}
				/>

				{refusal ? (
					<RegionRefusal refusal={refusal} />
				) : invoices.universeEmpty === false && invoices.rows.length === 0 && !invoices.isPlaceholderData ? (
					// The org has invoices and none match: offer the way back (R6 F-25), as Activity
					// does. Decided by the server's `universeEmpty`, not by whether a filter is set.
					<FilterEmpty noun="invoices" onClear={reset} title={t("filterEmpty")} clearLabel={t("clearFilters")} />
				) : (
					// Loading (placeholder rows), the first-run empty row, a failed first page (the
					// table's region error with a retry — never "no invoices yet", which reads as a
					// fact about the account), a failed refresh (rows + the stale notice) and a failed
					// later page (rows + the footer's retry line) are all the server-mode table's.
					<div className={cn(invoices.isPlaceholderData && "opacity-60")}>
						<DataTable
							columns={columns}
							keyset={invoices}
							onRowClick={openPreview}
							emptyMessage={t("empty")}
						/>
					</div>
				)}
			</div>

			<InvoicePreviewDialog
				invoice={selected}
				open={previewOpen}
				onOpenChange={setPreviewOpen}
			/>
		</section>
	);
}

/**
 * The quick-range presets with their labels in the interface language. The ids are the shared ones
 * (they are what the URL stores); only the words change, and the picker reports a pick by its label,
 * so the same list goes to `rangeFromPick` and `rangeFilterLabel`.
 */
function useRangePresets(): RangePreset[] {
	const t = useTranslations("billingSettings.invoices.rangePresets");
	return useMemo(() => {
		const labels = new Map<string, string>([
			["7d", t("7d")],
			["14d", t("14d")],
			["30d", t("30d")],
			["3mo", t("3mo")],
			["12mo", t("12mo")],
		]);
		return RANGE_PRESETS.map((p) => ({ id: p.id, label: labels.get(p.id) ?? p.label }));
	}, [t]);
}

/** The quick-range panel's prose in the interface language (the typed grammar stays English). */
function useQuickRangeLabels(): Partial<QuickRangeLabels> {
	const t = useTranslations("billingSettings.invoices.quickRange");
	return useMemo(
		() => ({
			relative: t("relative"),
			relativePlaceholder: t("relativePlaceholder"),
			relativeError: t("relativeError"),
			fixed: t("fixed"),
		}),
		[t],
	);
}

/** The precise range picker's words in the interface language. */
function useDateRangeLabels(): Partial<DateRangeLabels> {
	const t = useTranslations("billingSettings.invoices.dateRange");
	return useMemo(
		() => ({
			placeholder: t("placeholder"),
			start: t("start"),
			end: t("end"),
			apply: t("apply"),
			localZone: (zone: string) => t("localZone", { zone }),
		}),
		[t],
	);
}
