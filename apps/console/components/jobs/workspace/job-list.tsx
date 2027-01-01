"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE JOBS LIST (Jobs final design §0–§1): one `role="listbox"` whose options are two-line job rows,
// drawn in groups — Needs attention, Running now, then one group per day with the day's passed
// scheduled checks folded behind one row. The order on screen is `buildListModel`'s and the keyboard
// walks exactly that order (list-model.ts).
//
// Every row says its type, target, status and time as TEXT — never only as a dot — and is marked
// `data-list-item` (the list standard's row marker). Paging is the page's keyset footer, drawn by
// the caller below this list (`ListFooter`).
//
// The two expanders ("N more need attention", "6 scheduled checks, all passed") are options too:
// a listbox may own only options and groups, and an expander that is a plain button inside it is
// invalid content that assistive tech reports as a stray control. As options they sit in the arrow
// walk, and Enter or Space opens them. In the rail (the job as a page) the expanders are not drawn,
// so the walk skips them.
//
// THE KEYS. The arrows step while the listbox has the focus. J and K step from anywhere on the page
// (the registry's shared `list.next` / `list.previous` rows) except inside the pane's body
// and the log, where the reader is reading and the letters must not move the selection.

import { ClockSlot, JOB_TYPES, useSecondsClock } from "@/components/jobs/columns";
import { jobStatusLabel, jobTypeLabel } from "@/components/jobs/jobs-facets";
import { type Attention, driftedCount, isWaitingApproval } from "@/lib/jobs/attention";
import type { JobListRow, JobsFacets, JobsPinned } from "@/lib/queries/jobs";
import type { KeysetList } from "@/lib/query/use-keyset-list";
import { formatDate, formatDuration, formatMinutes, formatRecentDate, formatRelative } from "@repo/format";
import { StatusBadge } from "@repo/ui/status-badge";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { type KeyboardEvent, type ReactNode, useMemo, useState } from "react";
import { SHORTCUT_LIST_NEXT, SHORTCUT_LIST_PREVIOUS } from "@/lib/shortcuts/registry";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";
import { userInitials } from "@/lib/user-display";
import { buildListModel, type ListModel, localDayKey, startedBy, stepSelection } from "./list-model";
import { inReadingRegion } from "./shortcuts";

/** The id of a row's option element — what `aria-activedescendant` names. */
export function jobOptionId(jobId: string): string {
	return `job-option-${jobId}`;
}

const TOGGLE_ATTENTION = "toggle:attention";
/** The id of a day's checks expander. */
const toggleChecks = (day: string) => `toggle:checks:${day}`;

/** Widest text the row's clock prints, so its slot is that wide before hydration. */
const CLOCK_SIZER = "00:00";
/** The widest date a Needs-attention row prints, so the slot does not grow when it hydrates. */
const DATE_SIZER = "00 Sep";

/** One entry of the walk: a job row or an expander, in drawn order. */
type Entry = { kind: "job"; id: string } | { kind: "toggle"; key: string };

/** The walk order of a model: every drawn row and expander, top to bottom. */
function walkOrder(model: ListModel<JobListRow>, checksOpen: boolean, rail: boolean): Entry[] {
	const out: Entry[] = model.attention.map((a) => ({ kind: "job", id: a.row.id }));
	if (model.attentionMore > 0 && !rail) out.push({ kind: "toggle", key: TOGGLE_ATTENTION });
	for (const r of model.running) out.push({ kind: "job", id: r.id });
	for (const day of model.days) {
		for (const r of day.rows) out.push({ kind: "job", id: r.id });
		if (day.checks.length > 0) {
			if (!rail) out.push({ kind: "toggle", key: toggleChecks(day.key) });
			if (checksOpen) for (const r of day.checks) out.push({ kind: "job", id: r.id });
		}
	}
	return out;
}

/** The walk key of an entry. */
const entryKey = (e: Entry) => (e.kind === "job" ? e.id : e.key);

/** What the list needs from its page. */
export interface JobListProps {
	list: KeysetList<JobListRow, JobsFacets, JobsPinned>;
	/** The selected job (the pane's), or null. */
	selectedId: string | null;
	/** A row was chosen — a click, Enter, or a J/K step. */
	onSelect: (jobId: string, how: "click" | "key") => void;
	/** Names a user id (the facet carries ids; the members query resolves them). */
	authorLabel: (userId: string) => string;
	/** False on a project's own list, where the project is implicit. */
	showProject: boolean;
	/** `checks=1`: the scheduled checks are unfolded. */
	checksOpen: boolean;
	onToggleChecks: () => void;
	/** Narrow rail: icons only (the job-as-a-page view). */
	rail?: boolean;
}

