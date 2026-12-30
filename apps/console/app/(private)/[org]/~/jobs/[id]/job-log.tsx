"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { MARK_LOADER_PX } from "@repo/brand/loader";
import { formatDate, formatDuration, formatMinutes } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyState, EmptyTitle } from "@repo/ui/empty";
import { Input } from "@repo/ui/input";
import { MarkGlyph } from "@repo/ui/spinner";
import { StatusBadge } from "@repo/ui/status-badge";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ChevronDown, ChevronRight, ChevronUp, Clock, Download, Pause, Play, Search, Terminal, WrapText, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { memo, type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSecondsClock } from "@/components/jobs/columns";
import { JOB_LOG_STRIP } from "@/components/jobs/workspace/layout";
import { SHORTCUT_JOBS_FIND } from "@/components/jobs/workspace/shortcuts";
import { ShortcutHint } from "@/components/shell/shortcut-hint";
import type { EventStreamState } from "@/hooks/use-event-stream";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import type { JobLogEntry } from "@/hooks/use-job-log-stream";
import { expandLogLines, type LogLine } from "@/lib/jobs/log-lines";
import { buildLogSections, type LogSection, logTicks, type LogTickKind, tickKindOf } from "@/lib/jobs/log-phases";
import { globalHref } from "@/lib/routing";
import { orpc, rpcClient } from "@/lib/rpc/client";
import { useShortcut } from "@/lib/shortcuts/use-shortcut";

/** How many lines the pane draws at first, and how many more "Show earlier lines" adds. */
export const LOG_WINDOW = 2_000;

/** How many lines one memoised block of the log holds. */
const LOG_BLOCK = 100;

/** How close to the end, in pixels, still counts as reading the end. */
const AT_END_SLACK = 32;

/** How long a job may sit queued before the pane says so and points at the runners. */
export const RUNNER_WAIT_NOTICE_MS = 2 * 60_000;

/** The shortest text the log is searched for: one letter would match nearly every line. */
const FIND_MIN_CHARS = 2;

/** The most ticks of one kind the match strip draws; past it, nearby ticks share a mark. */
const STRIP_RESOLUTION = 400;

/** Where the reader's choice to wrap long lines is kept, on this browser. */
const WRAP_KEY = "alethia.jobs.log.wrap";

/** One block of consecutive log lines; `firstNumber` is the line number of its first line. */
interface LogBlockProps {
	lines: readonly LogLine[];
	firstNumber: number;
	/** The browser's timezone is known: timestamps can be printed. */
	hydrated: boolean;
	wrap: boolean;
	/** The line number the reader jumped to, to mark it; null for none. */
	current: number | null;
	/** Line numbers that match the find, to mark them. */
	matches: ReadonlySet<number>;
}

/**
 * A block of log lines. Memoised on what its lines ARE — the first and last key and the count — and
 * on the marks over them, not on the array handed in, which is a fresh slice every render. A log
 * line never changes once written, so a block whose ends and length are the same is the same block,
 * and a new line re-renders only the block it lands in.
 */
const LogBlock = memo(
	function LogBlock({ lines, firstNumber, hydrated, wrap, current, matches }: LogBlockProps) {
		return (
			<>
				{lines.map((line, i) => {
					const number = firstNumber + i;
					// An error line carries the mockup's bar and band (`.ln.err`), so the line the verdict
					// names is the one the eye lands on (re-audit 2, JOB failed deploy).
					const error = tickKindOf(line) === "error";
					return (
						<div
							key={line.key}
							id={`L${number}`}
							data-line={number}
							data-match={matches.has(number) ? "" : undefined}
							data-error={error ? "" : undefined}
							className={cn(
								// The mockup's `.ln`: number and time tight on the left, no gutter before them (JOB-11).
								"group flex pr-4 transition-colors hover:bg-muted/40",
								matches.has(number) && "bg-muted/60",
								error && "bg-surface-sunken font-medium shadow-[inset_3px_0_0_var(--signal-critical)]",
								current === number && "ring-1 ring-inset ring-ring",
							)}
						>
							<span className="w-[62px] shrink-0 select-none pr-3 text-right text-text-disabled">{number}</span>
							<span className="w-[70px] shrink-0 select-none text-text-tertiary">
								{/* The browser's timezone, so after hydration only; the span holds the width. */}
								{hydrated ? formatDate(line.created_at, "time") : null}
							</span>
							<span
								className={cn(
									"min-w-0",
									wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
									line.stream_type === "STDERR" || line.stream_type === "stderr"
										? "text-destructive"
										: "text-text-primary",
								)}
							>
								{line.text}
							</span>
						</div>
					);
				})}
			</>
		);
	},
	(prev, next) =>
		prev.hydrated === next.hydrated &&
		prev.wrap === next.wrap &&
		prev.firstNumber === next.firstNumber &&
		prev.lines.length === next.lines.length &&
		prev.lines[0]?.key === next.lines[0]?.key &&
		prev.lines.at(-1)?.key === next.lines.at(-1)?.key &&
		prev.current === next.current &&
		prev.matches === next.matches,
);

