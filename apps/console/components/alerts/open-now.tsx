"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · Open now (alerts final design §1 A + C, §3, §5; P2-1). The org's unresolved alerts on
// top of the page, latest activity first, each saying where it is, who was told, and where it stands.
//
// - The list is a `listbox` with ONE tab stop (roving tabindex). `j`/`k`/arrows move the focus, `↵`
//   or a click opens the in-place preview, `a` acknowledges, `s` snoozes 4 hours, `e` resolves, `x`
//   selects, `Esc` closes the preview. The keys are answered only while focus is inside the list, so
//   they never fire while someone types in the filter or a dialog.
// - Every key is also a visible button: row actions show on hover or focus; on the focused row they
//   move into the preview, with their key next to them.
// - Acknowledge and snooze come with Undo (a server-side reopen); resolve does not, because a
//   resolved alert is closed at its on-call destinations too and cannot be reopened in place.
// - Resolved alerts of the last 7 days sit behind one disclosure, keyset-paged like every list.
// - Nothing sits there for nothing: no count, no banner; the aside appears only when there are open
//   alerts, and the bulk bar only while something is selected.

import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/ui/collapsible";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { Bell, Check, ChevronRight, Clock, FolderGit2, Keyboard, Radio, Siren } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { acknowledgeAlerts, reopenAlerts, resolveAlerts, snoozeAlerts } from "@/app/server/actions/alerts";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { DEFAULT_OPEN_FILTERS, normalizeOpenQuery, OPEN_URL_PARAMS, SEARCH_DEBOUNCE } from "@/components/alerts/alerts-query";
import { SEVERITY_TIER } from "@/components/alerts/severity";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { resolvedReasonKey, titleDetail, useAlertAge, useAlertSubjectText, useTimelineWhen } from "@/components/alerts/alerts-labels";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { MAP_SIGNALS } from "@/lib/alerts/map-catalogue";
import { ListFooter } from "@/components/list/list-footer";
import { DESTINATION_FAILING_KEY } from "@/lib/alerts/signals";
import { snoozeChoices } from "@/lib/alerts/triage";
import { dateLocaleFor } from "@/i18n/locales";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { alertsKeys, useAlertsUndo } from "@/lib/query/use-alerts-query";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import type { OpenAlertRow } from "@/lib/queries/alerts-open";
import { orpc } from "@/lib/rpc/client";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useAlertOpenFilters } from "@/lib/stores/use-alerts-filters";
import { useRelativeTime } from "@/components/time/relative-time";

/** The URL key of the resolved disclosure (§4). */
const HISTORY_PARAM = "history";

