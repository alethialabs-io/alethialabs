"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The selected dimension's detail pane (org settings design 2026-12-31, classification Δ2, Δ3, Δ6):
//
//   · the header: label, key and what it applies to, description; for an editor an "Edit" button and a
//     "…" menu (Move up, Move down, Delete dimension), never a pencil-and-bin pair;
//   · the switch row, NAMED AFTER THE SETTING ("Several values per resource") with one sentence under it
//     saying what the current value does; a viewer reads "On" or "Off" as text, not a faded switch;
//   · the values: each with its count ("3 resources", "Not used"; the count opens the per-kind modal)
//     and, for an editor, a "…" menu (Edit value, Move up, Move down, Delete value). No usage bars: the
//     number is the answer. Dragging a row still reorders it for a pointer; the menu is the keyboard way;
//   · the add-value box, for an editor;
//   · "In use": one sentence, "7 resources: 4 environments, 3 projects".
//
// A write's refusal is shown beside the control that made it (a `RegionNotice` in problem ink under the
// switch row, the values, or the add box), never only in a toast at the corner of the screen.

import { Button } from "@repo/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { Switch } from "@repo/ui/switch";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useRef, useState } from "react";
import type { DimensionDTO, ValueDTO } from "@/app/server/actions/classification/dimensions";
import { settingsControl, settingsControlSize } from "@/components/settings/settings-ui";
import { RegionNotice, type RegionNoticeHandle } from "@/lib/actions/region-notice";
import { orpc } from "@/lib/rpc/client";
import { movedBy } from "./move-buttons";
import { useKindWords } from "./resource-kind-labels";

/** Reorders `ids` by moving `dragId` to `targetId`'s slot. */
function moved(ids: string[], dragId: string, targetId: string): string[] {
	if (dragId === targetId) return ids;
	const next = ids.filter((i) => i !== dragId);
	const at = next.indexOf(targetId);
	next.splice(at, 0, dragId);
	return next;
}

/** One value row: the label and slug, the count that opens the usage modal, and the editor's menu. */
function ValueRow({
	value,
	canEdit,
	draggable,
	onDragStart,
	onDrop,
	onMoveUp,
	onMoveDown,
	onDrill,
	onEdit,
	onDelete,
}: {
	value: ValueDTO;
	canEdit: boolean;
	draggable: boolean;
	onDragStart: () => void;
	onDrop: () => void;
	/** Absent at the top of the list, or when the list cannot be reordered. */
	onMoveUp?: () => void;
	/** Absent at the bottom of the list, or when the list cannot be reordered. */
	onMoveDown?: () => void;
	onDrill: () => void;
	onEdit: () => void;
	onDelete: () => void;
}) {
	const t = useTranslations("classification");
	return (
		<li
			draggable={draggable}
			onDragStart={onDragStart}
			onDragOver={(e) => draggable && e.preventDefault()}
			onDrop={onDrop}
			className="flex min-h-11 items-center gap-3 border-t px-5 py-1.5"
		>
			<span className="min-w-0 flex-1 truncate text-ui-md text-text-primary">
				{value.label} <span className="font-mono text-ui-2xs text-text-tertiary">{value.value}</span>
			</span>
			{value.assignmentCount > 0 ? (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					onClick={onDrill}
					aria-label={t("value.openUsage", { label: value.label, count: value.assignmentCount })}
					className="text-ui-sm font-medium text-text-primary"
				>
					{t("count.resources", { count: value.assignmentCount })}
				</Button>
			) : (
				<span className="px-3 text-ui-sm text-text-secondary">{t("value.notUsed")}</span>
			)}
			{canEdit && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button variant="ghost" size="icon-sm" aria-label={t("value.actionsFor", { label: value.label })}>
								<MoreHorizontal aria-hidden />
							</Button>
						}
					/>
					<DropdownMenuContent align="end" className="min-w-40">
						<DropdownMenuItem onSelect={onEdit}>{t("value.edit")}</DropdownMenuItem>
						{onMoveUp && <DropdownMenuItem onSelect={onMoveUp}>{t("value.moveUp")}</DropdownMenuItem>}
						{onMoveDown && <DropdownMenuItem onSelect={onMoveDown}>{t("value.moveDown")}</DropdownMenuItem>}
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive" onSelect={onDelete}>
							{t("value.delete")}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</li>
	);
}

/**
 * "In use": where the dimension is used, as one sentence from the per-kind read
 * (`classification.dimensionBreakdown`, prefetched by the route for the dimension the page opens on).
 * The total is the rail's own count, so the line and the rail cannot disagree.
 */