/**
 * A job that has been queued long enough to say so: how long, which runners there are and what each
 * is doing, that a queued job never expires, and where the runners are. Cancel is the pane's header
 * action, and it is not repeated here.
 */
function QueuedWait({ createdAt, org }: { createdAt: string | Date | null; org: string }) {
	const now = useSecondsClock();
	const t = useTranslations("jobs.log");
	const hydrated = useHydrated();
	const waited = now === null || createdAt === null ? 0 : now - new Date(createdAt).getTime();
	const long = waited >= RUNNER_WAIT_NOTICE_MS;
	const runners = useQuery({ ...orpc.runners.list.queryOptions(), enabled: long });
	if (!long) {
		return (
			<EmptyState
				className="min-h-[40dvh] font-sans"
				icon={<Clock />}
				title={t("waitingTitle")}
				description={t("waitingDescription")}
			/>
		);
	}
	const list = runners.data?.runners ?? [];
	return (
		<EmptyState
			className="min-h-[40dvh] font-sans"
			data-state="runner-wait"
			icon={<Clock />}
			title={t("stillWaitingTitle")}
			description={t("stillWaitingDescription", { waited: formatMinutes(waited / 60_000) })}
			action={
				<div className="flex flex-col items-center gap-3">
					{list.length > 0 && (
						<ul className="w-full max-w-md divide-y divide-border rounded-md border text-left text-ui-sm" data-slot="queued-runners">
							{list.map((runner) => (
								<li key={runner.id} className="flex items-center justify-between gap-3 px-3 py-1.5">
									<span className="truncate text-text-primary">{runner.name}</span>
									<span className="shrink-0 text-text-tertiary">
										{runner.status === "ONLINE"
											? t("runnerOnline")
											: runner.last_heartbeat && hydrated
												? t("runnerOfflineSince", { time: formatDate(runner.last_heartbeat, "time") })
												: t("runnerOffline")}
									</span>
								</li>
							))}
						</ul>
					)}
					<p className="text-ui-sm text-text-tertiary">{t("neverExpires")}</p>
					<Button variant="outline" size="sm" nativeButton={false} render={<Link href={globalHref(org, "runners")} />}>
						{t("viewRunners")}
					</Button>
				</div>
			}
		/>
	);
}

/**
 * A queued job held because Alethia paused the organization's own runners during an incident (a staff
 * switch-off of bring-your-own runners; the job detail's `held_by_incident`). Said at once, not after
 * the runner-wait threshold: no runner will take it until the pause is lifted, and the reader is told
 * why and where to ask.
 */
function HeldByIncident({ org }: { org: string }) {
	const t = useTranslations("jobs.log");
	return (
		<EmptyState
			className="min-h-[40dvh] font-sans"
			data-state="held-by-incident"
			icon={<Clock />}
			title={t("heldByIncidentTitle")}
			description={t("heldByIncidentDescription")}
			action={
				<Button variant="outline" size="sm" nativeButton={false} render={<Link href={globalHref(org, "support")} />}>
					{t("contactSupport")}
				</Button>
			}
		/>
	);
}

/**
 * A job a runner holds that has printed nothing yet: the region-sized `[·]` mark over what is
 * happening, with a mono line of facts the page already has — the job's short id and how long ago
 * it was queued. Never a percentage: nothing here knows how far along the run is.
 *
 * The mark is DECORATIVE here, not a `MarkLoader`: the strip above the pane is the log's one
 * `role="status"` region and already announces where the stream stands, so a second live region
 * would make a screen reader hear the wait twice — and its elapsed line would be re-announced every
 * second. The title and sentence below the mark are ordinary text.
 */
