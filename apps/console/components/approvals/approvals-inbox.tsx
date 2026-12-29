"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE APPROVALS INBOX (approvals final design 2026-12-26, direction A as the page): the rail — Waiting on
// you · On others · Decided — beside the open request. Waiting is sorted by time left. Deciding moves to
// the next request with a one-line notice that clears itself after 6 s. On the console list standard end
// to end (lib/query/README.md): a filter store mirrored into the URL, the normalized query as the key,
// server-side tabs, filters and facets over the unfiltered universe (`approvals.inbox`), keyset paging,
// the previous rows kept and dimmed while a new filter loads, and no count anywhere.
//
// The open request is in the URL (`?selected=<id>`, or `?change=<id>` for an access change), so a link,
// a refresh and Back reproduce it. On a narrow screen the rail is the page and the open request
// replaces it, with a way back.
//
// THE KEYS (§7, lib/shortcuts/registry.ts): J/K (and ↑/↓ in the list) move, ↵ in the list opens the
// full review, A approves, D denies, C copies the link, `/` searches, `?` lists them. None acts while a field has focus or a dialog is open,
// and none completes a destroy or a release.

import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { RegionError } from "@repo/ui/region-error";
import { cn } from "@repo/ui/utils";
import { CircleCheck, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { RegionRefusal } from "@/components/errors/region-refusal";
import { ListFooter } from "@/components/list/list-footer";
import { useViewer } from "@/components/providers/viewer-provider";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { accessChangeReviewPath, approvalReviewPath } from "@/lib/approvals/paths";
import type { InboxRow } from "@/lib/queries/approvals-inbox";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { hrefWithParamPatch, SELECTION_PARAM, selectionFromUrl } from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import {
	SHORTCUT_APPROVALS_APPROVE,
	SHORTCUT_APPROVALS_COPY,
	SHORTCUT_APPROVALS_DENY,
	SHORTCUT_APPROVALS_HELP,
	SHORTCUT_LIST_NEXT,
	SHORTCUT_LIST_PREVIOUS,
} from "@/lib/shortcuts/registry";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";
import { useApprovalsFilters } from "@/lib/stores/use-approvals-filters";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import type { DecisionHandle } from "./approval-decision";
import { ApprovalPane, type PaneSelection } from "./approval-pane";
import { ApprovalRail } from "./approval-rail";
import { approvalTitle } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";
import { approvalToolbarFacets } from "./approvals-facets";
import { ApprovalsKeys } from "./approvals-keys";
import {
	activeApprovalFilters,
	APPROVALS_PARAM_NAMES,
	CHANGE_PARAM,
	DEFAULT_APPROVALS_FILTERS,
	type InboxTab,
	inboxTabOf,
	normalizeApprovalsQuery,
} from "./approvals-query";
import type { LinkCopyHandle } from "./link-copy";
import { APPROVAL_PANE_MEASURE, APPROVALS_SPLIT, APPROVALS_LIST, APPROVALS_WIDE_QUERY } from "./layout";

/** The minimum height of the inbox's whole-region states, so a state change does not jump the page. */
const REGION = "min-h-[60vh]";

/** The width at which the rail and the open request sit side by side (Tailwind's `lg`). */
const WIDE = APPROVALS_WIDE_QUERY;

/** How long the "Approved … Next request" notice stays. */
const NOTICE_MS = 6000;

/** Subscribes to the wide-layout media query. */
function subscribeWide(onChange: () => void): () => void {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
	const query = window.matchMedia(WIDE);
	query.addEventListener("change", onChange);
	return () => query.removeEventListener("change", onChange);
}

/** Whether the rail and the pane sit side by side; true on the server, so the first paint is the wide one. */
function useWide(): boolean {
	return useSyncExternalStore(
		subscribeWide,
		() => (typeof window.matchMedia === "function" ? window.matchMedia(WIDE).matches : true),
		() => true,
	);
}

/** The URL params that name the open request, for a row. */
function selectionParams(row: InboxRow | null): Record<string, string | null> {
	if (row === null) return { [SELECTION_PARAM]: null, [CHANGE_PARAM]: null };
	return row.kind === "access" ? { [SELECTION_PARAM]: null, [CHANGE_PARAM]: row.id } : { [SELECTION_PARAM]: row.id, [CHANGE_PARAM]: null };
}

/** The inbox: toolbar, rail, the open request, and the keys. */
export function ApprovalsInbox() {
	const orgSlug = useActiveOrgSlug();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const { viewer } = useViewer();
	const wide = useWide();
	const t = useTranslations("approvals.inbox");
	const tf = useTranslations("approvals.facets");
	const words = useApprovalWords();

	const filters = useApprovalsFilters((s) => s.filters);
	const set = useApprovalsFilters((s) => s.set);
	const replace = useApprovalsFilters((s) => s.replace);
	const { inputRef, shortcut } = useListSearchShortcut();
	// A filter or tab change drops the open request: it was chosen under the old filters.
	const urlRead = useFilterUrlSync(useApprovalsFilters, DEFAULT_APPROVALS_FILTERS, APPROVALS_PARAM_NAMES, {
		resetParams: [SELECTION_PARAM, CHANGE_PARAM],
	});
	// Only TYPING waits: a search the link carried lands in the key at once (`urlRead`).
	const debouncedSearch = useDebouncedValue(filters.search, 250, { urlRead });
	const view = useMemo(() => ({ ...filters, search: debouncedSearch }), [filters, debouncedSearch]);
	const query = useMemo(() => normalizeApprovalsQuery(view), [view]);
	const list = useKeysetList(orpc.approvals.inbox, query);
	const tab: InboxTab = inboxTabOf(filters.view);
	const decides = list.facets?.viewerDecides ?? true;

	// A viewer who decides nothing has no "Waiting on you": their Waiting tab is On others.
	useEffect(() => {
		if (!decides && filters.view === "mine") set("view", "others");
	}, [decides, filters.view, set]);

	const selectedId = selectionFromUrl(searchParams);
	const changeId = selectionFromUrl(searchParams, CHANGE_PARAM);
	const selection: PaneSelection | null = selectedId
		? { kind: "approval", id: selectedId }
		: changeId
			? { kind: "access", id: changeId }
			: null;
	const openId = selection?.id ?? null;

	const decisionRef = useRef<DecisionHandle>(null);
	const copyRef = useRef<LinkCopyHandle>(null);
	const openedAt = useRef(0);
	useEffect(() => {
		openedAt.current = Date.now();
	}, [openId]);

	const [keysOpen, setKeysOpen] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (noticeTimer.current) clearTimeout(noticeTimer.current);
	}, []);

	/** Writes view params, leaving the filters and every other param alone. */
	const patchUrl = (patch: Record<string, string | null>) => {
		router.replace(hrefWithParamPatch(pathname, searchParams.toString(), patch), { scroll: false });
	};
	const open = (row: InboxRow | null) => {
		patchUrl(selectionParams(row));
		if (row) document.querySelector(`[data-row-id="${row.id}"]`)?.scrollIntoView({ block: "nearest" });
	};

	// Wide: something is always open while the tab has rows — the first, soonest to expire.
	const first = list.rows[0] ?? null;
	// …and it is open from the FIRST paint, not once the effect below has written it into the URL: the
	// server renders the wide layout and prefetches that row's reads (approvals-prefetch.ts), so the
	// pane paints with the decision in it. Below the wide breakpoint its column is hidden by CSS until a
	// row is chosen, and once the client knows it is narrow nothing is implied at all.
	const implied: PaneSelection | null =
		selection === null && wide && first !== null ? { kind: first.kind, id: first.id } : null;
	const shown = selection ?? implied;
	useEffect(() => {
		if (!wide || !urlRead || list.isPending || list.isPlaceholderData || openId !== null || first === null) return;
		router.replace(hrefWithParamPatch(pathname, searchParams.toString(), selectionParams(first)), { scroll: false });
	}, [wide, urlRead, list.isPending, list.isPlaceholderData, openId, first, router, pathname, searchParams]);

	/** `↵` on the open request: its full review, on its own page (Back returns here). */
	const review = (row: InboxRow) =>
		router.push(row.kind === "access" ? accessChangeReviewPath(orgSlug, row.id) : approvalReviewPath(orgSlug, row.id));

	const index = openId === null ? -1 : list.rows.findIndex((r) => r.id === openId);
	const neighbour = (delta: 1 | -1): InboxRow | null => list.rows[index + delta] ?? null;
	const step = (delta: 1 | -1) => {
		const next = index === -1 ? first : neighbour(delta);
		if (next) open(next);
		else if (delta === 1 && list.hasMore) list.loadMore();
	};
	const nextRow = neighbour(1) ?? neighbour(-1);

	const onDecided = (decision: "approve" | "reject") => {
		const current = index === -1 ? null : (list.rows[index] ?? null);
		const title = current ? (current.kind === "access" ? current.feature_label : approvalTitle(current, words)) : "";
		const nextTitle = nextRow ? (nextRow.kind === "access" ? nextRow.feature_label : approvalTitle(nextRow, words)) : null;
		const values = { title, next: nextTitle ?? "", hasNext: nextTitle ? "yes" : "no" };
		setNotice(decision === "approve" ? t("approvedNotice", values) : t("deniedNotice", values));
		if (noticeTimer.current) clearTimeout(noticeTimer.current);
		noticeTimer.current = setTimeout(() => setNotice(null), NOTICE_MS);
		// The decided row leaves this tab; the next one opens (on a phone, back to the list).
		open(wide ? nextRow : null);
	};

	useShortcut(SHORTCUT_LIST_NEXT, () => step(1));
	useShortcut(SHORTCUT_LIST_PREVIOUS, () => step(-1));
	useShortcut(SHORTCUT_APPROVALS_APPROVE, () => decisionRef.current?.approve());
	useShortcut(SHORTCUT_APPROVALS_DENY, () => decisionRef.current?.deny());
	useShortcut(SHORTCUT_APPROVALS_COPY, () => copyRef.current?.copy());
	useShortcut(SHORTCUT_APPROVALS_HELP, () => setKeysOpen(true));

	const firstPageFailed = list.query.isError && list.query.data === undefined;
	const refusal = firstPageFailed ? readRefusalOf(list.query.error) : null;
	const busy = !urlRead || list.isPending || list.isPlaceholderData || filters.search !== debouncedSearch;
	const filtered = activeApprovalFilters(filters) > 0;
	const hrefOf = (sel: PaneSelection) =>
		`/${orgSlug}/~/approvals?${new URLSearchParams({
			...(tab === "mine" ? {} : { view: tab }),
			...(sel.kind === "access" ? { [CHANGE_PARAM]: sel.id } : { [SELECTION_PARAM]: sel.id }),
		}).toString()}`;

	if (refusal) return <RegionRefusal className={REGION} refusal={refusal} subject={t("subject")} />;
	if (firstPageFailed) {
		return (
			<RegionError className={REGION} title={t("loadFailedTitle")} description={t("loadFailedDescription")} onRetry={() => void list.query.refetch()} />
		);
	}
	// A brand-new org: nothing has ever asked. The one place that says what reaches this page.
	if (!list.isPending && list.universeEmpty === true && !filtered && selection === null) {
		return (
			<EmptyState
				className={REGION}
				data-state="first-run"
				icon={<ShieldCheck />}
				level={2}
				title={t("emptyTitle")}
				description={t("emptyDescription")}
				action={
					// Connectors' Add connection picker, on its agents (#7625): every app Alethia knows, with its setup.
					<Button size="sm" nativeButton={false} render={<Link href={`/${orgSlug}/~/connectors?kind=agents&add=1`} />}>
						{t("connectAgent")}
					</Button>
				}
			/>
		);
	}

	const empty = filtered ? (
		<div data-state="no-match" className="p-4">
			<FilterEmpty level={2} noun={t("noun")} title={t("noMatch")} clearLabel={t("clearFilters")} onClear={() => replace({ ...DEFAULT_APPROVALS_FILTERS, view: filters.view })} />
		</div>
	) : (
		<EmptyState
			className="px-4 py-10"
			data-state={tab === "decided" ? "nothing-decided" : "nothing-waiting"}
			icon={<CircleCheck />}
			level={2}
			title={tab === "decided" ? t("nothingDecidedTitle") : tab === "others" ? t("nothingOthersTitle") : t("nothingWaitingTitle")}
			description={tab === "mine" ? t("nothingWaitingDescription") : undefined}
			action={
				tab === "mine" ? (
					<Button variant="outline" size="sm" onClick={() => set("view", "others")}>
						{t("seeOthers")}
					</Button>
				) : undefined
			}
		/>
	);

	return (
		<div className="space-y-4" aria-busy={busy}>
			<ListToolbar
				search={{
					value: filters.search,
					onChange: (value) => set("search", value),
					placeholder: t("searchPlaceholder"),
					ariaLabel: t("searchLabel"),
					inputRef,
					shortcut,
				}}
				facets={approvalToolbarFacets(filters, set, list.facets ?? undefined, words, tf)}
				reset={{ count: activeApprovalFilters(filters), onReset: () => replace({ ...DEFAULT_APPROVALS_FILTERS, view: filters.view }) }}
				actions={<ApprovalsKeys open={keysOpen} onOpenChange={setKeysOpen} />}
			/>
			<p role="status" className={cn("text-ui-sm text-text-primary", !notice && "sr-only")} data-slot="approvals-notice">
				{notice}
			</p>
			<div className={APPROVALS_SPLIT}>
				{/* The previous rows stay, dimmed, while a new filter's first page loads (lib/query/README.md). */}
				<div className={cn(APPROVALS_LIST, selection !== null && "hidden md:block", list.isPlaceholderData && "opacity-60")}>
					<ApprovalRail
						tab={!decides && tab === "mine" ? "others" : tab}
						decides={decides}
						onTab={(next) => set("view", next)}
						list={list}
						selectedId={openId}
						viewerId={viewer?.id ?? null}
						onOpen={open}
						onReview={review}
						onStep={step}
						empty={empty}
						footer={<ListFooter list={list} />}
					/>
				</div>
				<div className={cn(APPROVAL_PANE_MEASURE, selection === null && "hidden md:block")}>
					{shown ? (
						<ApprovalPane
							key={`${shown.kind}:${shown.id}`}
							selection={shown}
							orgSlug={orgSlug}
							href={hrefOf(shown)}
							decisionRef={decisionRef}
							copyRef={copyRef}
							openedAt={openedAt}
							onDecided={onDecided}
							onNext={nextRow ? () => open(nextRow) : undefined}
							onBack={wide ? undefined : () => open(null)}
						/>
					) : null}
				</div>
			</div>
		</div>
	);
}
