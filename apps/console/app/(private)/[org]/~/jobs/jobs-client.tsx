"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Jobs list — the console filter standard (#578): zustand store + URL sync, server-side
// filtering + facet counts (`jobs.page`), the normalized query in the TanStack key, and
// keepPreviousData dimming instead of client-side .filter() over the whole cache. Paged by the
// list standard's keyset contract (#7483): `useKeysetList` + `<DataTable keyset>` + its
// `ListFooter`, so every job in the scope is reachable by scrolling, and no count is shown.
//
// THE PAGE IS THE SPLIT TRIAGE WORKSPACE of the Jobs final design (2026-12-26, §0–§1): the list on
// the left — a listbox of two-line rows in groups: Needs attention (the first page's pinned read,
// ranked by lib/jobs/attention.ts), Running now, then one group per day with passed scheduled
// checks folded (`checks=1`) — and the selected job's pane on the right (`?job=`). "Open as a page"
// (E) moves to `/~/jobs/<id>`, where this same component draws the list as a 56px rail beside the
// pane (`focusJobId`). The filters ride along both ways, so the rail is the list that was on screen.
//
// A dialog is in the link too (`confirm=`): opening one pushes a history entry, so Back closes it.
//
// LIVE. A job that changes is a `jobs` hint on the org's change stream, which invalidates
// `orpc.jobs.page.key()` — a prefix of this list's infinite key (lib/query/topics.ts). TanStack then
// re-reads the loaded pages in order from page one, each with the cursor the page before it now
// ends on, so a job inserted at the top shifts the boundaries instead of breaking them; the join
// keeps each job id once (`useKeysetList`), so a job seen on two pages mid-refetch is drawn once.

import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { useDefaultJob } from "@/components/jobs/workspace/auto-open";
import { JobList } from "@/components/jobs/workspace/job-list";
import { JobPane } from "@/components/jobs/workspace/job-pane";
import { JobsKeyHints, JobsKeys } from "@/components/jobs/workspace/jobs-keys";
import { patchWorkspaceParams, useWorkspaceParams, type WorkspaceConfirm } from "@/components/jobs/workspace/use-workspace-params";
import { JOB_VIEWPORT_HEIGHT, JOBS_TOOLBAR, WORKSPACE_CARD_MARGIN, WORKSPACE_INSET_TOP, WORKSPACE_INSET_X, WORKSPACE_LIST_WIDTH, WORKSPACE_SCROLL } from "@/components/jobs/workspace/layout";
import { ListFooter } from "@/components/list/list-footer";
import { StaleRefreshNotice } from "@/components/list/stale-refresh-notice";
import { JobsRangeControls, jobsToolbarFacets } from "@/components/jobs/jobs-facets";
import { DEFAULT_JOBS_FILTERS, jobsRangeWindow, normalizeJobsQuery } from "@/components/jobs/jobs-query";
import { displayName } from "@/lib/user-display";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { useMembersQuery } from "@/lib/query/use-activity-query";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { orpc } from "@/lib/rpc/client";
import { projectHref } from "@/lib/routing";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useJobsFilters } from "@/lib/stores/use-jobs-filters";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { ClipboardList } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { cn } from "@repo/ui/utils";
import { SHELL_BLEED } from "@/components/shell/shell-metrics";

/**
 * The jobs workspace. Filters live in the jobs filter store (URL-synced, the date range included);
 * rows and facet counts come from `jobs.page` (server-side filtering — the standard), one keyset
 * page at a time.
 *
 * Pass `projectId` for a project's own list. The project is then the list's SCOPE, not a filter:
 * the read counts its facets inside that project, the Project facet is dropped, and a project with
 * no jobs gets its own first-run state.
 *
 * Pass `focusJobId` on the job's own page (`/~/jobs/<id>`): the list is a rail and the job fills the
 * rest.
 *
 * `defaultJobId` is the job the route chose for an arrival with no `?job=` (the top row of "Needs
 * attention", its pane prefetched): the default view opens it (components/jobs/workspace/auto-open.ts).
 */
