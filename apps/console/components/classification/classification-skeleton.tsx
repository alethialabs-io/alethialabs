"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Classification in its loading form (#6320, RUBRIC B2; org settings design 2026-12-31,
// rule S8), box for box against what the manager renders: the toolbar, then ONE of the manager's two
// bodies — the blank slate (no dimensions: the heading, the explainer and the starter-template cards)
// or the master/detail (the dimension rail and the selected dimension's detail pane). The words that do
// not depend on the data — "Several values per resource", "Values", "In use", "Read the guide" — are
// drawn as text; bars stand only where values go, so nothing moves when the data lands.
//
// WHICH BODY. A route skeleton is drawn before the taxonomy is read, and the two bodies share no
// geometry. So the skeleton reads what the browser ALREADY holds — the unsearched rail's first page,
// when this page was visited this session, else the unsearched taxonomy every classification picker
// shares (`dimensionsInput()`) — and draws that body with its real counts. With nothing cached it draws
// the blank slate: the state every org starts in.
//
// Each line of text is a line BOX at its rung (`h-[1lh]` under the same `text-ui-*` the real copy uses)
// with a bar inside it, so a line is exactly as tall as the line it stands for.

import { Skeleton } from "@repo/ui/skeleton";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { classificationPageKey, dimensionsInput } from "@/lib/query/use-classification-query";
import { orpc } from "@/lib/rpc/client";
import { CLASSIFICATION_TEMPLATES } from "./classification-templates";

/** The most rail rows / value rows drawn: past this the real list runs below the fold anyway. */
const MAX_ROWS = 8;

/** The blank slate's frame: shared with the manager's, so the two cannot drift apart. */
export const BLANK_FRAME = "rounded-md border border-dashed border-border-strong bg-surface p-7";

/** A starter-template card: shared with the manager's. */
export const TEMPLATE_CARD = "flex flex-col gap-2 rounded-lg border bg-surface-sunken px-4 py-3.5";

/** The parts of a cached dimension the detail pane's shape depends on. */
interface DimShape {
	description?: string | null;
	values: readonly unknown[];
	resourceCount: number;
}

/** What the skeleton knows before the page answers: the cached taxonomy and edit decision, if any. */
interface Known {
	dims: readonly DimShape[] | undefined;
	canEdit: boolean;
}

/**
 * The cached unsearched taxonomy and edit decision. Read only once hydrated: on the server and in the
 * render that hydrates its HTML the cache cannot be assumed to agree (`useHydrated`, #5786), so both
 * draw the default; a soft navigation — the case a route skeleton is for — is past hydration from its
 * first render.
 */
function useKnown(): Known {
	const hydrated = useHydrated();
	const queryClient = useQueryClient();
	if (!hydrated) return { dims: undefined, canEdit: true };
	const rail: unknown = queryClient.getQueryData(classificationPageKey({}));
	const dims =
		firstPageRows(rail) ?? queryClient.getQueryData(orpc.classification.dimensions.queryKey({ input: dimensionsInput() }));
	const canEdit = queryClient.getQueryData(orpc.classification.canEdit.queryKey({ input: undefined }));
	return { dims, canEdit: canEdit ?? true };
}

/** The rows of a cached rail walk's first page, or undefined when `rail` is not one. */
function firstPageRows(rail: unknown): DimShape[] | undefined {
	if (typeof rail !== "object" || rail === null || !("pages" in rail) || !Array.isArray(rail.pages)) return undefined;
	const first: unknown = rail.pages[0];
	if (typeof first !== "object" || first === null || !("rows" in first) || !Array.isArray(first.rows)) return undefined;
	return first.rows.filter(isDimShape);
}

/** Narrows a cached row to the parts of a dimension the skeleton draws from. */
function isDimShape(row: unknown): row is DimShape {
	return (
		typeof row === "object" &&
		row !== null &&
		"values" in row &&
		Array.isArray(row.values) &&
		"resourceCount" in row &&
		typeof row.resourceCount === "number"
	);
}

/** One line box at a text rung, with a bar of `width` inside it. */
function Line({ rung, width, className }: { rung: string; width: string; className?: string }) {
	return (
		<div className={cn("flex h-[1lh] items-center", rung, className)}>
			<Skeleton className={cn("h-3", width)} />
		</div>
	);
}

/** The route skeleton: the toolbar, then the body (see the file header for which body). */
export function ClassificationSkeleton() {
	const t = useTranslations("classification.toolbar");
	const { canEdit } = useKnown();
	return (
		<div aria-busy>
			{/* `ListToolbar`'s row: the search, then "Read the guide" and, for an editor, New dimension. */}
			<div aria-hidden className="mb-4 flex flex-wrap items-center gap-2.5">
				<Skeleton className="h-9 w-full rounded-sm sm:w-65" />
				<div className="ml-auto flex items-center gap-2.5">
					<span className="px-3 text-ui-md font-medium text-text-primary">{t("guide")}</span>
					{canEdit && <Skeleton className="h-8 w-36" />}
				</div>
			</div>
			<ClassificationBodySkeleton />
		</div>
	);
}