function InUse({ dim }: { dim: DimensionDTO }) {
	const t = useTranslations("classification");
	const kinds = useKindWords();
	const { data, isPending, isError, refetch } = useQuery(
		orpc.classification.dimensionBreakdown.queryOptions({ input: { dimensionId: dim.id } }),
	);
	let line: ReactNode;
	if (dim.resourceCount === 0) {
		line = <span className="text-text-secondary">{t("inUse.none")}</span>;
	} else if (isPending) {
		line = (
			<span className="flex h-[1lh] items-center" aria-hidden>
				<Skeleton className="h-3 w-64 max-w-full" />
			</span>
		);
	} else if (isError) {
		line = (
			<span role="alert" className="flex flex-wrap items-center gap-3 text-destructive">
				{t("inUse.error")}
				<Button variant="outline" size="xs" onClick={() => void refetch()}>
					{t("inUse.retry")}
				</Button>
			</span>
		);
	} else {
		line = (
			<span className="text-text-primary">
				{t("inUse.summary", {
					resources: t("count.resources", { count: dim.resourceCount }),
					kinds: kinds.list(data ?? []),
				})}
			</span>
		);
	}
	return (
		<div className="border-t bg-surface-sunken px-5 pb-[18px] pt-3.5 text-ui-sm">
			<div className="text-ui-md font-medium text-text-primary">{t("inUse.label")}</div>
			<div className="mt-0.5">{line}</div>
		</div>
	);
}

/**
 * The add-value box. What was typed is cleared only once the value exists: a refused add (shown under
 * the box) leaves the text to correct and send again (F-14).
 */
function AddValue({ onAdd, region }: { onAdd: (label: string) => Promise<boolean>; region: RegionNoticeHandle }) {
	const t = useTranslations("classification.add");
	const [label, setLabel] = useState("");
	const [pending, setPending] = useState(false);

	/** Sends the typed label, once. */
	const submit = async () => {
		const v = label.trim();
		if (!v || pending) return;
		setPending(true);
		try {
			if (await onAdd(v)) setLabel("");
		} finally {
			setPending(false);
		}
	};

	return (
		<div className="grid gap-2 border-t px-5 py-3">
			<div className="flex items-center gap-2">
				<input
					aria-label={t("label")}
					value={label}
					autoComplete="off"
					onChange={(e) => {
						setLabel(e.target.value);
						region.clear();
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							void submit();
						}
					}}
					disabled={pending}
					placeholder={t("placeholder")}
					className={cn(settingsControl, settingsControlSize, "flex-1")}
				/>
				{label.trim() || pending ? (
					<Button type="button" variant="outline" onClick={() => void submit()} pending={pending}>
						{pending ? t("pending") : t("submit")}
					</Button>
				) : null}
			</div>
			<RegionNotice handle={region} />
		</div>
	);
}

/** The switch, with its own pending state, named by the row's title. */
function MultiSwitch({ multi, labelledBy, describedBy, onToggle }: {
	multi: boolean;
	labelledBy: string;
	describedBy: string;
	onToggle: () => Promise<void>;
}) {
	const [pending, setPending] = useState(false);
	return (
		<Switch
			checked={multi}
			disabled={pending}
			aria-labelledby={labelledBy}
			aria-describedby={describedBy}
			onCheckedChange={async () => {
				setPending(true);
				try {
					await onToggle();
				} finally {
					setPending(false);
				}
			}}
		/>
	);
}

/** Where each of the pane's writes shows its refusal. */
export interface DetailRegions {
	multi: RegionNoticeHandle;
	values: RegionNoticeHandle;
	add: RegionNoticeHandle;
}

/** The detail pane's props. */
interface DimensionDetailProps {
	dim: DimensionDTO;
	canEdit: boolean;
	/** Values can be reordered: an editor, not searching. */
	reorderable: boolean;
	onEditDimension: () => void;
	onDeleteDimension: () => void;
	/** Moves the dimension one place in the rail; absent at that end, or when it cannot move. */
	onMoveDimensionUp?: () => void;
	onMoveDimensionDown?: () => void;
	onToggleMulti: () => Promise<void>;
	onReorderValues: (ids: string[]) => void;
	/** Resolves true once the value exists, false when it was refused. */
	onAddValue: (label: string) => Promise<boolean>;
	onEditValue: (value: ValueDTO) => void;
	onDeleteValue: (value: ValueDTO) => void;
	onDrill: (value: ValueDTO) => void;
	regions: DetailRegions;
}