export function JobsClient({
	projectId,
	focusJobId,
	defaultJobId = null,
}: { projectId?: string; focusJobId?: string; defaultJobId?: string | null } = {}) {
	const router = useRouter();
	const t = useTranslations("jobs.list");
	const tFacets = useTranslations("jobs");
	const orgSlug = useActiveOrgSlug();
	const { project: projectSlug } = useParams<{ project?: string }>();

	// The console filter standard: store + URL sync. Every filter is in the store, so the link
	// carries the whole view and one reset clears all of it.
	const filters = useJobsFilters((s) => s.filters);
	const set = useJobsFilters((s) => s.set);
	const reset = useJobsFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	const urlRead = useFilterUrlSync(useJobsFilters, DEFAULT_JOBS_FILTERS);
	// Search stays responsive (bound to filters.search) but only re-keys the query after a
	// 300ms pause — the input recomputes the memo on every keystroke, yet the normalized
	// object (and so the structural TanStack key) is stable until the debounced value moves.
	const debouncedSearch = useDebouncedValue(filters.search, 300, { urlRead });

	// The window the range controls SHOW. A preset is resolved against one instant taken at mount:
	// resolved per render its `to` would move every time. The READ resolves the preset itself.
	const [mountedAt] = useState(() => new Date());
	const range = useMemo(() => jobsRangeWindow(filters.range, mountedAt), [filters.range, mountedAt]);

	// The normalized query IS the key: equal filters hit the cache, and the route's server component
	// builds the same object from the same link, so first paint is the prefetched answer. A change of
	// filters is a new key, so the walk restarts at page one; the cursor is the infinite query's page
	// param and never part of this object.
	const view = useMemo(() => ({ ...filters, search: debouncedSearch }), [filters, debouncedSearch]);
	const input = useMemo(() => normalizeJobsQuery(view, projectId), [view, projectId]);
	const list = useKeysetList(orpc.jobs.page, input);
	const rows = list.rows;
	const facets = list.facets ?? undefined;

	// Author names resolve through the cached members query (the facet carries ids); counts come
	// from the unfiltered facet universe.
	const membersQuery = useMembersQuery();
	const members = membersQuery.data;
	const memberById = useMemo(() => new Map((members ?? []).map((m) => [m.userId, m])), [members]);
	// A members read that FAILED leaves every name an id; the pane says so with a retry (RUBRIC B4). A
	// refusal (a role that may not list members) is not a failure and says nothing.
	const retryAuthors =
		membersQuery.isError && members === undefined && readRefusalOf(membersQuery.error) === null
			? () => void membersQuery.refetch()
			: undefined;
	/** An author id's display name, or the id until the members have loaded. */
	const authorLabel = (userId: string): string => {
		const m = memberById.get(userId);
		return m ? displayName({ name: m.name, username: m.username, email: m.email }) : userId;
	};

	// The view's own URL state beside the filters: which job is selected, its tab and dialog, and
	// whether the scheduled checks are unfolded (`?job=`, `?tab=`, `?confirm=`, `?checks=1`).
	const params = useWorkspaceParams();
	const search = useSearchParams();
	const focus = focusJobId !== undefined;
	// The arrival's default job, drawn from the first paint and then written to the address bar in
	// place; a deliberate close, a choice or a queued job dismisses it (auto-open.ts).
	const hrefWith = params.hrefWith;
	const writeDefault = useCallback(
		(jobId: string) => window.history.replaceState(null, "", hrefWith({ job: jobId })),
		[hrefWith],
	);
	const fallback = useDefaultJob({ arrival: defaultJobId, linked: params.job, focus }, writeDefault);
	const selectedId = focusJobId ?? params.job ?? fallback.jobId;
	// Below `md` the default pane is the server's guess at a width it cannot see: hidden by CSS, with
	// the list beside it left in view, until the client drops it.
	const implicit = fallback.implicit && selectedId === fallback.jobId;

	/** This view's query string with a patch applied, for the other route (list ↔ page). */
	const queryWith = (patch: Parameters<typeof patchWorkspaceParams>[1]): string => {
		const qs = patchWorkspaceParams(new URLSearchParams(search.toString()), patch).toString();
		return qs ? `?${qs}` : "";
	};
	const listPath = `/${orgSlug}/~/jobs`;
	/** The job as a page, carrying the filters so its rail is the list that was on screen. */
	const pageHref = (jobId: string) => `${listPath}/${jobId}${queryWith({ job: null, confirm: null })}`;

	// A click selects with a history entry (Back returns to the previous job); a J/K step replaces
	// it, so walking the list does not fill the history. On the page route the selection IS the path.
	const handleSelect = (jobId: string, how: "click" | "key") => {
		fallback.dismiss();
		if (focus) {
			const href = `${listPath}/${jobId}${queryWith({ tab: null, confirm: null, find: null, resource: null, show: null })}`;
			if (how === "click") router.push(href, { scroll: false });
			else router.replace(href, { scroll: false });
			return;
		}
		params.set({ job: jobId }, { push: how === "click" });
	};

	/** E: from the list to the job as a page, and back to the list with the job still selected. */
	const toggleFocus = () => {
		if (!selectedId) return;
		if (focus) router.push(`${listPath}${queryWith({ job: selectedId, confirm: null })}`, { scroll: false });
		else router.push(pageHref(selectedId), { scroll: false });
	};

	// A dialog opened from this view pushed its own entry, so closing it goes Back to the entry
	// without it; one that arrived in the link has no entry of ours behind it and is replaced away.
	const pushedConfirm = useRef(false);
	const setConfirm = (confirm: WorkspaceConfirm | null) => {
		if (confirm !== null) {
			pushedConfirm.current = true;
			params.set({ confirm }, { push: true });
		} else if (pushedConfirm.current) {
			pushedConfirm.current = false;
			router.back();
		} else params.set({ confirm: null });
	};

	/** A re-plan or a deploy queued a job: select it, as a page when we are one. */
	const onQueued = (jobId: string) => {
		fallback.dismiss();
		pushedConfirm.current = false;
		if (focus) router.push(pageHref(jobId), { scroll: false });
		else params.set({ job: jobId, confirm: null }, { push: true });
	};

	// `universeEmpty` is the facet pass's answer about the SCOPE — the org, or this project —
	// whatever the filters: true means the scope has no jobs at all (first run). Jobs that exist but
	// are all excluded by the filters are a distinct "no match" state — never the same copy as first
	// run. Both are read only once the first page has landed.
	const firstRun = !focus && !list.isPending && list.universeEmpty === true;
	const noMatch = !list.isPending && list.universeEmpty === false && rows.length === 0;
	// The list is BUSY while what it shows may not answer the URL and the bar: before the link has
	// been read into the store, before the first answer, while the rows are the previous query's
	// placeholder, and while a typed search is still inside its debounce — the runners list's rule
	// (#4980). Before the first answer this page renders the bar over an EMPTY table with no count,
	// which reads exactly like a project with no jobs; `aria-busy` is what tells the two apart, for
	// assistive tech and for the audit's F8–F9 read, which scored `/[org]/[project]/jobs` as a
	// zero-row list while its fetch was still queued (#5045).
	const busy = !urlRead || list.isPending || list.isPlaceholderData || filters.search !== debouncedSearch;

	// A refusal is not a failure and neither is an empty list (RUBRIC B4). Only a read with nothing
	// to show reaches these: a failed REFRESH behind rows already on screen is the table's own
	// stale notice, and a failed LATER page is the footer's retry line (`DataTable` `keyset`).
	const firstPageFailed = list.query.isError && list.query.data === undefined;
	// On the job's own page the list is only a rail: its failure must not hide the job, so the rail
	// stays empty instead and the pane answers for itself.
	const refusal = firstPageFailed && !focus ? readRefusalOf(list.query.error) : null;
	const failed = firstPageFailed && !focus && refusal === null;

	return (
		<div
			className={cn("flex flex-col", SHELL_BLEED, JOB_VIEWPORT_HEIGHT)}
			aria-busy={busy}
			data-slot="jobs-workspace"
		>
			{refusal ? (
				<RegionRefusal className="min-h-[60vh]" refusal={refusal} subject={t("refusalSubject")} />
			) : failed ? (
				// A failed read must NOT fall through to the empty state — that would tell the user
				// they have no jobs when the request failed.
				<RegionError
					className="min-h-[60vh]"
					title={t("failedTitle")}
					description={t("failedDescription")}
					onRetry={() => void list.query.refetch()}
				/>
			) : firstRun ? (
				projectId ? (
					<EmptyState
						className="min-h-[60vh]"
						data-state="first-run"
						icon={<ClipboardList />}
						level={2}
						title={t("projectEmptyTitle")}
						description={t("projectEmptyDescription")}
						action={
							projectSlug ? (
								<Button
									variant="outline"
									size="sm"
									nativeButton={false}
									render={<Link href={projectHref(orgSlug, projectSlug)} />}
								>
									{t("openArchitecture")}
								</Button>
							) : undefined
						}
					/>
				) : (
					<EmptyState
						className="min-h-[60vh]"
						data-state="first-run"
						icon={<ClipboardList />}
						level={2}
						title={t("emptyTitle")}
						description={t("emptyDescription")}
						action={
							<Button variant="outline" size="sm" nativeButton={false} render={<Link href={`/${orgSlug}/~/new`} />}>
								{t("createProject")}
							</Button>
						}
					/>
				)
			) : (
				<>
					{/* One row: search, facets, range, Reset · N. No count (lib/query/README.md →
					    "Counts") and no description line (polish-wave spec §3). Not on the page
					    route: there the list is a rail, and the filters it carries are the link's. */}
					{!focus && (
					<div className={cn("shrink-0 pb-3", WORKSPACE_INSET_X, WORKSPACE_INSET_TOP)}>
					<ListToolbar
						className={JOBS_TOOLBAR}
						search={{
							value: filters.search,
							onChange: (v) => set("search", v),
							placeholder: projectId ? t("searchPlaceholderProject") : t("searchPlaceholder"),
							ariaLabel: t("searchLabel"),
							inputRef,
							shortcut,
						}}
						facets={jobsToolbarFacets({ filters, set, facets, authorLabel, showProject: !projectId, t: tFacets })}
						dateRange={<JobsRangeControls filters={filters} set={set} range={range} />}
						reset={{ count: countActiveFilters(filters, DEFAULT_JOBS_FILTERS), onReset: reset }}
						actions={<JobsKeys />}
					/>
					</div>
					)}

					{noMatch && !focus ? (
						<FilterEmpty className="min-h-[50vh]" level={2} noun={t("noun")} onClear={reset} />
					) : (
						// ONE bordered card holding the list and the pane (the approved mockup's `.ws`, fidelity
						// audit JOB-4), inset from the sidebar and below the toolbar; not a sheet glued to the
						// sidebar. On the page route the toolbar is gone, so the card takes the top inset itself.
						<div
							className={cn(
								"flex min-h-0 flex-1 overflow-hidden rounded-lg border bg-surface",
								WORKSPACE_CARD_MARGIN,
								focus && WORKSPACE_INSET_TOP,
							)}
							data-slot="jobs-card"
						>
							{/* The list: 372px at 1440, 300px at 1024, a 56px rail on the page route,
							    and the whole width on a phone until a job is chosen. keepPreviousData:
							    the previous filters' rows stay visible, dimmed, while a filter change
							    fetches its first page (the standard's isPlaceholderData rule). */}
							<div
								className={cn(
									"flex min-h-0 shrink-0 flex-col border-r border-border/40 transition-opacity",
									focus ? "w-14" : WORKSPACE_LIST_WIDTH,
									selectedId && !focus && !implicit && "max-md:hidden",
									focus && "max-md:hidden",
									list.isPlaceholderData && "opacity-60",
								)}
							>
								{list.query.isError && list.query.data !== undefined && !focus && (
									<StaleRefreshNotice slot="jobs-list-stale" onRetry={() => void list.query.refetch()} className="border-b px-4 py-1.5" />
								)}
								<div className={cn("min-h-0 flex-1", WORKSPACE_SCROLL)}>
									<JobList
										list={list}
										selectedId={selectedId}
										onSelect={handleSelect}
										authorLabel={authorLabel}
										showProject={!projectId}
										checksOpen={params.checks}
										onToggleChecks={() => params.set({ checks: !params.checks })}
										rail={focus}
									/>
									{!focus && (
										<div className="border-t border-border/40 px-3 py-3 empty:hidden">
											<ListFooter list={list} />
										</div>
									)}
								</div>
							</div>
							{/* The pane. Keyed by the job, so moving to another job starts its log and
							    its dialogs afresh. */}
							<div className={cn("min-w-0 flex-1", (!selectedId || implicit) && "max-md:hidden")}>
								{selectedId ? (
									<JobPane
										key={selectedId}
										jobId={selectedId}
										org={orgSlug}
										focus={focus}
										tab={params.tab}
										onTab={(tab) => params.set({ tab })}
										confirm={params.confirm}
										onConfirm={setConfirm}
										onToggleFocus={toggleFocus}
										onClose={() => {
											fallback.dismiss();
											params.set({ job: null }, { push: true });
										}}
										onQueued={onQueued}
										authorLabel={authorLabel}
										onRetryAuthors={retryAuthors}
									/>
								) : (
									<PaneEmpty quiet={list.rows.every((r) => r.status !== "QUEUED" && r.status !== "CLAIMED" && r.status !== "PROCESSING") && !(list.pinned?.attention.length)} />
								)}
							</div>
						</div>
					)}
				</>
			)}
		</div>
	);
}

/**
 * The pane before a job is chosen: what choosing one does — or, when nothing runs and nothing needs
 * anyone, that the list is quiet — as the approved mockup's `.pn-empty` draws it (fidelity audit
 * JOB-10): a plain centred sentence, one line under it, and the keys that move through the list.
 */
function PaneEmpty({ quiet }: { quiet: boolean }) {
	const t = useTranslations("jobs.pane");
	return (
		<EmptyState
			className="h-full [&_[data-slot=empty-description]]:max-w-[46ch] [&_[data-slot=empty-description]]:text-ui-md [&_[data-slot=empty-title]]:text-ui-lg"
			// Not "nothing here": the list beside it answered. The audit's family B reads this marker.
			data-empty="prompt"
			level={2}
			title={quiet ? t("quietTitle") : t("chooseTitle")}
			description={quiet ? t("quietDescription") : t("chooseDescription")}
			action={<JobsKeyHints />}
		/>
	);
}