/** The manager's body while the taxonomy is unknown — the blank slate or the master/detail. */
export function ClassificationBodySkeleton() {
	const { dims, canEdit } = useKnown();
	const first = dims?.[0];
	if (!dims || !first) return <BlankSlateSkeleton canEdit={canEdit} />;
	return (
		<div
			aria-hidden
			data-testid="classification-skeleton-master-detail"
			className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[296px_1fr]"
		>
			<RailSkeleton rows={dims.length} />
			<DetailSkeleton dim={first} canEdit={canEdit} />
		</div>
	);
}

/** `TaxonomyBlankSlate`: the dashed frame, heading, explainer, template cards and Create. */
function BlankSlateSkeleton({ canEdit }: { canEdit: boolean }) {
	return (
		<div aria-hidden data-testid="classification-skeleton-blank" className={BLANK_FRAME}>
			<div className="max-w-[62ch]">
				<Line rung="text-ui-lg mb-1.5" width="h-4 w-44" />
				<div className="text-ui-md leading-relaxed">
					{["w-full", "w-full", "w-2/3"].map((w, i) => (
						<Line key={i} rung="" width={w} />
					))}
				</div>
			</div>
			{canEdit && (
				<>
					<ul className="m-0 my-5 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2">
						{CLASSIFICATION_TEMPLATES.map((tpl) => (
							<li key={tpl.key} data-skeleton-card="" className={TEMPLATE_CARD}>
								<Line rung="text-ui-md" width="w-28" />
								<Line rung="text-ui-xs" width="h-2.5 w-4/5" />
								<span className="flex items-center justify-between gap-2.5">
									<Skeleton className="h-2.5 w-40" />
									<Skeleton className="h-8 w-28" />
								</span>
							</li>
						))}
					</ul>
					<Skeleton className="h-8 w-44" />
				</>
			)}
		</div>
	);
}

/** `DimensionRail`: one two-line row per dimension, the label and key left, the two counts right. */
function RailSkeleton({ rows }: { rows: number }) {
	return (
		<ul data-testid="classification-skeleton-rail" className="m-0 list-none overflow-hidden rounded-lg border bg-surface p-0">
			{Array.from({ length: Math.min(rows, MAX_ROWS) }, (_, i) => (
				<li key={i} className="flex items-center gap-3 border-t px-3.5 py-2.5 first:border-t-0">
					<div className="min-w-0 flex-1">
						<Line rung="text-ui-md" width="w-28" />
						<Line rung="text-ui-2xs" width="h-2 w-20" />
					</div>
					<div className="grid justify-items-end">
						<Line rung="text-ui-xs" width="h-2.5 w-14" />
						<Line rung="text-ui-2xs" width="h-2 w-16" />
					</div>
				</li>
			))}
		</ul>
	);
}

/**
 * `DimensionDetail` for the dimension the page opens on: the header, the switch row, "Values" and one
 * row per value, the add box for an editor, and "In use".
 */
function DetailSkeleton({ dim, canEdit }: { dim: DimShape; canEdit: boolean }) {
	const t = useTranslations("classification");
	const values = Math.min(dim.values.length, MAX_ROWS);
	return (
		<div data-testid="classification-skeleton-detail" className="overflow-hidden rounded-lg border bg-surface">
			<div className="border-b px-5 py-4">
				<Line rung="text-ui-lg" width="h-4 w-40" />
				<Line rung="text-ui-xs mt-1" width="h-2.5 w-56" />
				{dim.description && <Line rung="text-ui-sm mt-2 leading-relaxed" width="w-80 max-w-full" />}
			</div>
			<div className="flex items-start justify-between gap-4 border-b px-5 py-3">
				<div>
					<div className="text-ui-sm font-medium text-text-primary">{t("multi.title")}</div>
					<Line rung="text-ui-xs" width="h-2.5 w-64" />
				</div>
				{canEdit ? <Skeleton className="h-5 w-9 rounded-full" /> : <Skeleton className="h-3 w-8" />}
			</div>
			<div className="px-5 pb-1.5 pt-2.5 text-ui-lg font-medium text-text-primary">{t("detail.values")}</div>
			<ul className="m-0 list-none p-0">
				{Array.from({ length: values }, (_, i) => (
					<li key={i} data-skeleton-value="" className="flex min-h-11 items-center gap-3 border-t px-5 py-1.5">
						<Line rung="text-ui-md flex-1" width="w-32" />
						<Skeleton className="h-3 w-20" />
						{canEdit && <Skeleton className="size-8" />}
					</li>
				))}
			</ul>
			{canEdit && (
				<div className="border-t px-5 py-3">
					<Skeleton className="h-[38px] w-full" />
				</div>
			)}
			<div className="border-t bg-surface-sunken px-5 pb-[18px] pt-3.5 text-ui-sm">
				<div className="text-ui-md font-medium text-text-primary">{t("inUse.label")}</div>
				<Line rung="mt-0.5" width="w-64 max-w-full" />
			</div>
		</div>
	);
}
