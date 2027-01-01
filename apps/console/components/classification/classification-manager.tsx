"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Classification: author the org's classification taxonomy (dimensions, the axes, and their
// allowed values) and see how it is used. Built to the approved org settings design of 2026-12-31
// (classification Δ1–Δ7) on the shared rules S1–S8:
//
//   · no page title: the page leads into its `ListToolbar` (search, "Read the guide", New dimension);
//   · a master/detail: the rail is on the console list standard (lib/query/README.md): the search lives
//     in a filter store mirrored to the URL (`?search=`), and the rail is filtered AND paged server-side
//     through `useKeysetList(orpc.classification.dimensionsPage, …)` with a `ListFooter`. The selected
//     dimension (`?selected=`) and the value whose usage modal is open (`?value=`) are view state, so a
//     link or a refresh reproduces the view (F-28);
//   · the editor and the usage drill-down are MODALS (Δ1), the deletes go through `ConfirmAction` with
//     the destructive button and say what they take with them from the server's own counts (Δ4);
//   · a viewer without `org:edit` gets ONE notice at the top naming who can change the taxonomy (Δ5,
//     `classification.editors`), and no create button, no row menus and no switch: values read as text.
//
// The route prefetches the rail's first page, the edit decision, who holds `org:edit` and the opened
// dimension's "In use" breakdown, so the server's HTML and the hydrating browser draw the same page.
// Every write goes through `useActionMutation`; a refusal is shown beside the control that made it. A
// change another member makes arrives as a `classification` hint (lib/query/topics.ts).

import { Button } from "@repo/ui/button";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { Notice } from "@repo/ui/notice";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Spinner } from "@repo/ui/spinner";
import { cn } from "@repo/ui/utils";
import { Plus } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import type { DimensionDTO, ValueDTO } from "@/app/server/actions/classification/dimensions";
import {
	createValue,
	deleteDimension,
	deleteValue,
	reorderDimensions,
	reorderValues,
	updateDimension,
} from "@/app/server/actions/classification/dimensions";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { ListFooter } from "@/components/list/list-footer";
import { useHolderPhrase } from "@/components/settings/tokens/token-holders";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import {
	classificationPageKey,
	classificationReadKeys,
	useCanEditClassification,
	useClassificationEditors,
} from "@/lib/query/use-classification-query";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import {
	FILTER_DEPENDENT_PARAMS,
	hrefWithParamPatch,
	type ParamPatch,
	selectionFromUrl,
	selectionPatch,
} from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useClassificationFilters } from "@/lib/stores/use-classification-filters";
import { slugifyOrEmpty } from "@/lib/utils/slugify";
import { DEFAULT_CLASSIFICATION_FILTERS, normalizeClassificationQuery } from "./classification-filters";
import { ClassificationNoAccess } from "./classification-no-access";
import { BLANK_FRAME, ClassificationBodySkeleton, TEMPLATE_CARD } from "./classification-skeleton";
import { CLASSIFICATION_TEMPLATES, type ClassificationTemplate } from "./classification-templates";
import { type DeleteSubject, useDeleteDescription } from "./delete-consequences";
import { DimensionDetail } from "./dimension-detail";
import { DimensionEditorDialog } from "./dimension-editor-dialog";
import { DimensionRail } from "./dimension-rail";
import { movedBy } from "./move-buttons";
import { ValueDrillDialog } from "./value-drill-dialog";
import { ValueEditor } from "./value-editor";

/** What the dimension editor was opened for. */
type Editor = { mode: "create"; templateKey?: string } | { mode: "edit"; dimension: DimensionDTO } | null;

/** What a delete confirmation is about. */
type DeleteTarget = DeleteSubject;

/** The param carrying the value whose usage modal is open: view state, like `?selected=`. */
const DRILL_PARAM = "value";

/** The params a search change drops: the selected dimension, and the drill opened inside it. */
const SEARCH_DEPENDENT_PARAMS: readonly string[] = [...FILTER_DEPENDENT_PARAMS, DRILL_PARAM];

/** The unsearched rail's normalized query: what a reorder patches (reordering is only offered unsearched). */
const PRISTINE_QUERY = normalizeClassificationQuery("");

/** Where the guide lives (unchanged from the page before; Δ7 only labels the link). */
const GUIDE_HREF = "/docs/guides/classification";