function LogWaiting({
	title,
	description,
	jobId,
	createdAt,
}: {
	title: string;
	description: string;
	jobId: string | undefined;
	createdAt: string | Date | null;
}) {
	const now = useSecondsClock();
	const t = useTranslations("jobs.log");
	const queuedAgo = now === null || createdAt === null ? null : now - new Date(createdAt).getTime();
	const facts = [jobId ? jobId.slice(0, 8) : null, queuedAgo === null ? null : t("queuedAgo", { duration: formatDuration(queuedAgo) })]
		.filter((fact): fact is string => fact !== null)
		.join(" · ");
	return (
		<Empty className="min-h-[40dvh] font-sans" data-state="log-waiting">
			<EmptyHeader>
				<EmptyMedia>
					<MarkGlyph
						width={MARK_LOADER_PX.region}
						height={MARK_LOADER_PX.region}
						className="text-text-tertiary"
						aria-hidden="true"
					/>
				</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
			{facts ? (
				<p className="font-mono text-ui-xs tabular-nums text-text-tertiary" data-slot="log-waiting-facts">
					{facts}
				</p>
			) : null}
		</Empty>
	);
}

/**
 * What the pane says while a job has written nothing. One sentence per status, because they are
 * different situations: queued is a wait for a runner (and, past a threshold, the runners and what
 * each is doing); claimed and running are a job that HAS a runner and has not printed yet.
 */
function LogEmpty({
	status,
	createdAt,
	org,
	jobId,
	heldByIncident,
}: {
	status: string;
	createdAt: string | Date | null;
	org: string;
	jobId: string | undefined;
	heldByIncident: boolean;
}) {
	const t = useTranslations("jobs.log");
	if (status === "QUEUED" && heldByIncident) return <HeldByIncident org={org} />;
	if (status === "QUEUED") return <QueuedWait createdAt={createdAt} org={org} />;
	if (status === "CLAIMED") {
		return <LogWaiting title={t("claimedTitle")} description={t("claimedDescription")} jobId={jobId} createdAt={createdAt} />;
	}
	if (status === "PROCESSING") {
		return <LogWaiting title={t("runningTitle")} description={t("runningDescription")} jobId={jobId} createdAt={createdAt} />;
	}
	return <EmptyState className="min-h-[40dvh] font-sans" icon={<Terminal />} title={t("noLogs")} />;
}

/** Where the log's stream stands, for the strip: the log's one `role="status"` region. */
function StreamState({
	active,
	state,
	onReconnect,
}: {
	active: boolean;
	state: EventStreamState | null;
	onReconnect: () => void;
}) {
	const t = useTranslations("jobs.log");
	return (
		// Polite: a reader following the log is told when it stops being live, without the page
		// interrupting them.
		<span role="status" className="flex items-center gap-2" data-stream={state ?? "none"}>
			{state === "connecting" && (active ? t("connecting") : t("loadingRest"))}
			{state === "open" && (active ? <StatusBadge status="live" tier="live" label={t("live")} /> : t("loadingRest"))}
			{state === "closed" && (
				<>
					<span className="text-text-primary">{active ? t("disconnected") : t("restFailed")}</span>
					<Button variant="outline" size="sm" className="h-6 px-2 text-ui-sm" onClick={onReconnect}>
						{active ? t("reconnect") : t("retry")}
					</Button>
				</>
			)}
		</span>
	);
}

/** The find field of the strip, with "n of N", previous, next and clear. */
function FindField({
	text,
	onText,
	position,
	total,
	shown,
	onStep,
	inputRef,
}: {
	text: string;
	onText: (text: string) => void;
	/** The current match, from 1; 0 when there is none. */
	position: number;
	/** Every match in the log; null while the search is out, or before there is one. */
	total: number | null;
	/** How many matches the server returned (it stops at 2,000). */
	shown: number;
	onStep: (by: 1 | -1) => void;
	inputRef: RefObject<HTMLInputElement | null>;
}) {
	const t = useTranslations("jobs.log");
	const searching = text.trim().length >= FIND_MIN_CHARS;
	return (
		<div className="flex items-center gap-1" data-slot="job-log-find">
			{/* The mockup's `.findbox`: a search mark, the field, and the F key that reaches it. */}
			<div className="relative">
				<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-text-tertiary" aria-hidden />
				<Input
					ref={inputRef}
					value={text}
					onChange={(e) => onText(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							onStep(e.shiftKey ? -1 : 1);
						} else if (e.key === "Escape" && text !== "") {
							e.preventDefault();
							e.stopPropagation();
							onText("");
						}
					}}
					placeholder={t("findPlaceholder")}
					aria-label={t("findLabel")}
					aria-keyshortcuts="F"
					className="h-7 w-[180px] pr-7 pl-7 text-ui-sm lg:w-[250px]"
				/>
				{text === "" && (
					<span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2" aria-hidden>
						<ShortcutHint id={SHORTCUT_JOBS_FIND} />
					</span>
				)}
			</div>
			{/* Polite: the count is read when it settles, not on every keystroke. */}
			<span aria-live="polite" className="min-w-16 tabular-nums text-text-tertiary">
				{searching && total !== null
					? total === 0
						? t("findNone")
						: position === 0
							? t("findTotal", { total })
							: t(shown < total ? "findPositionCut" : "findPosition", { position, total, shown })
					: null}
			</span>
			{searching && (
				<>
					<Button variant="ghost" size="xs" aria-label={t("findPrevious")} disabled={!total} onClick={() => onStep(-1)}>
						<ChevronUp className="size-3.5" aria-hidden />
					</Button>
					<Button variant="ghost" size="xs" aria-label={t("findNext")} disabled={!total} onClick={() => onStep(1)}>
						<ChevronDown className="size-3.5" aria-hidden />
					</Button>
					<Button variant="ghost" size="xs" aria-label={t("findClear")} onClick={() => onText("")}>
						<X className="size-3.5" aria-hidden />
					</Button>
				</>
			)}
		</div>
	);
}