/** The Open now section: the unresolved alerts, their preview and triage, and the resolved disclosure. */
export function OpenNow({
	canRespond,
	watching,
}: {
	canRespond: boolean;
	/**
	 * How many of the org's rules are on (the built-in one aside), or null while unknown. It, not
	 * whether an alert ever existed, decides the empty state: rules that are on and have matched
	 * nothing yet are the quiet state, not "nothing is watching".
	 */
	watching: number | null;
}) {
	const rel = useRelativeTime();
	const headlineOf = useAlertHeadline();
	const t = useTranslations("alerts.open");
	const locale = dateLocaleFor(useLocale());
	const tm = useTranslations("alerts.map");
	// The filters live in the URL (§4): a pasted link restores them. Search and facets narrow both
	// the open list and the resolved disclosure.
	const filters = useAlertOpenFilters((st) => st.filters);
	const setFilter = useAlertOpenFilters((st) => st.set);
	const resetFilters = useAlertOpenFilters((st) => st.reset);
	const urlRead = useFilterUrlSync(useAlertOpenFilters, DEFAULT_OPEN_FILTERS, OPEN_URL_PARAMS);
	const search = useDebouncedValue(filters.search, SEARCH_DEBOUNCE, { urlRead });
	const openQuery = useMemo(() => normalizeOpenQuery({ ...filters, search }, "open"), [filters, search]);
	const resolvedQuery = useMemo(() => normalizeOpenQuery({ ...filters, search }, "resolved"), [filters, search]);
	const open = useKeysetList(orpc.alerts.open, openQuery);
	// The resolved disclosure is `?history=1`, so Back and a pasted link reopen it.
	const params = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const historyOpen = params.get(HISTORY_PARAM) === "1";
	/** Opens or closes the resolved disclosure in the URL. */
	const setHistoryOpen = (next: boolean) => {
		const q = new URLSearchParams(params);
		if (next) q.set(HISTORY_PARAM, "1");
		else q.delete(HISTORY_PARAM);
		const qs = q.toString();
		router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
	};
	const resolved = useKeysetList(orpc.alerts.open, resolvedQuery, { enabled: historyOpen });
	// The page's only list, so its search owns the shortcut whenever the page is open.
	const { inputRef, shortcut } = useListSearchShortcut();
	const filtering = countActiveFilters(filters, DEFAULT_OPEN_FILTERS) > 0;
	const [focus, setFocus] = useState(-1);
	const [previewId, setPreviewId] = useState<string | null>(null);
	const overlay = useAlertsOverlay();
	const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
	const rowRefs = useRef<(HTMLDivElement | null)[]>([]);

	const invalidates = alertsKeys();
	const undo = useAlertsUndo();
	// Acknowledge and snooze take rows out of the list, so each offers Undo, which reopens the rows
	// it changed at the server.
	const ack = useActionMutation(acknowledgeAlerts, {
		invalidates,
		subject: (v) => `alerts-ack:${v.ids.join(",")}`,
		outcome: {
			on: "undoable",
			say: (r) => t("acknowledged", { n: r.changed.length }),
			undo: (r) => undo(() => reopenAlerts({ ids: r.changed })),
		},
	});
	const snooze = useActionMutation(snoozeAlerts, {
		invalidates,
		subject: (v) => `alerts-snooze:${v.ids.join(",")}`,
		outcome: {
			on: "undoable",
			say: (r, v) => t("snoozed", { n: r.changed.length, until: formatRecentDate(v.until, "datetime", undefined, undefined, locale) }),
			undo: (r) => undo(() => reopenAlerts({ ids: r.changed })),
		},
	});
	// Resolve has no Undo: the row leaving the list is the confirmation, and a resolve also closes
	// the incident at on-call destinations, which a reopen here would not bring back.
	const resolve = useActionMutation(resolveAlerts, { invalidates, outcome: { on: "screen" } });

	const rows = open.rows;
	const facets = open.facets;
	// Only when there is something to filter (§1): an org with no alert at all has no toolbar.
	const showToolbar =
		open.universeEmpty === false && (filtering || rows.length > 0 || (facets?.severity.length ?? 0) > 0);
	const missed = useMemo(() => rows.filter((a) => a.told.some((d) => d.outcome === "failed")).length, [rows]);

	/** Acknowledges `ids`. */
	const acknowledge = (ids: string[]) => ack.mutate({ ids });
	/** Snoozes `ids` until `until`. */
	const snoozeUntil = (ids: string[], until: Date) => snooze.mutate({ ids, until: until.toISOString() });
	/** Resolves `ids`. */
	const resolveIds = (ids: string[]) => resolve.mutate({ ids });

	/** Moves the roving focus to row `i` (clamped) and focuses it. */
	const moveTo = (i: number) => {
		if (rows.length === 0) return;
		const next = Math.max(0, Math.min(rows.length - 1, i));
		setFocus(next);
		rowRefs.current[next]?.focus();
	};

	/** The list's keys (§5): answered only while focus is on a row. */
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const current = rows[focus];
		const key = event.key;
		const handled = () => {
			event.preventDefault();
			event.stopPropagation();
		};
		if (key === "j" || key === "ArrowDown") return handled(), moveTo(focus + 1);
		if (key === "k" || key === "ArrowUp") return handled(), moveTo(focus - 1);
		if (key === "Home") return handled(), moveTo(0);
		if (key === "End") return handled(), moveTo(rows.length - 1);
		if (key === "?") return handled(), overlay.go({ keys: "1" });
		if (key === "Escape" && previewId) return handled(), setPreviewId(null);
		if (key === "Escape") {
			handled();
			const active = event.currentTarget.ownerDocument.activeElement;
			if (active instanceof HTMLElement) active.blur();
			return;
		}
		if (!current) return;
		if (key === "Enter") return handled(), setPreviewId(previewId === current.id ? null : current.id);
		if (key === "x" && canRespond) return handled(), toggle(current.id);
		if (!canRespond) return;
		if (key === "a" && current.status === "open") return handled(), acknowledge([current.id]);
		if (key === "s") return handled(), snoozeUntil([current.id], snoozeChoices(new Date())[1].until);
		if (key === "e" && resolvableByHand(current)) return handled(), resolveIds([current.id]);
	};

	/** Adds or removes `id` from the selection. */
	const toggle = (id: string) =>
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	// The list's one tab stop: the focused row, or the first when that row has left the list.
	const tabStop = focus >= 0 && focus < rows.length ? focus : 0;

	/** Runs a bulk action over the selection, then clears it. */
	const onSelection = (run: (ids: string[]) => void) => {
		run(chosen);
		setSelected(new Set());
	};

	const chosen = rows.filter((a) => selected.has(a.id)).map((a) => a.id);

	const aside =
		rows.length > 0 ? (missed > 0 ? t("asideMissed", { n: missed }) : t("asideReachedEveryone")) : undefined;

	return (
		<section id="open" aria-labelledby="alerts-open-now" className="scroll-mt-4 space-y-3">
			{/* Toolbar first, then the heading with its aside on the same line (alerts final design §1). */}
			{showToolbar && (
				<ListToolbar
					search={{
						value: filters.search,
						onChange: (value) => setFilter("search", value),
						placeholder: t("searchPlaceholder"),
						inputRef,
						shortcut,
					}}
					facets={[
						{
							label: t("facetSeverity"),
							icon: Siren,
							options: (facets?.severity ?? []).map((o) => ({
								value: o.value,
								label: isSeverityKey(o.value) ? t(`severity.${o.value}`) : o.value,
								count: o.count,
							})),
							value: filters.severity,
							onChange: (next) => setFilter("severity", next),
						},
						{
							label: t("facetProject"),
							icon: FolderGit2,
							options: (facets?.project ?? []).map((o) => ({ value: o.value, label: o.label ?? o.value, count: o.count })),
							value: filters.project,
							onChange: (next) => setFilter("project", next),
						},
						{
							label: t("facetSignal"),
							icon: Radio,
							options: (facets?.signal ?? []).map((o) => {
								const sig = MAP_SIGNALS.find((m) => m.key === o.value);
								return { value: o.value, label: sig ? tm(`signal.${sig.id}`) : o.value, count: o.count };
							}),
							value: filters.signal,
							onChange: (next) => setFilter("signal", next),
						},
					]}
					reset={{ count: countActiveFilters(filters, DEFAULT_OPEN_FILTERS), onReset: resetFilters }}
					actions={
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={t("keyboardHelp")}
							title={t("keyboardHelp")}
							onClick={() => overlay.go({ keys: "1" })}
						>
							<Keyboard aria-hidden />
						</Button>
					}
				/>
			)}
			<SectionHeading
				id="alerts-open-now"
				title={t("title")}
				actions={aside ? <p className="text-ui-sm text-text-secondary">{aside}</p> : undefined}
				className="items-baseline"
			/>
			{open.isPending ? (
				<div className="space-y-2" aria-busy="true">
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
				</div>
			) : open.query.isError && rows.length === 0 ? (
				<RegionError title={t("loadFailed")} onRetry={() => void open.query.refetch()} />
			) : rows.length === 0 ? (
				filtering ? (
					<EmptyState
						className="border"
						title={t("noMatchTitle")}
						description={t("noMatchBody")}
						action={
							<Button size="sm" variant="outline" onClick={resetFilters}>
								{t("clearFilters")}
							</Button>
						}
					/>
				) : watching === 0 ? (
					<EmptyState className="border" icon={<Bell />} title={t("freshTitle")} description={t("freshBody")} />
				) : (
					<EmptyState
						className="border"
						icon={<Check />}
						title={t("quietTitle")}
						description={watching === null ? t("quietBody") : t("quietWatching", { n: watching })}
					/>
				)
			) : (
				<div
					role="listbox"
					aria-label={t("listLabel")}
					onKeyDown={onKeyDown}
					className={cn("divide-y divide-border rounded-md border border-border", open.isPlaceholderData && "opacity-60")}
				>
					{rows.map((a, i) => (
						<OpenAlertItem
							key={a.id}
							alert={a}
							ref={(el) => {
								rowRefs.current[i] = el;
							}}
							tabIndex={i === tabStop ? 0 : -1}
							focused={focus === i}
							previewing={previewId === a.id}
							selected={selected.has(a.id)}
							selecting={chosen.length > 0}
							canRespond={canRespond}
							onFocus={() => setFocus(i)}
							onOpen={() => setPreviewId(previewId === a.id ? null : a.id)}
							onDetails={() => overlay.go({ alert: a.id })}
							onShortcuts={() => overlay.go({ keys: "1" })}
							onToggle={() => toggle(a.id)}
							onAcknowledge={() => acknowledge([a.id])}
							onSnooze={(until) => snoozeUntil([a.id], until)}
							onResolve={() => resolveIds([a.id])}
						/>
					))}
				</div>
			)}
			{/* The open list is bounded and has no end line (alerts final design §1): the footer is drawn only
			    while it has something to do — a further page to reach, or one that failed. */}
			{rows.length > 0 && (open.hasMore || open.loadMoreFailed) && <ListFooter list={open} />}

			{canRespond && chosen.length > 0 && (
				<div
					role="toolbar"
					aria-label={t("bulkLabel")}
					className="sticky bottom-3 z-10 flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2"
				>
					<span className="text-ui-sm text-muted-foreground">{t("selected", { n: chosen.length })}</span>
					<Button size="sm" variant="ghost" onClick={() => onSelection(acknowledge)}>
						{t("acknowledge")}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => onSelection((ids) => snoozeUntil(ids, snoozeChoices(new Date())[1].until))}
					>
						{t("snooze4h")}
					</Button>
					<Button size="sm" variant="ghost" onClick={() => onSelection(resolveIds)}>
						{t("resolve")}
					</Button>
					<Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
						{t("clearSelection")}
					</Button>
				</div>
			)}

			{!open.isPending && !open.universeEmpty && (
				<Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
					<CollapsibleTrigger
						render={
							<Button variant="ghost" size="sm">
								<ChevronRight className={cn("size-3.5 transition-transform", historyOpen && "rotate-90")} aria-hidden />
								{t("resolvedTitle")}
							</Button>
						}
					/>
					<CollapsibleContent className="space-y-2 pt-2">
						{resolved.isPending ? (
							<Skeleton className="h-10 w-full" />
						) : resolved.query.isError && resolved.rows.length === 0 ? (
							<RegionError title={t("resolvedLoadFailed")} onRetry={() => void resolved.query.refetch()} />
						) : resolved.rows.length === 0 ? (
							<p className="text-ui-sm text-muted-foreground">{t("resolvedNone")}</p>
						) : (
							<>
								<ul className="divide-y divide-border rounded-md border border-border">
									{resolved.rows.map((a) => (
										<li key={a.id} data-list-item className="flex items-center gap-3 px-3 py-2 text-ui-sm">
											<StatusBadge status={a.severity} tier={SEVERITY_TIER[a.severity]} showLabel={false} />
											<span className="font-medium">{headlineOf(a).name}</span>
											<Where alert={a} />
											<span className="ml-auto text-muted-foreground">
												{t(`resolvedReason.${resolvedReasonKey(a.resolvedReason)}`)}
												{" · "}
												{rel(a.resolvedAt)}
											</span>
										</li>
									))}
								</ul>
								<ListFooter list={resolved} />
							</>
						)}
					</CollapsibleContent>
				</Collapsible>
			)}
		</section>
	);
}