/** The list. See the file header. */
export function JobList({ list, selectedId, onSelect, authorLabel, showProject, checksOpen, onToggleChecks, rail = false }: JobListProps) {
	const t = useTranslations("jobs.list");
	const hydrated = useHydrated();
	const [showAllAttention, setShowAllAttention] = useState(false);
	// The walk's cursor when it rests on an expander rather than a job.
	const [activeToggle, setActiveToggle] = useState<string | null>(null);

	const model = useMemo(
		() =>
			buildListModel({
				rows: list.rows,
				pinned: list.pinned ?? null,
				// Day groups are the reader's calendar days, which the server cannot know: before
				// hydration every row is in one unlabelled group, so both renders agree.
				dayKey: hydrated ? localDayKey : () => "",
				showAllAttention,
			}),
		[list.rows, list.pinned, hydrated, showAllAttention],
	);
	const order = useMemo(() => walkOrder(model, checksOpen, rail), [model, checksOpen, rail]);
	const activeKey = activeToggle ?? selectedId;

	/** Opens an expander. */
	const toggle = (key: string) => {
		if (key === TOGGLE_ATTENTION) setShowAllAttention((v) => !v);
		else onToggleChecks();
	};

	/** Moves the walk one entry down (1) or up (-1): a job is selected, an expander is only marked. */
	const step = (delta: 1 | -1) => {
		const keys = order.map(entryKey);
		const next = stepSelection(keys, activeKey, delta);
		const entry = order.find((e) => entryKey(e) === next);
		if (!entry) return;
		if (entry.kind === "job") {
			setActiveToggle(null);
			onSelect(entry.id, "key");
		} else setActiveToggle(entry.key);
		document.getElementById(entry.kind === "job" ? jobOptionId(entry.id) : entry.key)?.scrollIntoView({ block: "nearest" });
	};
	useShortcut(SHORTCUT_LIST_NEXT, (e) => {
		if (!inReadingRegion(e.target)) step(1);
	});
	useShortcut(SHORTCUT_LIST_PREVIOUS, (e) => {
		if (!inReadingRegion(e.target)) step(-1);
	});

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			step(event.key === "ArrowDown" ? 1 : -1);
			return;
		}
		if ((event.key === "Enter" || event.key === " ") && activeToggle) {
			event.preventDefault();
			toggle(activeToggle);
		}
	};

	const row = (r: JobListRow, attention?: Attention) => (
		<JobRow
			key={r.id}
			row={r}
			attention={attention}
			selected={r.id === selectedId}
			active={r.id === activeKey}
			showProject={showProject}
			authorLabel={authorLabel}
			rail={rail}
			onClick={() => {
				setActiveToggle(null);
				onSelect(r.id, "click");
			}}
		/>
	);

	return (
		<div className="flex min-h-0 flex-col">
			<div
				role="listbox"
				aria-label={t("listLabel")}
				tabIndex={0}
				aria-activedescendant={
					activeToggle ? activeToggle : selectedId && order.some((e) => e.kind === "job" && e.id === selectedId) ? jobOptionId(selectedId) : undefined
				}
				onKeyDown={onKeyDown}
				className="outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
			>
				{model.attention.length > 0 && (
					<Group label={t("needsAttention")} aside={rail ? undefined : t("oldestWaitFirst")} rail={rail} emphasis>
						{model.attention.map((a) => row(a.row, a.attention))}
						{model.attentionMore > 0 && (
							<Expander
								id={TOGGLE_ATTENTION}
								active={activeToggle === TOGGLE_ATTENTION}
								expanded={false}
								onToggle={() => toggle(TOGGLE_ATTENTION)}
								rail={rail}
								label={t("moreAttention", { count: model.attentionMore })}
							/>
						)}
					</Group>
				)}
				{model.running.length > 0 && (
					<Group label={t("runningNow")} rail={rail}>
						{model.running.map((r) => row(r))}
					</Group>
				)}
				{model.days.map((day) => (
					<Group key={day.key || "all"} label={day.key ? <DayLabel dayKey={day.key} /> : null} rail={rail}>
						{day.rows.map((r) => row(r))}
						{day.checks.length > 0 && (
							<>
								<Expander
									id={toggleChecks(day.key)}
									active={activeToggle === toggleChecks(day.key)}
									expanded={checksOpen}
									onToggle={() => toggle(toggleChecks(day.key))}
									rail={rail}
									label={t("scheduledChecks", { count: day.checks.length })}
									aside={
										new Set(day.checks.map((c) => c.job_type)).size === 1
											? day.checks[0]?.job_type === "PROBE_CLUSTER"
												? t("checksProbes")
												: t("checksDrift")
											: t("checksMixed")
									}
								/>
								{checksOpen && day.checks.map((r) => row(r))}
							</>
						)}
					</Group>
				))}
			</div>
		</div>
	);
}