/** The selected dimension's detail pane. */
export function DimensionDetail({
	dim,
	canEdit,
	reorderable,
	onEditDimension,
	onDeleteDimension,
	onMoveDimensionUp,
	onMoveDimensionDown,
	onToggleMulti,
	onReorderValues,
	onAddValue,
	onEditValue,
	onDeleteValue,
	onDrill,
	regions,
}: DimensionDetailProps) {
	const t = useTranslations("classification");
	const kinds = useKindWords();
	const dragId = useRef<string | null>(null);
	const multiTitleId = useId();
	const multiHintId = useId();
	const canReorder = canEdit && reorderable && dim.values.length > 1;
	const ids = dim.values.map((x) => x.id);
	const applies =
		dim.appliesTo.length === 0
			? t("detail.appliesToAll")
			: t("detail.appliesToKinds", { kinds: dim.appliesTo.map((k) => kinds.name(k)).join(", ") });

	return (
		<div className="overflow-hidden rounded-lg border bg-surface">
			<div className="flex items-start justify-between gap-4 border-b px-5 py-4">
				<div className="min-w-0">
					<SectionHeading level={2} title={dim.label} />
					<div className="mt-1 font-mono text-ui-xs text-text-tertiary">
						{dim.key} · {applies}
					</div>
					{dim.description && (
						<p className="m-0 mt-2 max-w-[60ch] text-ui-sm leading-relaxed text-text-secondary">{dim.description}</p>
					)}
				</div>
				{canEdit && (
					<div className="flex shrink-0 items-center gap-1">
						<Button type="button" variant="outline" size="sm" onClick={onEditDimension}>
							{t("detail.edit")}
						</Button>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button variant="ghost" size="icon-sm" aria-label={t("detail.moreFor", { label: dim.label })}>
										<MoreHorizontal aria-hidden />
									</Button>
								}
							/>
							<DropdownMenuContent align="end" className="min-w-44">
								{onMoveDimensionUp && (
									<DropdownMenuItem onSelect={onMoveDimensionUp}>{t("detail.moveUp")}</DropdownMenuItem>
								)}
								{onMoveDimensionDown && (
									<DropdownMenuItem onSelect={onMoveDimensionDown}>{t("detail.moveDown")}</DropdownMenuItem>
								)}
								{(onMoveDimensionUp || onMoveDimensionDown) && <DropdownMenuSeparator />}
								<DropdownMenuItem variant="destructive" onSelect={onDeleteDimension}>
									{t("detail.deleteDimension")}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				)}
			</div>

			<div className="border-b px-5 py-3">
				<div className="flex items-start justify-between gap-4">
					<div className="min-w-0">
						<div id={multiTitleId} className="text-ui-sm font-medium text-text-primary">
							{t("multi.title")}
						</div>
						<div id={multiHintId} className="text-ui-xs text-text-secondary">
							{dim.multi ? t("multi.on") : t("multi.off")}
						</div>
					</div>
					{canEdit ? (
						<MultiSwitch multi={dim.multi} labelledBy={multiTitleId} describedBy={multiHintId} onToggle={onToggleMulti} />
					) : (
						<span className="shrink-0 text-ui-sm text-text-primary">
							{dim.multi ? t("multi.stateOn") : t("multi.stateOff")}
						</span>
					)}
				</div>
				<RegionNotice handle={regions.multi} className="mt-2" />
			</div>

			<div className="px-5 pb-1.5 pt-2.5">
				<SectionHeading level={3} title={t("detail.values")} />
			</div>
			{dim.values.length === 0 ? (
				<p className="m-0 border-t px-5 py-3 text-ui-sm text-text-secondary">
					{canEdit ? t("detail.noValuesEdit") : t("detail.noValuesView")}
				</p>
			) : (
				<ul className="m-0 list-none p-0">
					{dim.values.map((v, i) => (
						<ValueRow
							key={v.id}
							value={v}
							canEdit={canEdit}
							draggable={canReorder}
							onDragStart={() => {
								dragId.current = v.id;
							}}
							onDrop={() => {
								if (canReorder && dragId.current && dragId.current !== v.id) {
									onReorderValues(moved(ids, dragId.current, v.id));
								}
								dragId.current = null;
							}}
							onMoveUp={canReorder && i > 0 ? () => onReorderValues(movedBy(ids, v.id, -1)) : undefined}
							onMoveDown={canReorder && i < ids.length - 1 ? () => onReorderValues(movedBy(ids, v.id, 1)) : undefined}
							onDrill={() => onDrill(v)}
							onEdit={() => onEditValue(v)}
							onDelete={() => onDeleteValue(v)}
						/>
					))}
				</ul>
			)}
			{regions.values.problem && (
				<div className="px-5 pb-3">
					<RegionNotice handle={regions.values} />
				</div>
			)}

			{canEdit && <AddValue onAdd={onAddValue} region={regions.add} />}

			<InUse dim={dim} />
		</div>
	);
}