/** Whether a facet value is a severity, so its label comes from the catalogue. */
function isSeverityKey(v: string): v is "critical" | "warning" | "info" {
	return v === "critical" || v === "warning" || v === "info";
}

/** Whether a person may resolve `alert`: the built-in Destination failing alert ends when the
 * destination delivers again, never by hand. */
export function resolvableByHand(alert: OpenAlertRow): boolean {
	return alert.signal !== DESTINATION_FAILING_KEY;
}

/** "project / environment" in mono, the project in the primary ink, or "Alerting" for an alert about alerting itself. */
function Where({ alert }: { alert: OpenAlertRow }) {
	const t = useTranslations("alerts.open");
	if (!alert.projectName) return <span className="truncate text-text-secondary">{t("aboutAlerting")}</span>;
	return (
		<span data-slot="alert-where" className="truncate font-mono text-ui-xs text-text-secondary">
			<span className="text-text-primary">{alert.projectName}</span>
			{alert.environmentName ? ` / ${alert.environmentName}` : ""}
		</span>
	);
}

/** The signals whose detail is structured (`OpenAlertRow.subject`): their stored title is never shown beside the name. */
const STRUCTURED_SUBJECT: ReadonlySet<string> = new Set([
	"system.deploy.failed",
	"system.destroy.failed",
	"system.plan.failed",
	"system.project.orphan_risk",
	"system.job.waiting_for_runner",
	"system.project.drift",
	"system.runner.offline",
]);