/** One tick on the match strip: where it is (0–1 down the log) and what it marks. */
interface StripTick {
	at: number;
	line: number;
	kind: LogTickKind | "match";
}

/**
 * The strip on the right edge of the log: error and warning ticks, find matches, and — for a log
 * longer than the window — the stretch that is drawn. A tick jumps to its line. It is a pointer aid
 * beside find and "Go to line", which are what the keyboard uses, so it is hidden from the
 * accessibility tree.
 */
function MatchStrip({
	ticks,
	window,
	onJump,
}: {
	ticks: readonly StripTick[];
	window: { from: number; to: number } | null;
	onJump: (line: number) => void;
}) {
	const t = useTranslations("jobs.detail");
	return (
		<div className="pointer-events-none absolute inset-y-0 right-0 w-2" aria-hidden data-slot="job-log-strip-marks">
			{window && (
				<div
					className="absolute right-0 w-2 bg-muted"
					style={{ top: `${window.from * 100}%`, height: `${Math.max(1, (window.to - window.from) * 100)}%` }}
				/>
			)}
			{ticks.map((tick) => (
				<button
					type="button"
					tabIndex={-1}
					aria-label={t("goToLine", { line: tick.line })}
					key={`${tick.kind}:${tick.line}`}
					onClick={() => onJump(tick.line)}
					className={cn(
						"pointer-events-auto absolute right-0 h-0.5 w-2",
						tick.kind === "error" ? "bg-destructive" : tick.kind === "warning" ? "bg-warning" : "bg-foreground",
					)}
					style={{ top: `${tick.at * 100}%` }}
				/>
			))}
		</div>
	);
}

/** Thins ticks of one kind to at most {@link STRIP_RESOLUTION}: nearby ones share a mark. */
function thin(ticks: StripTick[]): StripTick[] {
	const seen = new Set<number>();
	return ticks.filter((tick) => {
		const slot = Math.round(tick.at * STRIP_RESOLUTION);
		if (seen.has(slot)) return false;
		seen.add(slot);
		return true;
	});
}

/** The label of a phase section, by its phase. */
function usePhaseLabel(): (section: LogSection) => string {
	const t = useTranslations("jobs.log.phases");
	return (section) => (section.phase === null ? t("start") : t(section.phase));
}

/** A phase's header: its name, line range, duration (ticking while it runs) and, folded, its matches. */
function PhaseHeader({
	section,
	label,
	open,
	live,
	matches,
	onToggle,
}: {
	section: LogSection;
	label: string;
	open: boolean;
	live: boolean;
	matches: number;
	onToggle: () => void;
}) {
	const t = useTranslations("jobs.log");
	const now = useSecondsClock();
	const ended = section.endedAt ? Date.parse(section.endedAt) : live ? now : null;
	const took = section.startedAt && ended !== null ? ended - Date.parse(section.startedAt) : null;
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<button
			type="button"
			onClick={onToggle}
			aria-expanded={open}
			className="sticky top-0 z-[var(--z-raised)] flex w-full items-center gap-2 border-b bg-background/95 px-2 py-1 text-left font-sans text-ui-sm text-text-secondary hover:bg-muted"
			data-slot="job-log-phase"
			data-phase={section.phase ?? "start"}
		>
			<Chevron className="size-3.5 shrink-0" aria-hidden />
			<span className="font-medium text-text-primary">{label}</span>
			<span className="tabular-nums text-text-tertiary">
				{section.end > section.start ? t("phaseLines", { from: section.start + 1, to: section.end }) : t("phaseNoLines")}
			</span>
			{took !== null && <span className="tabular-nums text-text-tertiary">{formatDuration(took)}</span>}
			{live && <StatusBadge status="live" tier="live" label={t("phaseRunning")} />}
			{!open && matches > 0 && (
				<span className="ml-auto tabular-nums text-text-tertiary">{t("phaseMatches", { count: matches })}</span>
			)}
		</button>
	);
}