/**
 * "Today", "Yesterday", or the date. Rendered only after hydration (the key is the browser's day).
 *
 * A `<time>`, because it IS a date, written relative to the reader's clock: the same rows read
 * "Today" and, past midnight, "Yesterday". The audit's R11 shots mask every `<time>` for exactly that
 * reason, and this heading was the one clock-relative text in the jobs list that was not one (a run
 * that crossed midnight over the day's seeded rows failed both jobs baselines, release-gate run
 * 53056887532).
 */
function DayLabel({ dayKey }: { dayKey: string }) {
	const t = useTranslations("jobs.list");
	const now = useSecondsClock();
	if (now === null) return null;
	const today = localDayKey(new Date(now));
	const yesterday = localDayKey(new Date(now - 24 * 60 * 60_000));
	// "21 Dec", the year only when it is not this one (the approved mockups; fidelity re-audit).
	const text =
		dayKey === today
			? t("today")
			: dayKey === yesterday
				? t("yesterday")
				: formatRecentDate(`${dayKey}T12:00:00`, "date");
	return <time dateTime={dayKey}>{text}</time>;
}

/** A group of options under its header. The header is presentation; the group carries the name. */
function Group({
	label,
	aside,
	rail,
	emphasis = false,
	children,
}: {
	label: ReactNode;
	aside?: string;
	rail: boolean;
	emphasis?: boolean;
	children: ReactNode;
}) {
	const named = label !== null && !rail;
	return (
		<div role="group" aria-label={typeof label === "string" ? label : undefined}>
			{named && (
				<div
					role="presentation"
					className={cn(
						"sticky top-0 z-[var(--z-sticky-head)] flex h-[30px] items-center justify-between border-b border-border/40 bg-background px-3.5 text-ui-xs font-medium",
						emphasis ? "text-text-primary" : "text-text-tertiary",
					)}
				>
					<span>{label}</span>
					{aside && <span className="vx-label text-text-tertiary">{aside}</span>}
				</div>
			)}
			{children}
		</div>
	);
}

/** An expander option. See the file header for why it is an option. */
function Expander({
	id,
	label,
	aside,
	active,
	expanded,
	onToggle,
	rail,
}: {
	id: string;
	label: string;
	aside?: string;
	active: boolean;
	expanded: boolean;
	onToggle: () => void;
	rail: boolean;
}) {
	if (rail) return null;
	const Icon = expanded ? ChevronDown : ChevronRight;
	return (
		<div
			id={id}
			role="option"
			aria-selected={false}
			data-expanded={expanded ? "" : undefined}
			onClick={onToggle}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onToggle();
				}
			}}
			className={cn(
				"flex cursor-pointer items-center gap-2 border-b border-border/40 px-3.5 py-2 text-ui-sm text-text-secondary hover:bg-muted/40",
				active && "bg-muted/60",
			)}
		>
			<Icon className="size-3.5 shrink-0" aria-hidden />
			<span>{label}</span>
			{aside && <span className="ml-auto text-text-tertiary">{aside}</span>}
		</div>
	);
}

/** What a row names as its target: project / environment, else the runner, else nothing. */
function targetOf(row: JobListRow, showProject: boolean): string | null {
	const project = showProject ? (row.project_name ?? row.project_slug) : null;
	if (project && row.environment_name) return `${project} / ${row.environment_name}`;
	if (project) return project;
	if (row.environment_name) return row.environment_name;
	return row.runner_name ?? null;
}