/**
 * An alert's name and its detail (alerts final design row: "**Deploy failed**  Job 7f3c1e2a"): the
 * signal's catalogue name, then what it is about. An alert whose signal has no structured detail
 * shows what its own title adds (`titleDetail`), never the name or the where line again.
 */
export function useAlertHeadline(): (a: OpenAlertRow) => { name: string; detail: string | null } {
	const tm = useTranslations("alerts.map");
	const subjectText = useAlertSubjectText();
	return (a) => {
		const sig = MAP_SIGNALS.find((m) => m.key === a.signal);
		const name = sig ? tm(`signal.${sig.id}`) : a.title;
		const subject = subjectText(a.subject);
		const where = a.projectName ? (a.environmentName ? `${a.projectName} / ${a.environmentName}` : a.projectName) : null;
		const detail = subject ?? (!STRUCTURED_SUBJECT.has(a.signal) && sig ? titleDetail(a.title, name, where) : null);
		return { name, detail };
	};
}

/** One row of the list, with its hover actions and, when previewing, its preview. */
function OpenAlertItem({
	alert: a,
	ref,
	tabIndex,
	focused,
	previewing,
	selected,
	selecting,
	canRespond,
	onFocus,
	onOpen,
	onToggle,
	onAcknowledge,
	onSnooze,
	onResolve,
	onDetails,
	onShortcuts,
}: {
	alert: OpenAlertRow;
	ref: (el: HTMLDivElement | null) => void;
	tabIndex: number;
	focused: boolean;
	previewing: boolean;
	/** Opens the alert's detail (`?alert=`). */
	onDetails: () => void;
	/** Opens the keyboard shortcut list (`?keys=1`). */
	onShortcuts: () => void;
	selected: boolean;
	/** Whether any row is selected: then every checkbox shows. */
	selecting: boolean;
	canRespond: boolean;
	onFocus: () => void;
	onOpen: () => void;
	onToggle: () => void;
	onAcknowledge: () => void;
	onSnooze: (until: Date) => void;
	onResolve: () => void;
}) {
	const rel = useRelativeTime();
	const age = useAlertAge();
	// A snooze's end is a clock time: UTC until hydration, then the reader's zone (useTimelineWhen),
	// so the server's HTML and the first client render agree (fidelity re-audit, ALR snoozed row).
	const when = useTimelineWhen();
	const t = useTranslations("alerts.open");
	const headline = useAlertHeadline()(a);
	const resolvable = resolvableByHand(a);
	const state =
		a.status === "acknowledged"
			? t("stateAcknowledged", { who: a.acknowledgedBy ?? t("someone"), when: rel(a.acknowledgedAt) })
			: a.status === "snoozed"
				? t("stateSnoozed", { until: when(a.snoozedUntil) })
				: a.events > 1
					? t("stateRepeats", { n: a.events, since: rel(a.firstAt) })
					: null;
	return (
		<div data-list-item>
			<div
				ref={ref}
				role="option"
				aria-selected={focused}
				tabIndex={tabIndex}
				onFocus={onFocus}
				onClick={onOpen}
				className={cn(
					"group flex cursor-pointer items-start gap-3 px-3 py-2.5 outline-none focus-visible:bg-muted",
					selected && "bg-muted",
				)}
			>
				{canRespond && (
					// The checkbox stops the row's click, so ticking it does not also open the preview.
					// Hidden until the row is hovered or focused, or something is selected (alerts final design
					// `.selb`): at rest a row is its severity dot, never a box beside it.
					<span
						onClick={(e) => e.stopPropagation()}
						onKeyDown={(e) => e.stopPropagation()}
						className={cn(
							"pt-0.5 transition-opacity",
							selecting ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
						)}
					>
						<Checkbox checked={selected} onCheckedChange={onToggle} aria-label={t("select", { title: headline.name })} />
					</span>
				)}
				<div className="min-w-0 flex-1 space-y-1">
					<div className="flex items-center gap-2">
						<StatusBadge
							status={a.severity}
							tier={SEVERITY_TIER[a.severity]}
							showLabel={false}
							aria-label={t(`severity.${a.severity}`)}
						/>
						<span className="flex min-w-0 items-baseline gap-2">
							<span className="shrink-0 font-medium text-text-primary">{headline.name}</span>
							{headline.detail && <span className="truncate text-text-secondary">{headline.detail}</span>}
						</span>
					</div>
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs text-text-secondary">
						<Where alert={a} />
						{a.told.map((d) => (
							// Each destination told, by its mark; "missed" in place when it was given up on.
							<span key={d.channelId} className="inline-flex items-center gap-1" title={d.name}>
								<ChannelIcon type={d.type} size={12} active={d.outcome !== "failed"} />
								<span>
									{d.name}
									{d.outcome === "failed" && <span className="text-text-primary"> {t("missed")}</span>}
								</span>
							</span>
						))}
						{state && <span>· {state}</span>}
					</div>
				</div>
				{canRespond && !previewing && (
					// The actions stop the row's click, so pressing one does not also open the preview.
					<span
						onClick={(e) => e.stopPropagation()}
						onKeyDown={(e) => e.stopPropagation()}
						className="flex items-center gap-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
					>
						{a.status === "open" && (
							<Button size="xs" variant="outline" onClick={onAcknowledge}>
								{t("acknowledge")}
							</Button>
						)}
						<SnoozeMenu onSnooze={onSnooze} iconOnly />
						{resolvable && (
							<Button size="icon-xs" variant="ghost" onClick={onResolve} aria-label={t("resolve")}>
								<Check className="size-3.5" aria-hidden />
							</Button>
						)}
					</span>
				)}
				<span className="shrink-0 whitespace-nowrap pt-0.5 text-right font-mono text-ui-xs tabular-nums text-text-secondary">
					{/* How long it has been open (alerts final design), from when it opened, not its latest
					    grouped event: an 18-hour-old drift that repeated 46 minutes ago reads "18h", not
					    "46 min" (fidelity re-audit). The repeats are said in the state line. */}
					{age(a.firstAt)}
				</span>
			</div>
			{previewing && (
				<section aria-label={t("previewLabel")} className="space-y-3 border-t border-border bg-muted/40 px-3 py-3 text-ui-sm">
					{a.summary && <p>{a.summary}</p>}
					{a.told.length > 0 && (
						<p className="text-muted-foreground">
							{a.told
								.map((d) =>
									t(`told.${d.outcome}`, { name: d.name, when: rel(d.at) }),
								)
								.join(" · ")}
						</p>
					)}
					<div className="flex flex-wrap items-center gap-2">
						{canRespond && a.status === "open" && (
							<Button size="sm" onClick={onAcknowledge}>
								{t("acknowledge")}
								<kbd className="ml-2 text-ui-xs text-muted-foreground">a</kbd>
							</Button>
						)}
						{canRespond && <SnoozeMenu onSnooze={onSnooze} />}
						{canRespond && resolvable && (
							<Button size="sm" variant="ghost" onClick={onResolve}>
								{t("resolve")}
								<kbd className="ml-2 text-ui-xs text-muted-foreground">e</kbd>
							</Button>
						)}
						<Button size="sm" variant="ghost" onClick={onDetails}>
							{t("details")}
						</Button>
						<Button size="sm" variant="ghost" className="ml-auto text-muted-foreground" onClick={onShortcuts}>
							{t("shortcuts")}
							<kbd className="ml-2 text-ui-xs text-muted-foreground">?</kbd>
						</Button>
					</div>
				</section>
			)}
		</div>
	);
}