/** Narrows a cached value to a taxonomy page's rows (every entry a dimension with its values). */
function isTaxonomy(value: unknown): value is DimensionDTO[] {
	return (
		Array.isArray(value) &&
		value.every((d: unknown) => typeof d === "object" && d !== null && "id" in d && "values" in d && Array.isArray(d.values))
	);
}

/** A cached keyset walk of the rail: the pages `useKeysetList` holds under its infinite key. */
interface CachedRail {
	pages: { rows: DimensionDTO[] }[];
	pageParams: unknown[];
}

/** Narrows a cached value to the rail's infinite data. */
function isCachedRail(value: unknown): value is CachedRail {
	return (
		typeof value === "object" &&
		value !== null &&
		"pages" in value &&
		"pageParams" in value &&
		Array.isArray(value.pages) &&
		value.pages.every((p: unknown) => typeof p === "object" && p !== null && "rows" in p && isTaxonomy(p.rows))
	);
}

/**
 * Rewrites the rows of a cached rail walk (an optimistic patch): `rewrite` sees every loaded row in
 * order and returns them rearranged; the result is split back over the pages at their old sizes.
 */
function patchRail(current: unknown, rewrite: (rows: DimensionDTO[]) => DimensionDTO[]): unknown {
	if (!isCachedRail(current)) return current;
	const next = rewrite(current.pages.flatMap((p) => p.rows));
	let at = 0;
	return {
		...current,
		pages: current.pages.map((p) => {
			const rows = next.slice(at, at + p.rows.length);
			at += p.rows.length;
			return { ...p, rows };
		}),
	};
}

/** Reorders a cached rail by `ids` (an optimistic patch; `ids` is the full new order). */
function reorderedDims(current: unknown, ids: string[]): unknown {
	return patchRail(current, (rows) => [...rows].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)));
}

/** Reorders one dimension's cached values by `ids` (an optimistic patch). */
function reorderedValues(current: unknown, dimId: string, ids: string[]): unknown {
	return patchRail(current, (rows) =>
		rows.map((d) => (d.id === dimId ? { ...d, values: [...d.values].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)) } : d)),
	);
}

/**
 * The read-only notice (Δ5): what the viewer cannot do and who can, by name when the viewer may see
 * members. Drawn from the route's prefetched reads, so the server and the browser agree on it.
 */
function ReadOnlyNotice() {
	const t = useTranslations("classification.readOnly");
	const editors = useHolderPhrase(useClassificationEditors().data ?? null);
	return (
		<Notice tone="info" className="mb-4">
			<strong className="font-medium">{t("lead")}</strong>{" "}
			{editors ? t("named", { names: editors.names, more: editors.more, total: editors.total }) : t("unnamed")}
		</Notice>
	);
}

