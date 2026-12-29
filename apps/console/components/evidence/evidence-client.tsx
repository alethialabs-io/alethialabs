"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page (chain of custody, approved 2026-12-26): the environment list on the left, the
// selected environment's chain on the right, and the windows over both. It answers three questions —
// "is anything out of line, and what do I do?", "prove production is what we approved", and "what has
// never been verified?" — without a page title, a count or a stat strip.
//
// THE LIST is the console list standard, both halves: the filters are server-side (`evidence.page`
// filters, orders attention-first and pages on the server; facets are counted over the unfiltered
// universe) and the paging is a keyset walk (`useKeysetList` + `ListFooter`). The filters are a
// URL-synced zustand store (`search`, `state`, `project`, `cloud`).
//
// THE VIEW is the address too (components/evidence/evidence-url.ts): `env=` selects an environment
// (default: the first row), `open=` and its params open a window. Selecting a row and opening a window
// PUSH a history entry, so Back returns to what was there; a change inside a window (a segment)
// REPLACES it. The address is written with the History API, not a router navigation, so the server
// route does not re-render; Next keeps `useSearchParams` in step with those calls.
//
// FOUR RENDERS, NEVER CONFUSED: the panes (or onboarding / no-match); the skeleton while the read has
// not answered; the refusal when the read router said FORBIDDEN; the region error, with a retry, when
// the read failed. A refresh that fails behind rows keeps them and says they may be out of date.

import { ORPCError } from "@orpc/client";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { Button } from "@repo/ui/button";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { RegionError } from "@repo/ui/region-error";
import { cn } from "@repo/ui/utils";
import { Activity, Cloud, FolderGit2, PackageOpen } from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { ListFooter } from "@/components/list/list-footer";
import { StaleRefreshNotice } from "@/components/list/stale-refresh-notice";
import { DEFAULT_EVIDENCE_FILTERS } from "@/components/evidence/evidence-query";
import { EVIDENCE_LIST, EVIDENCE_PANE, EVIDENCE_PANE_MEASURE, EVIDENCE_SPLIT } from "@/components/evidence/layout";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceQuery } from "@/lib/query/use-evidence-query";
import { hrefWithParamPatch, type ParamPatch } from "@/lib/query/view-url-params";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useEvidenceFilters } from "@/lib/stores/use-evidence-filters";
import { EnvChain } from "./chain/env-chain";
import { EnvList } from "./env-list";
import { EVIDENCE_EMPTY_CARD, EvidenceForbidden, EvidenceOnboarding } from "./evidence-empty";
import { isStateKey } from "./evidence-derive";
import { EvidenceSkeleton } from "./evidence-skeleton";
import { atPatch, closePatch, envParam, type ModalKey, openPatch, readView, selectPatch } from "./evidence-url";
import { EvidenceModals } from "./modals/evidence-modals";

/** The params a filter change makes meaningless: the selection belongs to the old result. */
const FILTER_RESET_PARAMS = ["env", "open", "phase", "check", "mode", "job", "from"] as const;

/** Writes a param patch to the address: a new history entry (`push`) or in place (`replace`). */
function writeUrl(patch: ParamPatch, how: "push" | "replace"): void {
	const href = hrefWithParamPatch(window.location.pathname, window.location.search, patch);
	if (how === "push") window.history.pushState(null, "", href);
	else window.history.replaceState(null, "", href);
}

/** Whether a read failed because the read router REFUSED it (a typed FORBIDDEN, lib/rpc/base.ts). */
function isForbiddenRead(error: unknown): boolean {
	return error instanceof ORPCError && error.defined && error.code === "FORBIDDEN";
}

/** The row `env=` names among the loaded rows, else the first row. */
function selectedRow(rows: readonly EvidenceListRow[], env: string | null): EvidenceListRow | null {
	if (env) {
		const hit = rows.find((r) => matchesEnv(r, env));
		if (hit) return hit;
	}
	return rows[0] ?? null;
}

/** Whether `env` (a `project/environment` param, or an environment id from a link elsewhere) names `row`. */
function matchesEnv(row: EvidenceListRow, env: string): boolean {
	return envParam(row) === env || row.environmentId === env;
}