/** The snooze menu: 1 hour, 4 hours, tomorrow morning, Monday morning. */
export function SnoozeMenu({ onSnooze, iconOnly = false }: { onSnooze: (until: Date) => void; iconOnly?: boolean }) {
	const t = useTranslations("alerts.open");
	const locale = dateLocaleFor(useLocale());
	const [choices, setChoices] = useState(() => snoozeChoices(new Date()));
	return (
		<DropdownMenu onOpenChange={(o) => o && setChoices(snoozeChoices(new Date()))}>
			<DropdownMenuTrigger
				render={
					iconOnly ? (
						<Button size="icon-xs" variant="ghost" aria-label={t("snooze")}>
							<Clock className="size-3.5" aria-hidden />
						</Button>
					) : (
						<Button size="sm" variant="ghost">
							{t("snooze")}
							<kbd className="ml-2 text-ui-xs text-muted-foreground">s</kbd>
						</Button>
					)
				}
			/>
			<DropdownMenuContent align="end">
				{choices.map((c) => (
					<DropdownMenuItem key={c.id} onSelect={() => onSnooze(c.until)}>
						<span>{t(`snoozeFor.${c.id}`)}</span>
						<span className="ml-auto pl-4 text-muted-foreground">{formatRecentDate(c.until, "datetime", undefined, undefined, locale)}</span>
					</DropdownMenuItem>
				))}
				<p className="max-w-64 px-2 py-1.5 text-ui-xs text-muted-foreground">{t("snoozeNote")}</p>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