/** The Settings · Classification page body. */
export function ClassificationManager() {
	const t = useTranslations("classification");
	// Filter state: the store is the source of truth, the URL mirrors it (`?search=`), and the free text
	// is debounced before it can reach the key. A search change drops `?selected=` and `?value=`: a
	// selected row only means something under the search it was chosen in.
	const filters = useClassificationFilters((s) => s.filters);
	const set = useClassificationFilters((s) => s.set);
	const reset = useClassificationFilters((s) => s.reset);
	const urlRead = useFilterUrlSync(useClassificationFilters, DEFAULT_CLASSIFICATION_FILTERS, undefined, {
		resetParams: SEARCH_DEPENDENT_PARAMS,
	});
	// `urlRead`: a search the link carried lands at once; only typing is debounced (#5861).
	const search = useDebouncedValue(filters.search.trim(), 250, { urlRead });
	const query = useMemo(() => normalizeClassificationQuery(search), [search]);
	const searching = Boolean(query.search);

	const searchParams = useSearchParams();
	const urlSelectedId = selectionFromUrl(searchParams);
	const urlDrillId = selectionFromUrl(searchParams, DRILL_PARAM);
	/** Applies a param patch to the address bar, in place (`history.replaceState`). */
	const patchUrl = (patch: ParamPatch) =>
		window.history.replaceState(null, "", hrefWithParamPatch(window.location.pathname, window.location.search, patch));

	const list = useKeysetList(orpc.classification.dimensionsPage, query);
	const { isPending, isPlaceholderData, universeEmpty } = list;
	const isFetching = list.query.isFetching ?? false;
	const canEditQuery = useCanEditClassification();
	const canEdit = canEditQuery.data ?? false;
	// Read-only only once the decision has ANSWERED no: while it is unknown nothing is offered and
	// nothing is announced (the route prefetches it, so the first paint already knows).
	const readOnly = canEditQuery.data === false;
	const baseKey = classificationPageKey(PRISTINE_QUERY);

	const [editor, setEditor] = useState<Editor>(null);
	const [valueEditor, setValueEditor] = useState<{ dimensionId: string; dimensionLabel: string; value?: ValueDTO } | null>(
		null,
	);
	const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);

	const dims = list.rows;
	const selectedDim = dims.find((d) => d.id === urlSelectedId) ?? dims[0] ?? null;
	// The drilled value is read back from the selected dimension, so a link to a value that is gone (or
	// not in this dimension) opens nothing rather than a modal about nothing.
	const drillValue = selectedDim?.values.find((v) => v.id === urlDrillId) ?? null;
	// A reorder sends the FULL new order, so it is offered only over the whole rail: unsearched, and with
	// no further page.
	const reorderable = canEdit && !searching && !list.hasMore;
	const activeFilters = countActiveFilters(filters, DEFAULT_CLASSIFICATION_FILTERS);

	// Where each write's refusal is shown: beside the control that made it.
	const railRegion = useRegionNotice();
	const multiRegion = useRegionNotice();
	const valuesRegion = useRegionNotice();
	const addRegion = useRegionNotice();
	const deleteRegion = useRegionNotice();

	const reorderDims = useActionMutation(reorderDimensions, {
		outcome: { on: "screen" },
		invalidates: classificationReadKeys(),
		region: railRegion,
		optimistic: [{ key: baseKey, update: (current, v) => reorderedDims(current, v.ids) }],
	});
	const reorderVals = useActionMutation((v: { dimId: string; ids: string[] }) => reorderValues({ ids: v.ids }), {
		outcome: { on: "screen" },
		invalidates: classificationReadKeys(),
		region: valuesRegion,
		optimistic: [{ key: baseKey, update: (current, v) => reorderedValues(current, v.dimId, v.ids) }],
	});
	const addValue = useActionMutation(createValue, {
		outcome: { on: "screen" },
		invalidates: classificationReadKeys(),
		region: addRegion,
	});
	const toggleMulti = useActionMutation(updateDimension, {
		outcome: { on: "screen" },
		invalidates: classificationReadKeys(),
		region: multiRegion,
	});
	const removal = useActionMutation(
		(target: NonNullable<DeleteTarget>) =>
			target.kind === "dimension" ? deleteDimension({ id: target.dimension.id }) : deleteValue({ id: target.value.id }),
		{ invalidates: classificationReadKeys(), outcome: { on: "screen" }, region: deleteRegion },
	);
	const deleteDescription = useDeleteDescription(deleteTarget);

	/** Optimistically reorders the cached rail, then persists. One reorder at a time. */
	const onReorderDims = (ids: string[]) => {
		if (!reorderDims.isPending) reorderDims.mutate({ ids });
	};

	/** Optimistically reorders a dimension's cached values, then persists. One reorder at a time. */
	const onReorderVals = (dimId: string, ids: string[]) => {
		if (!reorderVals.isPending) reorderVals.mutate({ dimId, ids });
	};

	/**
	 * Quick-adds a value. Resolves true once the value exists and false when it was refused, so the box
	 * keeps what was typed on a refusal (F-14); the refusal itself is shown under the box.
	 */
	const onAddValue = async (dim: DimensionDTO, label: string): Promise<boolean> => {
		if (addValue.isPending) return false;
		return addValue
			.mutateAsync({ dimensionId: dim.id, value: slugifyOrEmpty(label), label, position: dim.values.length })
			.then(
				() => true,
				() => false,
			);
	};

	/** Flips whether a resource may carry several of the dimension's values. */
	const onToggleMulti = async (dim: DimensionDTO) => {
		if (toggleMulti.isPending) return;
		await toggleMulti
			.mutateAsync({
				id: dim.id,
				key: dim.key,
				label: dim.label,
				description: dim.description ?? undefined,
				multi: !dim.multi,
				applies_to: dim.appliesTo,
				position: dim.position,
			})
			.catch(() => undefined);
	};

	// Refused (no `org:view`: a viewer whose access went away while the page was open): the no-access
	// render, never the blank slate and never a failure (B4).
	if (readRefusalOf(list.query.error) === "forbidden") return <ClassificationNoAccess />;

	const dimIndex = selectedDim ? dims.findIndex((d) => d.id === selectedDim.id) : -1;
	const dimIds = dims.map((d) => d.id);

	return (
		<>
			{readOnly && <ReadOnlyNotice />}
			{/* No count pill: the list standard draws none (#7481). */}
			<ListToolbar
				search={{
					value: filters.search,
					onChange: (v) => set("search", v),
					placeholder: t("toolbar.search"),
				}}
				extra={
					// A search in flight: the inline mark, which announces itself ("Loading").
					searching && isFetching ? (
						<span className="text-text-tertiary">
							<Spinner size={13} />
						</span>
					) : undefined
				}
				reset={{ count: activeFilters, onReset: reset }}
				actions={
					<>
						<Button
							variant="ghost"
							size="sm"
							nativeButton={false}
							render={<a href={GUIDE_HREF} target="_blank" rel="noopener noreferrer" />}
						>
							{t("toolbar.guide")}
						</Button>
						{/* For an editor only (Δ5): a viewer is told who can create, not shown a dead button. */}
						{canEdit && (
							<Button size="sm" className="gap-1.5" onClick={() => setEditor({ mode: "create" })}>
								<Plus className="size-3.5" aria-hidden />
								{t("toolbar.newDimension")}
							</Button>
						)}
					</>
				}
			/>

			{list.query.isError && list.query.data === undefined ? (
				// A failed read is not an empty taxonomy (B4): the blank slate below is an ANSWER.
				<RegionError
					title={t("load.errorTitle")}
					description={t("load.errorDescription")}
					onRetry={() => void list.query.refetch()}
				/>
			) : isPending ? (
				// The route skeleton's body, so a read that was not prefetched draws the same shape.
				<ClassificationBodySkeleton />
			) : dims.length === 0 && (universeEmpty === true || !searching) ? (
				<TaxonomyBlankSlate
					canEdit={canEdit}
					onTemplate={(tpl) => setEditor({ mode: "create", templateKey: tpl.key })}
					onCreate={() => setEditor({ mode: "create" })}
				/>
			) : dims.length === 0 ? (
				// A search that matched nothing in a taxonomy that exists: the shared filtered empty.
				<FilterEmpty noun={t("filtered.noun")} title={t("filtered.title", { search })} onClear={reset} />
			) : (
				<div
					className={cn(
						"grid grid-cols-1 items-start gap-4 lg:grid-cols-[296px_1fr]",
						isPlaceholderData && "opacity-60 transition-opacity",
					)}
				>
					<div className="grid gap-2">
						<DimensionRail
							dims={dims}
							selectedId={selectedDim?.id ?? null}
							onSelect={(id) => patchUrl({ ...selectionPatch(id), ...selectionPatch(null, DRILL_PARAM) })}
							reorderable={reorderable}
							onReorder={onReorderDims}
						/>
						<RegionNotice handle={railRegion} />
						{/* The next page of the rail: a scroll sentinel plus an always-visible "Load more",
						    and a retry line if a later page fails. */}
						<ListFooter list={list} />
					</div>
					{selectedDim && (
						<DimensionDetail
							dim={selectedDim}
							canEdit={canEdit}
							reorderable={reorderable}
							regions={{ multi: multiRegion, values: valuesRegion, add: addRegion }}
							onEditDimension={() => setEditor({ mode: "edit", dimension: selectedDim })}
							onDeleteDimension={() => {
								deleteRegion.clear();
								setDeleteTarget({ kind: "dimension", dimension: selectedDim });
							}}
							onMoveDimensionUp={
								reorderable && dimIndex > 0 ? () => onReorderDims(movedBy(dimIds, selectedDim.id, -1)) : undefined
							}
							onMoveDimensionDown={
								reorderable && dimIndex >= 0 && dimIndex < dimIds.length - 1
									? () => onReorderDims(movedBy(dimIds, selectedDim.id, 1))
									: undefined
							}
							onToggleMulti={() => onToggleMulti(selectedDim)}
							onReorderValues={(ids) => onReorderVals(selectedDim.id, ids)}
							onAddValue={(label) => onAddValue(selectedDim, label)}
							onEditValue={(value) =>
								setValueEditor({ dimensionId: selectedDim.id, dimensionLabel: selectedDim.label, value })
							}
							onDeleteValue={(value) => {
								deleteRegion.clear();
								setDeleteTarget({ kind: "value", value });
							}}
							onDrill={(value) => patchUrl({ ...selectionPatch(selectedDim.id), ...selectionPatch(value.id, DRILL_PARAM) })}
						/>
					)}
				</div>
			)}

			{/* overlays */}
			{canEdit && (
				<DimensionEditorDialog
					open={Boolean(editor)}
					onOpenChange={(o) => !o && setEditor(null)}
					dimension={editor?.mode === "edit" ? editor.dimension : undefined}
					initialTemplateKey={editor?.mode === "create" ? editor.templateKey : undefined}
				/>
			)}
			{valueEditor && (
				<ValueEditor
					open
					onOpenChange={(o) => !o && setValueEditor(null)}
					dimensionId={valueEditor.dimensionId}
					dimensionLabel={valueEditor.dimensionLabel}
					value={valueEditor.value}
				/>
			)}
			<ValueDrillDialog
				value={drillValue}
				dimensionLabel={selectedDim?.label ?? ""}
				onClose={() => patchUrl(selectionPatch(null, DRILL_PARAM))}
			/>
			<ConfirmAction
				open={deleteTarget !== null}
				onOpenChange={(o) => {
					if (!o) {
						setDeleteTarget(null);
						deleteRegion.clear();
					}
				}}
				title={
					deleteTarget?.kind === "value"
						? t("delete.valueTitle", { label: deleteTarget.value.label })
						: t("delete.dimensionTitle", { label: deleteTarget?.dimension.label ?? "" })
				}
				description={deleteDescription.text}
				confirmLabel={deleteTarget?.kind === "value" ? t("delete.valueConfirm") : t("delete.dimensionConfirm")}
				pendingLabel={deleteTarget?.kind === "value" ? t("delete.valuePending") : t("delete.dimensionPending")}
				severity={{ level: "confirm" }}
				// Held until the reads it states have answered, so the consequence is never confirmed unseen.
				blocked={deleteDescription.pending}
				notice={<RegionNotice handle={deleteRegion} />}
				mutation={removal}
				variables={deleteTarget}
			/>
		</>
	);
}