/** The Evidence page client (data comes hydrated from the route's prefetch). */
export function EvidenceClient() {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("evidence.page");
	const tf = useTranslations("evidence.facets");
	const filters = useEvidenceFilters((s) => s.filters);
	const set = useEvidenceFilters((s) => s.set);
	const reset = useEvidenceFilters((s) => s.reset);
	const { inputRef, shortcut } = useListSearchShortcut();
	const urlRead = useFilterUrlSync(useEvidenceFilters, DEFAULT_EVIDENCE_FILTERS, undefined, {
		retiredParams: ["stages", "status", "providers", "selected", "tab"],
		resetParams: FILTER_RESET_PARAMS,
	});
	const list = useEvidenceQuery(urlRead);
	const { rows, facets, universeEmpty, isPlaceholderData } = list;
	const { isError, error, refetch } = list.query;
	const searchParams = useSearchParams();
	const view = readView(searchParams);
	// One clock for the page, so "ends in 2 days" and the markers agree with each other: the instant the
	// list was read. It used to be read from `Date.now()` in a lazy state initialiser, once on the server and again in
	// the browser, so every relative phrase under it could differ between the two renders (React #418,
	// #10220). The read's `dataUpdatedAt` is dehydrated with the data, so both renders see the same one.
	// Undefined only before the first read, when there are no rows to word.
	const now = list.query.dataUpdatedAt ?? 0;

	if (facets === null || universeEmpty === null) {
		if (isError && isForbiddenRead(error)) return <EvidenceForbidden />;
		if (isError) {
			return (
				<RegionError
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => refetch()}
				/>
			);
		}
		return <EvidenceSkeleton />;
	}

	if (universeEmpty) return <EvidenceOnboarding org={org} />;

	const activeFilters = countActiveFilters(filters, DEFAULT_EVIDENCE_FILTERS);
	const selected = selectedRow(rows, view.env);
	const select = (row: EvidenceListRow) => writeUrl(selectPatch(envParam(row)), "push");
	const open = (modal: ModalKey, extra: Record<string, string> = {}) => {
		const env: ParamPatch = selected ? { env: envParam(selected) } : {};
		writeUrl({ ...env, ...openPatch(modal, extra) }, "push");
	};

	return (
		<div className="pb-20">
			<ListToolbar
				search={{
					value: filters.search,
					onChange: (value) => set("search", value),
					placeholder: t("searchPlaceholder"),
					inputRef,
					shortcut,
				}}
				facets={[
					{
						label: tf("state"),
						icon: Activity,
						options: facets.stateOptions.map((o) => ({
							value: o.value,
							label: isStateKey(o.value) ? tf(`stateOption.${o.value}`) : o.label,
							count: o.count,
						})),
						value: filters.state,
						onChange: (next) => set("state", next),
					},
					{
						label: tf("project"),
						icon: FolderGit2,
						options: facets.projectOptions.map((o) => ({ value: o.value, label: o.label, count: o.count })),
						value: filters.project,
						onChange: (next) => set("project", next),
					},
					{
						label: tf("cloud"),
						icon: Cloud,
						options: facets.cloudOptions.map((o) => ({ value: o.value, label: o.label, count: o.count })),
						value: filters.cloud,
						onChange: (next) => set("cloud", next),
					},
				]}
				reset={{ count: activeFilters, onReset: reset }}
				// The page's one export (SPEC §1): every environment you can see, as of today. The ⋯ menu
				// offers the open environment alone as a scope of the same window.
				actions={
					selected ? (
						<Button variant="outline" size="sm" onClick={() => open("export", { scope: "prod" })}>
							<PackageOpen aria-hidden />
							{t("exportProof")}
						</Button>
					) : null
				}
			/>

			{isError ? (
				<StaleRefreshNotice
					slot="evidence-stale"
					className="mb-2.5 rounded-md border px-3 py-1.5"
					onRetry={() => void refetch()}
				/>
			) : null}

			{rows.length === 0 ? (
				<FilterEmpty className={EVIDENCE_EMPTY_CARD} noun={t("noun")} onClear={reset} />
			) : (
				<div
					aria-busy={isPlaceholderData || undefined}
					className={cn(
						EVIDENCE_SPLIT,
						"overflow-hidden rounded-lg border border-border bg-surface transition-opacity",
						isPlaceholderData && "opacity-60",
					)}
				>
					<div className={EVIDENCE_LIST}>
						<EnvList
							rows={rows}
							selectedId={selected?.id ?? null}
							now={now}
							onSelect={select}
							footer={<ListFooter list={list} />}
						/>
					</div>
					<div className={EVIDENCE_PANE}>
						<div className={EVIDENCE_PANE_MEASURE}>
							{selected ? (
								<EnvChain
									key={selected.id}
									row={selected}
									org={org}
									now={now}
									at={view.at}
									onOpen={open}
									onAsOf={(day) => writeUrl(atPatch(day), "push")}
								/>
							) : null}
						</div>
					</div>
				</div>
			)}

			<EvidenceModals
				// A window opens over the environment the address names, never over a stand-in: a link
				// to an environment not among the loaded rows opens nothing rather than another's receipt.
				row={selected && (!view.env || matchesEnv(selected, view.env)) ? selected : null}
				org={org}
				view={view}
				now={now}
				onClose={() => writeUrl(closePatch(), "push")}
				onOpen={open}
				onPatch={(patch) => writeUrl(patch, "replace")}
				onAsOf={(day) => writeUrl(atPatch(day), "push")}
			/>
		</div>
	);
}
