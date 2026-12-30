"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs routes' `loading.tsx` (server components) render these with at most one boolean prop,
// which is all that crosses the boundary.

import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";
import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonLine } from "@/components/skeleton/skeleton-line";
import { cn } from "@repo/ui/utils";
import { SHELL_BLEED } from "@/components/shell/shell-metrics";
import { useSearchParams } from "next/navigation";
import { openingTab } from "@/components/jobs/workspace/pane-model";
import { usePaneOpening } from "@/components/jobs/workspace/pane-opening";
import { PaneSkeleton } from "@/components/jobs/workspace/pane-skeleton";
import { asWorkspaceTab } from "@/components/jobs/workspace/use-workspace-params";
import { JOB_VIEWPORT_HEIGHT, JOBS_TOOLBAR, WORKSPACE_CARD_MARGIN, WORKSPACE_INSET_TOP, WORKSPACE_INSET_X, WORKSPACE_LIST_WIDTH } from "@/components/jobs/workspace/layout";

/** How many row placeholders the skeleton draws: a screenful. */
const LIST_SKELETON_ROWS = 11;

/** The list's rows: two-line placeholders (icon, type and target; status and time). */
function RowsSkeleton() {
	return (
		<div data-slot="jobs-list-rows-skeleton">
			{Array.from({ length: LIST_SKELETON_ROWS }, (_, i) => (
				<div key={i} data-part="row" className="flex gap-2.5 border-b border-border/40 py-2 pr-3.5 pl-3">
					<Skeleton className="mx-0.5 mt-0.5 size-3.5 shrink-0" />
					<div className="flex flex-1 flex-col gap-0.5">
						<div style={{ width: `${55 + ((i * 13) % 30)}%` }}>
							<SkeletonLine className="text-ui-md" />
						</div>
						<div style={{ width: `${30 + ((i * 17) % 30)}%` }}>
							<SkeletonLine className="text-ui-sm" />
						</div>
					</div>
				</div>
			))}
		</div>
	);
}

/**
 * The loading form of the jobs workspace (`JobsClient`), in the order and the boxes it renders:
 *
 * - the frame: the workspace cancels the shell's padding and is one screen tall (`layout.ts`), so
 *   the skeleton does too and the swap does not shift;
 * - the one-row `ListToolbar` — the search, one placeholder per facet (Type, Status, Project on the
 *   org route only, Environment, Started by) and the one range control `JobsRangeControls` renders
 *   (the quick range). No count (the list standard carries no list sizes) and
 *   no description line (polish-wave spec §3, #7738);
 * - one bordered card inset from the sidebar (`WORKSPACE_CARD_MARGIN`): the list column (372px from
 *   1280, 300px at 1024, the whole width on a phone) of two-line row placeholders, and the pane beside
 *   it from `md`. The pane is the default view's job — the top of "Needs attention", which the page
 *   opens from its first paint (components/jobs/workspace/auto-open.ts) — drawn as `PaneSkeleton` in
 *   that job's tabs and opening tab, from the opening the route's layout read (`PaneOpeningProvider`).
 *   With no opening (nothing needs attention, or the read failed) the pane is empty, as the page's is.
 *
 * `showProject` is false on a project's own jobs route, which drops the Project facet exactly as
 * `JobsClient` does when given a `projectId`.
 */
export function JobsListSkeleton({ showProject = true }: { showProject?: boolean }) {
	const opening = usePaneOpening();
	const asked = asWorkspaceTab(useSearchParams().get("tab"));
	return (
		<div
			className={cn("flex flex-col", SHELL_BLEED, JOB_VIEWPORT_HEIGHT)}
			aria-busy
			inert
			data-slot="jobs-list-skeleton"
		>
			<div className={cn("shrink-0 pb-3", WORKSPACE_INSET_X, WORKSPACE_INSET_TOP)}>
				<ListToolbarSkeleton className={JOBS_TOOLBAR} facets={showProject ? 5 : 4} dateRange={1} actions={1} />
			</div>
			<div className={cn("flex min-h-0 flex-1 overflow-hidden rounded-lg border bg-surface", WORKSPACE_CARD_MARGIN)}>
				<div className={cn("shrink-0 overflow-hidden border-r border-border/40", WORKSPACE_LIST_WIDTH)}>
					<RowsSkeleton />
				</div>
				<div className="min-w-0 flex-1 max-md:hidden">
					{opening && <PaneSkeleton tabs={opening.tabs} tab={openingTab(opening, asked)} note={opening.note} />}
				</div>
			</div>
		</div>
	);
}

/**
 * The loading form of a job as a page (`/~/jobs/<id>`): the list as its 56px rail of type icons,
 * and the pane's skeleton beside it (`PaneSkeleton`, the pane's own loading form).
 *
 * The pane draws THIS job's tab row and the tab it opens on — the link's `?tab=` when the job has
 * it, else its default — from the opening the route's layout read (`PaneOpeningProvider`), with the
 * requester's note box when it opens on a request that carries one (`PaneOpening.note`). Without
 * one (the job could not be read; the page then answers with its own refusal or 404) it is the
 * full row over text lines.
 */
export function JobsFocusSkeleton() {
	const opening = usePaneOpening();
	const asked = asWorkspaceTab(useSearchParams().get("tab"));
	return (
		<div
			className={cn("flex flex-col", SHELL_BLEED, JOB_VIEWPORT_HEIGHT)}
			aria-busy
			inert
			data-slot="job-detail-skeleton"
		>
			<div className={cn("flex min-h-0 flex-1 overflow-hidden rounded-lg border bg-surface", WORKSPACE_CARD_MARGIN, WORKSPACE_INSET_TOP)}>
				<div className="w-14 shrink-0 overflow-hidden border-r border-border/40 max-md:hidden" data-slot="jobs-rail-skeleton">
					{Array.from({ length: LIST_SKELETON_ROWS }, (_, i) => (
						<div key={i} className="flex justify-center border-b border-border/40 py-2.5">
							<Skeleton className="size-4" />
						</div>
					))}
				</div>
				<div className="min-w-0 flex-1">
					{opening ? <PaneSkeleton tabs={opening.tabs} tab={openingTab(opening, asked)} note={opening.note} /> : <PaneSkeleton />}
				</div>
			</div>
		</div>
	);
}