/**
 * The blank slate: starter templates (each opens the editor filled in) and create-from-scratch, for an
 * editor; what a classification is, for a viewer (the notice above names who sets it up).
 *
 * NOT `EmptyState` from `@repo/ui/empty`: a grid of pickable starter templates is more than that
 * component expresses. The no-search-matches state above IS the shared one.
 */
function TaxonomyBlankSlate({
	canEdit,
	onTemplate,
	onCreate,
}: {
	canEdit: boolean;
	onTemplate: (t: ClassificationTemplate) => void;
	onCreate: () => void;
}) {
	const t = useTranslations("classification.blank");
	return (
		<div className={BLANK_FRAME}>
			<div className="max-w-[62ch]">
				<SectionHeading className="mb-1.5" level={2} title={canEdit ? t("titleEdit") : t("titleView")} />
				<p className="m-0 text-ui-md leading-relaxed text-text-secondary">{canEdit ? t("bodyEdit") : t("bodyView")}</p>
			</div>
			{canEdit && (
				<>
					<ul className="m-0 my-5 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2">
						{CLASSIFICATION_TEMPLATES.map((tpl) => (
							<li key={tpl.key} className={TEMPLATE_CARD}>
								<span className="text-ui-md font-medium text-text-primary">{tpl.label}</span>
								<span className="text-ui-xs text-text-secondary">{tpl.description}</span>
								<span className="flex items-center justify-between gap-2.5">
									<span className="font-mono text-ui-2xs text-text-tertiary">
										{tpl.values.map((v) => v.label).join(" · ")}
									</span>
									<Button
										size="sm"
										variant="outline"
										aria-label={t("useTemplateLabel", { template: tpl.label })}
										onClick={() => onTemplate(tpl)}
									>
										{t("useTemplate")}
									</Button>
								</span>
							</li>
						))}
					</ul>
					<Button size="sm" className="gap-1.5" onClick={onCreate}>
						<Plus className="size-3.5" aria-hidden />
						{t("create")}
					</Button>
				</>
			)}
		</div>
	);
}