/** A detached window read from the server around a line the stream has not delivered yet. */
interface DetachedWindow {
	first: number;
	lines: LogLine[];
}

/** What the log pane is given. */
export interface JobLogProps {
	logs: readonly JobLogEntry[];
	/** The job's status, for the wording while it has written nothing. */
	status: string;
	/** Whether the job is still queued or running. */
	active: boolean;
	createdAt: string | Date | null;
	org: string;
	/** The job's id: find, the window read and the download address the log by it. */
	jobId?: string;
	/** The log stream's state; null when there is none (`useJobLogStream`). */
	stream: EventStreamState | null;
	onReconnect: () => void;
	/** A line to go to (the verdict's "Go to line N"); `seq` makes asking twice for one line count. */
	goTo?: { line: number; seq: number } | null;
	/** The job is queued and held by a staff incident switch-off of the org's own runners. */
	heldByIncident?: boolean;
}

/**
 * The job's log: the Log tab of the job pane, filling the pane under its verdict (§3.2).
 *
 * LINES, NOT ROWS. A `job_logs` row is what the runner buffered in a second; the tab cuts rows into
 * lines (lib/jobs/log-lines.ts) and numbers, finds and draws those, by the same rule the server's
 * find, window read and download use.
 *
 * PHASES. The runner's `::phase` markers (SYSTEM stream, Jobs S6) cut the log into sections with a
 * sticky header each: name, line range, duration. The live phase, or the one the job ended in, is
 * open; earlier ones are folded, and a folded one says how many find matches it holds. A log with
 * no markers is one section with no header, drawn as before.
 *
 * FIND is over the WHOLE log, on the server (Jobs S7), and answers line numbers; Enter and
 * Shift+Enter step through them, and a match outside the drawn window re-centres the window on it.
 * A match the stream has not delivered yet is read from the server as a detached window.
 *
 * IT FOLLOWS THE END ONLY WHILE THE READER IS AT THE END. It stops the moment they scroll away,
 * counts what arrived since, and offers "N new lines · Jump to latest" to go back. Follow / pause on
 * the strip does the same by hand.
 *
 * IT DRAWS A WINDOW, NOT THE WHOLE LOG: at most {@link LOG_WINDOW} lines, the newest first, with
 * "Show earlier lines" and "Go to line 1" above them. While the reader follows the end the window
 * slides with it; once they scroll away its first line is PINNED, so new output never pulls the
 * lines they are reading out from under them. Line numbers are the line's place in the whole log.
 */