/** One two-line job row. */
function JobRow({
	row,
	attention,
	selected,
	active,
	showProject,
	authorLabel,
	rail,
	onClick,
}: {
	row: JobListRow;
	attention?: Attention;
	selected: boolean;
	active: boolean;
	showProject: boolean;
	authorLabel: (userId: string) => string;
	rail: boolean;
	onClick: () => void;
}) {
	const tJobs = useTranslations("jobs");
	const t = useTranslations("jobs.list");
	const hydrated = useHydrated();
	const Icon = JOB_TYPES[row.job_type]?.icon;
	const type = jobTypeLabel(tJobs, row.job_type);
	const target = targetOf(row, showProject);
	const production = row.environment_stage === "production";
	const created = new Date(row.created_at);
	const createdValid = !Number.isNaN(created.getTime());
	return (
		<div
			id={jobOptionId(row.id)}
			role="option"
			aria-selected={selected}
			data-list-item
			data-job-id={row.id}
			onClick={onClick}
			title={rail ? [type, target].filter(Boolean).join(" · ") : undefined}
			className={cn(
				// The approved mockup's `.wi` row: 10/14/10/12, an 18px icon column, two lines 3px apart.
				"relative flex cursor-pointer gap-2.5 border-b border-border/40 py-2 pr-3.5 pl-3 hover:bg-muted/40",
				selected && "bg-muted/70 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-foreground",
				active && !selected && "bg-muted/50",
				rail && "justify-center px-0",
			)}
		>
			{Icon && (
				<span className="flex w-[18px] shrink-0 justify-center pt-0.5 text-text-secondary" aria-hidden>
					<Icon className="size-3.5" />
				</span>
			)}
			{rail ? (
				<span className="sr-only">{[type, target, jobStatusLabel(tJobs, row.status)].filter(Boolean).join(", ")}</span>
			) : (
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="flex min-w-0 items-center gap-1.5 text-ui-md">
						<span className="shrink-0 whitespace-nowrap font-medium text-text-primary">{type}</span>
						{/* One line, as the approved mockup draws it (fidelity audit JOB-6): a wrapped target made an
						    attention row 95px tall at 1280. The whole target is in its title and in the pane. */}
						{target && (
							<span className="min-w-0 truncate text-ui-sm text-text-secondary" title={target}>
								{target}
							</span>
						)}
						{production && (
							<span className="shrink-0 rounded-[2px] border border-border-strong px-1 font-mono text-ui-3xs uppercase leading-[14px] tracking-wider text-text-secondary">
								{t("prod")}
							</span>
						)}
						{/* Every row's time ends on the same right edge (fidelity audit JOB-7): the slot is as wide as
						    the widest text it can print, and the text sits at its right. */}
						<time
							dateTime={createdValid ? created.toISOString() : undefined}
							className="ml-auto shrink-0 font-mono text-ui-2xs tabular-nums text-text-tertiary"
						>
							{/* `formatDate` answers "—" for an instant it cannot read, rather than throwing. A row in a day
							    group has its date in the group heading; a Needs-attention row has no heading, so a time
							    alone would read as today — it carries its date unless it IS today. */}
							<ClockSlot sizer={attention ? DATE_SIZER : CLOCK_SIZER} className="justify-items-end">
								{hydrated
									? attention && createdValid && localDayKey(created) !== localDayKey(new Date())
										? formatRecentDate(row.created_at, "date")
										: formatDate(row.created_at, "clock")
									: null}
							</ClockSlot>
						</time>
					</span>
					<span className="flex min-w-0 items-center gap-2 text-ui-sm text-text-secondary">
						{attention ? <AttentionLine row={row} attention={attention} /> : <StatusLine row={row} authorLabel={authorLabel} />}
					</span>
				</span>
			)}
		</div>
	);
}

/** Line 2 of an attention row: why it needs attention, with a live clock where one applies. */
function AttentionLine({ row, attention }: { row: JobListRow; attention: Attention }) {
	const t = useTranslations("jobs.list.attention");
	const now = useSecondsClock();
	const live = (text: (now: number) => string, sizer: string) => (
		<ClockSlot sizer={sizer}>{now === null ? null : text(now)}</ClockSlot>
	);
	switch (attention.kind) {
		case "waiting": {
			const approval = row.latest_approval;
			return (
				<>
					<StatusBadge status="pending_approval" showLabel={false} />
					<span className="truncate">
						{t("waiting")}
						{" · "}
						{live(
							(n) =>
								approval && isWaitingApproval(approval, n)
									? // Whole minutes, as the mockup and the approvals bar say it ("29 min left"),
										// never a seconds countdown (fidelity re-audit).
										t("left", { duration: formatMinutes(Math.max(1, Math.ceil((new Date(approval.expires_at).getTime() - n) / 60_000))) })
									: t("expired"),
							"00 h 00 min left",
						)}
					</span>
				</>
			);
		}
		case "failed":
			return (
				<>
					<StatusBadge status="FAILED" showLabel={false} />
					<span className="truncate">
						{live((n) => t("failed", { ago: formatRelative(row.completed_at ?? row.created_at, new Date(n)) }), "Failed less than a minute ago")}
					</span>
				</>
			);
		case "queued":
			return (
				<>
					<StatusBadge status="QUEUED" showLabel={false} />
					<span className="truncate">
						{live((n) => t("queued", { duration: formatDuration(n - new Date(row.created_at).getTime()) }), "Queued 00m 00s")}
					</span>
				</>
			);
		case "drift":
			return (
				<>
					<StatusBadge status="drifted" tier="failed" showLabel={false} />
					<span className="truncate">{t("drift", { count: driftedCount(row.execution_metadata) })}</span>
				</>
			);
	}
}

