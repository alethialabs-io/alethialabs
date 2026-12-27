"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from "@repo/ui/utils";
import { formatDuration, formatRelative } from "@repo/format";
import { JOB_TYPES } from "@/lib/jobs/format";
import { jobDetailHref } from "@/lib/routing";
import { type ReactNode, useSyncExternalStore } from "react";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useTranslations } from "next-intl";
import { useFormatLocale } from "@/components/i18n/primitive-words";

export { JOB_TYPES };

/** A job's detail page. */
export function jobHref(orgSlug: string, jobId: string): string {
  return jobDetailHref(orgSlug, jobId);
}

const RUNNING = new Set(["QUEUED", "CLAIMED", "PROCESSING"]);

/**
 * Ticks once a second so an in-flight job's elapsed time stays live.
 *
 * The rows are server-rendered since the jobs page prefetches them (#6113), and "now" on the server
 * is not "now" in the hydrating browser: printing the elapsed time during hydration is a text
 * mismatch, React #418, and React throws the page's server HTML away. So the clock is read only
 * once hydration is over (`useHydrated`, #5786) — the row itself still paints on first load.
 */
export function LiveDuration({ createdAt }: { createdAt: Date | string }) {
  const now = useSecondsClock();
  return (
    <ClockSlot sizer={DURATION_SIZER} className="text-xs tabular-nums text-muted-foreground">
      {now === null ? null : formatDuration(now - new Date(createdAt).getTime())}
    </ClockSlot>
  );
}

// ── The seconds clock ────────────────────────────────────────────────────────────────────────────
// One interval for every live duration on the page, read through `useSyncExternalStore`: "now" is a
// value of an external store, not something a render reads off `Date.now()` (react-hooks/purity),
// and its server snapshot is `null`, which is what keeps the server render and the hydrating render
// in agreement (#418) — the job `useHydrated` did here before.
const clockListeners = new Set<() => void>();
let clockNow: number | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;

/** Subscribes to the once-a-second tick; the first subscriber starts it, the last one stops it. */
function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener);
  if (clockTimer === null) {
    // A reading taken by a render that never subscribed may be old; React re-reads the snapshot
    // straight after subscribing, so a fresh one here shows at once.
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const l of clockListeners) l();
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
      // A stopped clock is not a reading: the next subscriber reads the time afresh.
      clockNow = null;
    }
  };
}

/** The current second in the browser — read afresh when no tick has been taken yet. */
function getClockSnapshot(): number {
  if (clockNow === null) clockNow = Date.now();
  return clockNow;
}

/** No clock on the server, nor in the render that hydrates its HTML. */
function getServerClockSnapshot(): null {
  return null;
}

/** "Now" to the second in the browser, `null` on the server and through hydration. */
export function useSecondsClock(): number | null {
  return useSyncExternalStore(subscribeClock, getClockSnapshot, getServerClockSnapshot);
}

/**
 * "3 minutes ago", read against the browser's clock only after hydration — for the same #418
 * reason as `LiveDuration`. `<time>` carries the instant itself for assistive tech meanwhile.
 */
export function RelativeTime({ at }: { at: Date | string }) {
  const hydrated = useHydrated();
  const formatLocale = useFormatLocale();
  const instant = new Date(at);
  // A value that is not a date (a malformed string, Postgres `infinity`) must not take the whole
  // table down: `toISOString()` throws on it, and `formatRelative` already answers "—".
  if (Number.isNaN(instant.getTime())) {
    return <span className="text-xs text-muted-foreground">{formatRelative(null)}</span>;
  }
  return (
    <time dateTime={instant.toISOString()} className="text-xs text-muted-foreground">
      <ClockSlot sizer={RELATIVE_SIZER}>{hydrated ? formatRelative(instant, undefined, formatLocale) : null}</ClockSlot>
    </time>
  );
}

/** The three instants a job's duration is read from, and the status that says whether it still runs. */
export interface JobTimes {
  status: string;
  created_at: Date | string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
}

/**
 * What a job's duration IS, decided once for the list and the job's own page:
 *
 * - `live` — still queued or running: the time since it was created, read off the clock;
 * - `ran` — finished after starting: created to completed;
 * - `never-started` — finished without ever starting (cancelled or failed in the queue). It has no
 *   run time: created to completed is all wait, and shown bare it made a plan cancelled after 120
 *   days in the queue read as a 120-day run (#6732). `started_at` is stamped on the first PROCESSING;
 * - `none` — nothing to state: no creation time, or a finished job with no completion time.
 */
export type JobDurationReading =
  | { kind: "live"; since: Date | string }
  | { kind: "ran"; ms: number }
  | { kind: "never-started"; waitedMs: number }
  | { kind: "none" };

/** See {@link JobDurationReading}. */
export function readJobDuration(job: JobTimes): JobDurationReading {
  if (!job.created_at) return { kind: "none" };
  if (job.completed_at) {
    const ms = new Date(job.completed_at).getTime() - new Date(job.created_at).getTime();
    return job.started_at ? { kind: "ran", ms } : { kind: "never-started", waitedMs: ms };
  }
  return RUNNING.has(job.status) ? { kind: "live", since: job.created_at } : { kind: "none" };
}

/**
 * A job's duration, in the one wording both jobs surfaces use. The list has a narrow cell and
 * says "Never started"; the job's own page has the room to add how long it waited.
 */
export function JobDuration({ job, detail = false }: { job: JobTimes; detail?: boolean }) {
  const t = useTranslations("jobs.duration");
  const reading = readJobDuration(job);
  switch (reading.kind) {
    case "live":
      return <LiveDuration createdAt={reading.since} />;
    case "ran":
      return <span className="text-xs tabular-nums text-muted-foreground">{formatDuration(reading.ms)}</span>;
    case "never-started":
      return (
        <span className="text-xs text-muted-foreground">
          {detail ? t("neverStartedWaited", { duration: formatDuration(reading.waitedMs) }) : t("neverStarted")}
        </span>
      );
    case "none":
      return null;
  }
}

/** Widest strings each clock cell prints, so the slot is that wide before the clock is read. */
const RELATIVE_SIZER = "less than a minute ago";
const DURATION_SIZER = "00h 00m";

/**
 * Reserves the clock text's width while it is blank during hydration, so the table does not
 * reflow when the text arrives a commit later (the invisible-sizer pattern of #5849). The sizer
 * and the text share one grid cell; the wider of the two sets the width.
 */
export function ClockSlot({
  sizer,
  className,
  children,
}: {
  sizer: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span className={cn("inline-grid whitespace-nowrap", className)}>
      <span aria-hidden className="invisible col-start-1 row-start-1">
        {sizer}
      </span>
      <span className="col-start-1 row-start-1">{children}</span>
    </span>
  );
}