export function JobLog({
	logs,
	status,
	active,
	createdAt,
	org,
	jobId,
	stream,
	onReconnect,
	goTo = null,
	heldByIncident = false,
}: JobLogProps) {
	const t = useTranslations("jobs.log");
	const hydrated = useHydrated();
	const phaseLabel = usePhaseLabel();
	const scroller = useRef<HTMLDivElement>(null);
	const findInput = useRef<HTMLInputElement>(null);
	const [following, setFollowing] = useState(true);
	// The first line drawn while the reader is away from the end (or asked for earlier lines);
	// null while the window slides with the end.
	const [pinned, setPinned] = useState<number | null>(null);
	// How many lines there were when the reader left the end, for "N new lines".
	const [leftAt, setLeftAt] = useState<number | null>(null);
	// The height the content had before earlier lines were added above it. Written by the click.
	const heightBefore = useRef<number | null>(null);
	const wrap = useSyncExternalStore(subscribeWrap, readWrap, () => true);
	const [findText, setFindText] = useState("");
	const [position, setPosition] = useState(0);
	// The line the reader jumped to, to scroll to and mark.
	const [target, setTarget] = useState<number | null>(null);
	const [opened, setOpened] = useState<Record<number, boolean>>({});
	const [detached, setDetached] = useState<DetachedWindow | null>(null);

	const lines = useMemo(() => expandLogLines(logs), [logs]);
	const structure = useMemo(() => buildLogSections(lines), [lines]);
	const ticks = useMemo(() => logTicks(lines), [lines]);

	const toggleWrap = (): void => writeWrap(!wrap);

	useShortcut(SHORTCUT_JOBS_FIND, (event) => {
		event.preventDefault();
		findInput.current?.focus();
		findInput.current?.select();
	});

	const query = useDebouncedValue(findText.trim(), 250);
	const searching = jobId !== undefined && query.length >= FIND_MIN_CHARS;
	const found = useQuery({
		...orpc.jobs.logFind.queryOptions({ input: { id: jobId ?? "", text: query } }),
		enabled: searching,
	});
	const matchLines = useMemo(() => (searching ? (found.data?.lines ?? []) : []), [searching, found.data]);
	const matchSet = useMemo(() => new Set(matchLines), [matchLines]);

	const sliding = Math.max(0, lines.length - LOG_WINDOW);
	const first = pinned !== null ? Math.min(pinned, sliding) : sliding;

	/** Re-centres the window on line `line` (from 1, a line the log holds), opens its phase, and marks it. */
	const placeAt = (line: number): void => {
		setFollowing(false);
		setLeftAt((was) => was ?? lines.length);
		setTarget(line);
		setDetached(null);
		setPinned(Math.max(0, line - 1 - LOG_WINDOW / 2));
		const index = line - 1;
		const section = structure.sections.findIndex((s) => index >= s.start && index < s.end);
		if (section >= 0) setOpened((was) => ({ ...was, [section]: true }));
	};

	/** Goes to line `line`; one the stream has not delivered yet is read from the server as a window. */
	const jumpTo = (line: number): void => {
		if (line <= lines.length) {
			placeAt(line);
			return;
		}
		if (jobId === undefined) return;
		setFollowing(false);
		setLeftAt((was) => was ?? lines.length);
		setTarget(line);
		void orpcWindow(jobId, Math.max(1, line - LOG_WINDOW / 2)).then(setDetached);
	};

	/** Steps to the next or previous find match. */
	const step = (by: 1 | -1): void => {
		if (matchLines.length === 0) return;
		const next = position === 0 ? (by === 1 ? 1 : matchLines.length) : ((position - 1 + by + matchLines.length) % matchLines.length) + 1;
		setPosition(next);
		const line = matchLines[next - 1];
		if (line !== undefined) jumpTo(line);
	};

	// A new search starts again at its first match.
	const [searched, setSearched] = useState(query);
	if (searched !== query) {
		setSearched(query);
		setPosition(0);
	}

	// The verdict's "Go to line N" (a line the log holds: the verdict read it off these lines), taken
	// once per request while rendering.
	const [handledGoTo, setHandledGoTo] = useState<number | null>(null);
	if (goTo !== null && goTo.seq !== handledGoTo) {
		setHandledGoTo(goTo.seq);
		if (goTo.line <= lines.length) placeAt(goTo.line);
	}

	useLayoutEffect(() => {
		const el = scroller.current;
		if (el === null) return;
		if (heightBefore.current !== null) {
			// Earlier lines were added above: keep the reader's place.
			el.scrollTop += el.scrollHeight - heightBefore.current;
			heightBefore.current = null;
			return;
		}
		if (target !== null) {
			el.querySelector(`[data-line="${target}"]`)?.scrollIntoView?.({ block: "center" });
			return;
		}
		if (following) el.scrollTop = el.scrollHeight;
	}, [lines.length, first, following, target, detached, opened]);

	/** Whether the pane is scrolled to (within a few pixels of) its end. */
	const atEnd = (el: HTMLDivElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight <= AT_END_SLACK;

	/** The reader scrolled: follow the end exactly while they are at it. */
	const onScroll = (): void => {
		const el = scroller.current;
		if (el === null || detached !== null) return;
		const end = atEnd(el);
		if (end === following) return;
		setFollowing(end);
		setLeftAt(end ? null : lines.length);
		// Leaving the end pins the window where it is; coming back lets it slide again.
		setPinned(end ? null : first);
		if (end) setTarget(null);
	};

	/** Back to the newest line, and following again. */
	const jumpToLatest = (): void => {
		setFollowing(true);
		setPinned(null);
		setLeftAt(null);
		setTarget(null);
		setDetached(null);
	};

	/** Follow / pause, by hand. */
	const toggleFollow = (): void => {
		if (following) {
			setFollowing(false);
			setLeftAt(lines.length);
			setPinned(first);
		} else jumpToLatest();
	};

	/** Draws one more window of lines above the first one drawn. */
	const showEarlier = (): void => {
		heightBefore.current = scroller.current?.scrollHeight ?? null;
		setFollowing(false);
		setLeftAt((was) => was ?? lines.length);
		setPinned(Math.max(0, first - LOG_WINDOW));
	};

	// Which sections are open: the one the job is in or ended in (the last), unless the reader
	// folded it; earlier ones folded unless the reader opened them. One section is always open.
	const named = structure.sections.some((s) => s.phase !== null);
	const lastSection = structure.sections.length - 1;
	const isOpen = (i: number): boolean => !named || (opened[i] ?? i === lastSection);
	const toggleSection = (i: number): void => setOpened((was) => ({ ...was, [i]: !isOpen(i) }));
	const matchesIn = (s: LogSection): number => matchLines.filter((n) => n - 1 >= s.start && n - 1 < s.end).length;

	const total = Math.max(lines.length, 1);
	const stripTicks = useMemo(
		() => [
			...thin(ticks.filter((k) => k.kind === "error").map((k) => ({ at: k.index / total, line: k.index + 1, kind: k.kind }))),
			...thin(ticks.filter((k) => k.kind === "warning").map((k) => ({ at: k.index / total, line: k.index + 1, kind: k.kind }))),
			...thin(matchLines.map((n) => ({ at: (n - 1) / total, line: n, kind: "match" as const }))),
		],
		[ticks, matchLines, total],
	);

	const newLines = leftAt === null ? 0 : Math.max(0, lines.length - leftAt);
	const download = jobId ? `/api/stream/jobs/${jobId}/download` : null;

	/** The blocks of a stretch of lines, cut at fixed places in the WHOLE log so their memos hold. */
	const blocksOf = (from: number, to: number) => {
		const out: ReactNode[] = [];
		let run = from;
		const flush = (end: number) => {
			for (let start = run - (run % LOG_BLOCK); start < end; start += LOG_BLOCK) {
				const a = Math.max(start, run);
				const b = Math.min(start + LOG_BLOCK, end);
				if (a < b) {
					out.push(
						<LogBlock
							key={`${a}`}
							lines={lines.slice(a, b)}
							firstNumber={a + 1}
							hydrated={hydrated}
							wrap={wrap}
							current={target !== null && target > a && target <= b ? target : null}
							matches={matchSet}
						/>,
					);
				}
			}
		};
		// Marker lines are structure, not text: they are left out of the drawn lines.
		for (let i = from; i < to; i += 1) {
			if (structure.markers.has(i)) {
				flush(i);
				run = i + 1;
			}
		}
		flush(to);
		return out;
	};

	return (
		<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/20" data-slot="job-log">
			{/* A finished job with no log has nothing for this strip to hold: no count to give, nothing to
			    find, wrap or download, no stream to watch. The empty state below says it once. */}
			{(lines.length > 0 || active) && (
			<div className={cn(JOB_LOG_STRIP, "gap-3 font-sans text-ui-sm text-text-tertiary")} data-slot="job-log-strip">
				{lines.length > 0 && <span className="font-mono text-ui-xs tabular-nums">{t("lines", { count: lines.length })}</span>}
				{jobId !== undefined && lines.length > 0 && (
					<FindField
						text={findText}
						onText={setFindText}
						position={position}
						total={searching && found.data ? found.data.total : null}
						shown={matchLines.length}
						onStep={step}
						inputRef={findInput}
					/>
				)}
				<span className="ml-auto flex items-center gap-1">
					<StreamState active={active} state={stream} onReconnect={onReconnect} />
					{active && lines.length > 0 && (
						<Button variant="ghost" size="xs" onClick={toggleFollow} aria-pressed={following}>
							{following ? <Pause className="size-3.5" aria-hidden /> : <Play className="size-3.5" aria-hidden />}
							{following ? t("pause") : t("follow")}
						</Button>
					)}
					{lines.length > 0 && (
						<Button variant="ghost" size="icon-xs" onClick={toggleWrap} aria-pressed={wrap} aria-label={t("wrap")} title={t("wrap")}>
							<WrapText className="size-3.5" aria-hidden />
						</Button>
					)}
					{download !== null && lines.length > 0 && (
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("download")}
							title={t("download")}
							nativeButton={false}
							render={<a href={download} download />}
						>
							<Download className="size-3.5" aria-hidden />
						</Button>
					)}
				</span>
			</div>
			)}
			{/* The log itself: `role="log"`, never announced line by line (the verdict and the strip
			    say what changed); focusable so the keyboard can scroll it. */}
			<div className="relative min-h-0 flex-1">
				<div
					ref={scroller}
					onScroll={onScroll}
					tabIndex={0}
					role="log"
					aria-live="off"
					aria-label={t("label")}
					className={cn(
						"h-full overflow-y-auto bg-surface py-1.5 font-mono text-ui-sm leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
						!wrap && "overflow-x-auto",
					)}
				>
					{lines.length === 0 && detached === null ? (
						<LogEmpty status={status} createdAt={createdAt} org={org} jobId={jobId} heldByIncident={heldByIncident} />
					) : detached !== null ? (
						<div className="pb-10" data-slot="job-log-detached">
							<div className="mb-2 flex items-center gap-3 px-2 font-sans text-ui-sm text-text-tertiary">
								<span className="tabular-nums">
									{t("detached", { from: detached.first, to: detached.first + detached.lines.length - 1 })}
								</span>
								<Button variant="outline" size="sm" className="h-6 px-2 text-ui-sm" onClick={jumpToLatest}>
									{t("backToLog")}
								</Button>
							</div>
							<LogBlock
								lines={detached.lines}
								firstNumber={detached.first}
								hydrated={hydrated}
								wrap={wrap}
								current={target}
								matches={matchSet}
							/>
						</div>
					) : (
						<div className="pb-10">
							{first > 0 && (
								<div className="mb-2 flex items-center gap-3 px-2 font-sans text-ui-sm text-text-tertiary">
									<Button variant="outline" size="sm" className="h-6 px-2 text-ui-sm" onClick={showEarlier}>
										{t("showEarlier")}
									</Button>
									<Button variant="ghost" size="sm" className="h-6 px-2 text-ui-sm" onClick={() => jumpTo(1)}>
										{t("goToFirst")}
									</Button>
									<span className="tabular-nums">{t("earlierHidden", { count: first })}</span>
								</div>
							)}
							{structure.sections.map((section, i) => {
								if (section.end <= first && section.phase === null) return null;
								const open = isOpen(i);
								const live = active && i === lastSection && section.phase !== null;
								return (
									<section key={`${section.phase ?? "start"}:${section.start}`} data-slot="job-log-section">
										{named && (
											<PhaseHeader
												section={section}
												label={phaseLabel(section)}
												open={open}
												live={live}
												matches={matchesIn(section)}
												onToggle={() => toggleSection(i)}
											/>
										)}
										{open && blocksOf(Math.max(section.start, first), section.end)}
									</section>
								);
							})}
							{active && (
								<div className="mt-2 flex gap-4 px-2" aria-hidden>
									<span className="w-12" />
									<span className="w-[85px]" />
									<span className="block h-4 w-2 animate-pulse bg-muted-foreground/30" />
								</div>
							)}
						</div>
					)}
				</div>
				{lines.length > LOG_BLOCK && (
					<MatchStrip
						ticks={stripTicks}
						window={lines.length > LOG_WINDOW ? { from: first / total, to: Math.min(1, (first + LOG_WINDOW) / total) } : null}
						onJump={jumpTo}
					/>
				)}
			</div>
			{!following && lines.length > 0 && (
				<Button
					variant="outline"
					size="sm"
					className="absolute bottom-4 right-6 z-[var(--z-raised)] bg-background font-sans shadow-sm"
					onClick={jumpToLatest}
				>
					<ArrowDown className="mr-1.5 size-3.5" aria-hidden />
					{newLines > 0 ? t("newLines", { count: newLines }) : t("jumpToLatest")}
				</Button>
			)}
		</div>
	);
}