/** Line 2 of an ordinary row: status word, duration, who started it — or a failure's message. */
function StatusLine({ row, authorLabel }: { row: JobListRow; authorLabel: (userId: string) => string }) {
	const tJobs = useTranslations("jobs");
	const t = useTranslations("jobs.list");
	const now = useSecondsClock();
	const drifted = driftedCount(row.execution_metadata);
	// A healthy finished row carries no status word (fidelity audit JOB-1): its duration and who started
	// it are the line. A word is kept for what is not plain success — running, queued, failed, cancelled,
	// drift — so the one failure in thirty rows is the one row that says something.
	const status =
		drifted > 0 ? (
			<StatusBadge status="drifted" tier="failed" label={t("attention.driftStatus")} />
		) : row.status === "SUCCESS" ? null : (
			<StatusBadge status={row.status} label={jobStatusLabel(tJobs, row.status)} />
		);
	if (row.status === "FAILED" && row.error_message) {
		return (
			<>
				{status}
				<span className="truncate">{row.error_message}</span>
			</>
		);
	}
	const finished = row.completed_at ? new Date(row.completed_at).getTime() - new Date(row.created_at).getTime() : null;
	const duration =
		finished !== null ? (
			formatDuration(finished)
		) : row.status === "QUEUED" || row.status === "CLAIMED" || row.status === "PROCESSING" ? (
			<ClockSlot sizer="00m 00s">{now === null ? null : formatDuration(now - new Date(row.created_at).getTime())}</ClockSlot>
		) : null;
	const who = <StartedByText job={row} authorLabel={authorLabel} />;
	const approval = row.job_type === "PLAN" ? row.latest_approval?.status : undefined;
	return (
		<>
			{status ?? <span className="sr-only">{jobStatusLabel(tJobs, row.status)}</span>}
			{duration !== null && <span className="font-mono tabular-nums">{duration}</span>}
			{approval && approval !== "pending" && <span className="font-mono text-text-tertiary">· {t(`approval.${approvalWord(approval)}`)}</span>}
			<span className="truncate">{who}</span>
		</>
	);
}

/** The approval states a plan row names after its duration. */
function approvalWord(status: string): "approved" | "rejected" | "expired" | "superseded" | "consumed" {
	switch (status) {
		case "approved":
		case "rejected":
		case "expired":
		case "superseded":
		case "consumed":
			return status;
		default:
			return "expired";
	}
}

/**
 * Who started a job, in words: the person, "Scheduled check" for a probe or drift check the schedule
 * ran, or "Alethia, automatically" for anything else Alethia started itself (`startedBy`). The list row,
 * the pane header and the Details tab all draw this, so they cannot disagree.
 */
export function StartedByText({
	job,
	authorLabel,
	avatar = false,
}: {
	job: { initiated_by: string; user_id: string | null; job_type: string };
	authorLabel: (userId: string) => string;
	/** Draws the person's initials chip before the name, as the pane header does ("JW Jonas Weber"). */
	avatar?: boolean;
}) {
	const t = useTranslations("jobs.list");
	const by = startedBy(job);
	if (by.kind !== "person") return <>{by.kind === "check" ? t("scheduled") : t("startedByAlethia")}</>;
	const name = authorLabel(by.userId);
	return (
		<>
			{avatar && <PersonInitials name={name} />}
			{name}
		</>
	);
}

/**
 * A person's initials in a small round chip, before their name in the pane header (the jobs mockup's
 * `.av`). Decorative: the name beside it says who.
 */
export function PersonInitials({ name }: { name: string }) {
	return (
		<span
			aria-hidden
			className="mr-1.5 inline-flex size-[18px] shrink-0 items-center justify-center rounded-full border bg-surface-sunken align-middle font-mono text-ui-3xs text-text-secondary"
		>
			{userInitials({ name })}
		</span>
	);
}
