"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@repo/ui/tooltip";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@repo/ui/hover-card";
import { PROVIDER_LABELS, ProviderIcon } from "@repo/ui/provider-icon";
import { lookup } from "@/lib/typed-object";
import type { JobWithMeta } from "@/app/server/actions/jobs";
import type { ProvisionJobStatus, ProvisionJobType } from "@/lib/db/schema";
import { formatDuration, formatRelative } from "@repo/format";
import { JOB_TYPES } from "@/lib/jobs/format";
import { JobAuthor, type JobAuthorInfo } from "@/components/jobs/job-author";
import { ReleaseNotesPopover } from "@/components/runners/release-notes-popover";
import { projectHref } from "@/lib/routing";
import type { ColumnDef } from "@tanstack/react-table";
import { ArrowRight, Layers, Server } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useSyncExternalStore } from "react";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useTranslations } from "next-intl";
import { jobTypeLabel } from "@/components/jobs/jobs-facets";
import { useFormatLocale } from "@/components/i18n/primitive-words";

export { JOB_TYPES };

/** A job row enriched with joined project/runner/provider/environment data (the jobs page read). */
type JobRow = JobWithMeta;

/** A job's detail page. */
export function jobHref(orgSlug: string, jobId: string): string {
  return `/${orgSlug}/~/jobs/${jobId}`;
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

/** Renders a grayscale job status, with a tooltip surfacing the error on FAILED. */
function JobStatus({
  status,
  errorMessage,
}: {
  status: ProvisionJobStatus;
  errorMessage?: string | null;
}) {
  const badge = <StatusBadge status={status} />;
  if (status === "FAILED" && errorMessage) {
    const truncated =
      errorMessage.length > 120
        ? `${errorMessage.slice(0, 120)}...`
        : errorMessage;
    return (
      <Tooltip>
        <TooltipTrigger render={badge} />
        <TooltipContent side="top" className="max-w-xs text-xs">
          {truncated}
        </TooltipContent>
      </Tooltip>
    );
  }
  return badge;
}

/**
 * The Project cell — the provider logo (full color when the job's cloud identity is connected,
 * grayscale otherwise) + a truncating project name, wrapped in a HoverCard that surfaces the
 * provider and a link to open the project. Rows are clickable, so the trigger stops propagation.
 */
function ProjectCell({
  orgSlug,
  projectName,
  projectSlug,
  provider,
  connected,
}: {
  orgSlug: string;
  projectName: string | null;
  projectSlug: string | null;
  provider: string | null;
  connected: boolean;
}) {
  const t = useTranslations("jobs.columns");
  const icon = provider ? (
    <ProviderIcon
      provider={provider}
      size={18}
      mono={!connected}
      className="shrink-0"
    />
  ) : null;

  // No project (e.g. an org-level job) — nothing to link to, so skip the hover card.
  if (!projectName) {
    return (
      <div className="flex items-center gap-1.5">
        {icon}
        <span className="text-xs text-muted-foreground">—</span>
      </div>
    );
  }

  const label = provider
    ? (lookup(PROVIDER_LABELS, provider) ?? provider)
    : null;

  return (
    <HoverCard>
      <HoverCardTrigger
        delay={150}
        closeDelay={80}
        render={
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            className="flex min-w-0 max-w-[220px] items-center gap-1.5 text-left"
          >
            {icon}
            <span className="truncate text-xs font-medium text-foreground">
              {projectName}
            </span>
          </button>
        }
      />
      <HoverCardContent align="start" className="w-64 p-3">
        <div className="flex items-center gap-2">
          {provider && (
            <ProviderIcon
              provider={provider}
              size={22}
              mono={!connected}
              className="shrink-0"
            />
          )}
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground">
              {projectName}
            </p>
            {label && (
              <p className="text-ui-xs text-muted-foreground">{label}</p>
            )}
          </div>
        </div>
        {projectSlug && (
          <Link
            href={projectHref(orgSlug, projectSlug)}
            onClick={(e) => e.stopPropagation()}
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-foreground hover:underline"
          >
            {t("openProject")}
            <ArrowRight className="size-3" />
          </Link>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * The Runner cell — the runner name; for a real release version (not `dev`), it's a button that
 * opens the release-notes / changelog popover (the same one the runners table uses). Stops row
 * propagation so opening the popover doesn't navigate to the job.
 */
function RunnerCell({
  runnerId,
  runnerName,
  runnerVersion,
}: {
  runnerId: string | null;
  runnerName: string | null;
  runnerVersion: string | null;
}) {
  if (!runnerId && !runnerName)
    return <span className="text-xs text-muted-foreground">—</span>;

  const name = runnerName ?? runnerId?.slice(0, 8);
  const isRelease = Boolean(runnerVersion) && runnerVersion !== "dev";

  if (!isRelease) {
    return (
      <div className="flex items-center gap-1.5">
        <Server className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-xs text-foreground">{name}</span>
        {runnerVersion && (
          <span className="font-mono text-ui-2xs text-muted-foreground">
            {runnerVersion}
          </span>
        )}
      </div>
    );
  }

  return (
    <span className="inline-flex" onClick={(e) => e.stopPropagation()}>
      <ReleaseNotesPopover version={runnerVersion}>
        <button type="button" className="flex items-center gap-1.5 text-left">
          <Server className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-xs text-foreground hover:underline">
            {name}
          </span>
          <span className="font-mono text-ui-2xs text-muted-foreground">
            v{runnerVersion}
          </span>
        </button>
      </ReleaseNotesPopover>
    </span>
  );
}

/** A column's header, in the interface language. */
function ColumnHeader({ label }: { label: "type" | "status" | "project" | "runner" | "environment" | "initiated" }) {
  const t = useTranslations("jobs.columns");
  return t(label);
}

/** The Type cell: the job's kind, linked to the job, with its one-line description. */
function TypeCell({ orgSlug, jobId, type }: { orgSlug: string; jobId: string; type: ProvisionJobType }) {
  const t = useTranslations("jobs");
  const info = lookup(JOB_TYPES, type);
  const Icon = info?.icon;
  // The row's REAL LINK (F025): an `<a href>` to the job, so a cmd-, ctrl- or middle-click
  // opens it in a new tab and "copy link" works. The row's own click handler covers a plain
  // click anywhere else on the row; the link stops that click from navigating twice.
  return (
    <Link
      href={jobHref(orgSlug, jobId)}
      onClick={(e) => e.stopPropagation()}
      className="flex items-center gap-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {Icon && <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
      <div className="min-w-0">
        <span className="text-xs font-medium">{jobTypeLabel(t, type)}</span>
        {info && (
          <p className="hidden text-ui-2xs text-muted-foreground sm:block">
            {t(`types.${type}.description`)}
          </p>
        )}
      </div>
    </Link>
  );
}

/**
 * The jobs table columns. `showProject` is false in a project-scoped context (the project is
 * implied). `authorById` resolves each job's initiator to the org-member identity for the avatar.
 * `orgSlug` builds the project link in the Project cell's hover card.
 */
export function buildJobColumns({
  showProject = true,
  authorById,
  orgSlug,
}: {
  showProject?: boolean;
  authorById: Map<string, JobAuthorInfo>;
  orgSlug: string;
}): ColumnDef<JobRow>[] {
  const columns: ColumnDef<JobRow>[] = [
    {
      accessorKey: "job_type",
      header: () => <ColumnHeader label="type" />,
      enableSorting: true,
      cell: ({ row }) => (
        <TypeCell orgSlug={orgSlug} jobId={row.original.id} type={row.getValue<ProvisionJobType>("job_type")} />
      ),
    },
    {
      accessorKey: "status",
      header: () => <ColumnHeader label="status" />,
      enableSorting: true,
      cell: ({ row }) => {
        const { status, error_message } = row.original;
        return (
          <div className="flex items-center gap-2">
            <JobStatus status={status} errorMessage={error_message} />
            <JobDuration job={row.original} />
          </div>
        );
      },
    },
  ];

  if (showProject) {
    columns.push({
      accessorKey: "project_id",
      header: () => <ColumnHeader label="project" />,
      enableSorting: false,
      cell: ({ row }) => {
        const {
          project_name,
          project_slug,
          cloud_provider,
          cloud_identity_status,
        } = row.original;
        // A degraded identity authenticated fine (it just lacks some provisioning
        // permissions) — it still counts as connected for the color treatment.
        const connected =
          cloud_identity_status === "connected" ||
          cloud_identity_status === "degraded";
        return (
          <ProjectCell
            orgSlug={orgSlug}
            projectName={project_name}
            projectSlug={project_slug}
            provider={cloud_provider}
            connected={connected}
          />
        );
      },
    });
  }

  columns.push(
    {
      accessorKey: "runner_id",
      header: () => <ColumnHeader label="runner" />,
      enableSorting: false,
      cell: ({ row }) => {
        const { runner_id, runner_name, runner_version } = row.original;
        return (
          <RunnerCell
            runnerId={runner_id}
            runnerName={runner_name}
            runnerVersion={runner_version}
          />
        );
      },
    },
    {
      id: "environment",
      header: () => <ColumnHeader label="environment" />,
      enableSorting: false,
      cell: ({ row }) => {
        const { environment_name } = row.original;
        if (!environment_name)
          return <span className="text-xs text-muted-foreground">—</span>;
        return (
          <div className="flex items-center gap-1.5">
            <Layers className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="text-xs text-foreground">{environment_name}</span>
          </div>
        );
      },
    },
    {
      id: "when",
      header: () => <ColumnHeader label="initiated" />,
      enableSorting: true,
      accessorFn: (row) => row.created_at,
      cell: ({ row }) => {
        const { created_at, user_id } = row.original;
        const author = user_id ? (authorById.get(user_id) ?? null) : null;
        return (
          <div className="flex items-center justify-end gap-2">
            {created_at && (
              <RelativeTime at={created_at} />
            )}
            <JobAuthor author={author} />
          </div>
        );
      },
    },
  );

  return columns;
}