/** Tells this tab's readers of the wrap choice that it changed (the `storage` event covers other tabs). */
const wrapListeners = new Set<() => void>();

/** Subscribes to the wrap choice. */
function subscribeWrap(onChange: () => void): () => void {
	wrapListeners.add(onChange);
	window.addEventListener("storage", onChange);
	return () => {
		wrapListeners.delete(onChange);
		window.removeEventListener("storage", onChange);
	};
}

/** The reader's wrap choice on this browser; wrapped unless they turned it off. */
function readWrap(): boolean {
	return window.localStorage.getItem(WRAP_KEY) !== "0";
}

/** Keeps the wrap choice on this browser. */
function writeWrap(wrap: boolean): void {
	window.localStorage.setItem(WRAP_KEY, wrap ? "1" : "0");
	for (const listener of wrapListeners) listener();
}

/** The server's window read (Jobs S7) around a line the stream has not delivered, as lines. */
async function orpcWindow(jobId: string, from: number): Promise<DetachedWindow> {
	const w = await rpcClient.jobs.logWindow({ id: jobId, from, limit: LOG_WINDOW });
	return {
		first: w.first,
		lines: w.lines.map((l) => ({ key: `${l.id}:${l.ord}`, id: l.id, text: l.text, stream_type: l.stream_type, created_at: l.created_at })),
	};
}
