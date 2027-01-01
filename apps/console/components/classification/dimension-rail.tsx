"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The dimensions rail, the left column of the master/detail (org settings design 2026-12-31,
// classification Δ2). Each row is a real button that selects its dimension, named by what it shows:
// the label, the key, and its figures in one unit each ("4 values", "7 resources"). No "single"/"multi"
// mark (the switch in the detail says it), no list count above it (the list standard draws none).
//
// An editor can still drag a row to reorder the rail with a pointer; the keyboard way is the detail
// header's menu (Move up, Move down), so no handle or arrow is drawn here for a hint to point at.

import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import { useRef } from "react";
import type { DimensionDTO } from "@/app/server/actions/classification/dimensions";

/** Reorders `ids` by moving `dragId` to `targetId`'s slot. */
function moved(ids: string[], dragId: string, targetId: string): string[] {
	if (dragId === targetId) return ids;
	const next = ids.filter((i) => i !== dragId);
	const at = next.indexOf(targetId);
	next.splice(at, 0, dragId);
	return next;
}

/** The rail's props. */
interface DimensionRailProps {
	dims: DimensionDTO[];
	selectedId: string | null;
	onSelect: (id: string) => void;
	/** Drag-reorder is offered only to an editor over the whole, unsearched rail. */
	reorderable: boolean;
	onReorder: (ids: string[]) => void;
}

/** The dimensions rail. */
export function DimensionRail({ dims, selectedId, onSelect, reorderable: reorderableProp, onReorder }: DimensionRailProps) {
	const t = useTranslations("classification.count");
	const dragId = useRef<string | null>(null);
	const reorderable = reorderableProp && dims.length > 1;

	return (
		<ul className="m-0 list-none overflow-hidden rounded-lg border bg-surface p-0">
			{dims.map((d) => {
				const selected = d.id === selectedId;
				return (
					<li
						key={d.id}
						data-list-item=""
						draggable={reorderable}
						onDragStart={() => {
							dragId.current = d.id;
						}}
						onDragOver={(e) => reorderable && e.preventDefault()}
						onDrop={() => {
							if (reorderable && dragId.current && dragId.current !== d.id) {
								onReorder(
									moved(
										dims.map((x) => x.id),
										dragId.current,
										d.id,
									),
								);
							}
							dragId.current = null;
						}}
						className="border-t first:border-t-0"
					>
						<button
							type="button"
							aria-pressed={selected}
							onClick={() => onSelect(d.id)}
							className={cn(
								"flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
								selected && "bg-surface-muted",
							)}
						>
							<span className="min-w-0 flex-1">
								<span className="block truncate text-ui-md font-medium text-text-primary">{d.label}</span>
								<span className="block truncate font-mono text-ui-2xs text-text-tertiary">{d.key}</span>
							</span>
							<span className="shrink-0 text-right">
								<span className="block text-ui-xs text-text-secondary">{t("values", { count: d.values.length })}</span>
								<span className="block text-ui-2xs text-text-tertiary">{t("resources", { count: d.resourceCount })}</span>
							</span>
						</button>
					</li>
				);
			})}
		</ul>
	);
}
