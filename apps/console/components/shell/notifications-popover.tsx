"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Bell, ClipboardList, LifeBuoy, Siren } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useMemo } from "react";
import { useTranslations } from "next-intl";
import { formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { setStackHidden } from "@repo/ui/notify";
import { Skeleton } from "@repo/ui/skeleton";
import { RegionError } from "@repo/ui/region-error";
import {
  useJobNotifications,
  type JobNotification,
  type NotificationFeed,
} from "@/hooks/use-job-notifications";
import { useAlertNotifications } from "@/hooks/use-alert-notifications";
import type { AlertFeedItem } from "@/lib/queries/alerts-feed";
import {
  useSupportNotifications,
  type SupportNotification,
} from "@/hooks/use-support-notifications";
import { formatCaseNumber } from "@/components/support/cases/case-list-item";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { globalHref } from "@/lib/routing";
import { JOB_TYPES } from "@/lib/jobs/format";
import { SUPPORT_STATUS_LABELS } from "@repo/support/status";
import { cn } from "@repo/ui/utils";
import { isEnumMember } from "@/lib/coerce";

/** A job or support entry unified for the merged, recency-sorted feed. */
type FeedItem =
  | { kind: "job"; ts: number; job: JobNotification }
  | { kind: "support"; ts: number; support: SupportNotification };

/** One of the bell's two sources, named for the sentences that report on it. */
interface FeedSource {
  feed: NotificationFeed;
  /** Which source this is — the error render names it. */
  id: "jobs" | "support" | "alerts";
  /** Why a refused source is missing, as the forbidden render says it. */
  refused: string;
}

/**
 * What the popover body renders besides its rows — the four states the bell must keep apart
 * (#6114): `pending` while a source has not answered and there is nothing to show, `error` for the
 * sources whose read failed (with a retry), `forbidden` for the sources the read router refused
 * (no retry — a refusal answers the same again), and `empty` only when every source ANSWERED and
 * none of the answers holds a row. An error or a refusal is never reported as "all caught up".
 */
function bellBodyState(
  sources: readonly FeedSource[],
  rowCount: number,
): {
  pending: boolean;
  failed: FeedSource[];
  refused: FeedSource[];
  empty: boolean;
} {
  const failed = sources.filter((s) => s.feed.status === "error");
  const refused = sources.filter((s) => s.feed.status === "forbidden");
  const anyPending = sources.some((s) => s.feed.status === "pending");
  const anyReady = sources.some((s) => s.feed.status === "ready");
  return {
    pending: rowCount === 0 && anyPending,
    failed,
    refused,
    empty: rowCount === 0 && anyReady && !anyPending && failed.length === 0,
  };
}

/**
 * Notifications bell + popover for the sidebar profile bar. Composes the two live feeds — jobs
 * (`useJobNotifications`) and support cases (`useSupportNotifications`) — into one recency-sorted
 * list, so the bell surfaces provisioning outcomes and staff/AI case replies together. The unread
 * dot rides the bell for the combined unread count; each row links org-scoped to its job or case,
 * and "Mark all read" clears both feeds.
 */
export function NotificationsPopover() {
  const { org } = useParams<{ org: string }>();
  const t = useTranslations("shell.notifications");
  const jobs = useJobNotifications();
  const support = useSupportNotifications();
  const alerts = useAlertNotifications();

  const unreadCount = jobs.unreadCount + support.unreadCount;
  // Open alerts need someone to act, so they keep the dot lit; they are not "unread" and "Mark all
  // read" leaves them (they close on the Alerts page).
  const openAlerts = alerts.openCount;
  const sources: FeedSource[] = [
    {
      feed: jobs.feed,
      id: "jobs",
      refused: t("jobsRefused"),
    },
    {
      feed: support.feed,
      id: "support",
      refused: t("supportRefused"),
    },
    // A member whose role cannot view alerts simply has no alerts in the bell: unlike a refused job
    // feed, there is nothing of theirs missing, so no sentence says so.
    ...(alerts.feed.status === "forbidden"
      ? []
      : [{ feed: alerts.feed, id: "alerts" as const, refused: "" }]),
  ];

  const feed = useMemo<FeedItem[]>(() => {
    const items: FeedItem[] = [
      ...jobs.notifications.map<FeedItem>((job) => ({
        kind: "job",
        ts: new Date(job.createdAt).getTime(),
        job,
      })),
      ...support.notifications.map<FeedItem>((s) => ({
        kind: "support",
        ts: new Date(s.lastMessageAt).getTime(),
        support: s,
      })),
    ];
    return items.sort((a, b) => b.ts - a.ts);
  }, [jobs.notifications, support.notifications]);

  const body = bellBodyState(sources, feed.length + alerts.alerts.length);
  // The header's summary may only say "All caught up" about sources that answered.
  const summary =
    openAlerts > 0 && unreadCount > 0
      ? `${t("alertsOpen", { count: openAlerts })} · ${t("unread", { count: unreadCount })}`
      : openAlerts > 0
        ? t("alertsOpen", { count: openAlerts })
        : unreadCount > 0
      ? t("unread", { count: unreadCount })
      : body.pending
        ? t("loading")
        : body.failed.length > 0
          ? t("someFailed")
          : t("allCaughtUp");

  /** Marks every job AND support notification read (the header action). */
  function markAllRead(): void {
    jobs.markAllRead();
    support.markAllRead();
  }

  // While the bell is open the toast stack beside it is hidden and its timers wait (SPEC §5.4): the
  // bell holds the durable copy of what the toasts said. Unmounting open must not leave it hidden.
  useEffect(() => () => setStackHidden(false), []);

  return (
    <Popover onOpenChange={(open) => setStackHidden(open)}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="relative h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
          >
            <Bell className="h-4 w-4" />
            {(unreadCount > 0 || openAlerts > 0) && (
              <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-foreground ring-2 ring-background" />
            )}
            {/* The unread dot is drawn, not spoken, so the count rides in the name — "Notifications, 3
                unread" — or a screen reader hears the same name with or without anything new (S-13). */}
            <span className="sr-only">
              {openAlerts > 0
                ? t("bellAlerts", { count: openAlerts })
                : unreadCount > 0
                  ? t("bellUnread", { count: unreadCount })
                  : t("title")}
            </span>
          </Button>
        }
      />
      <PopoverContent className="w-80 p-0" align="end" side="top">
        <div className="flex items-center justify-between border-b border-border/40 px-4 py-3">
          <div>
            <p className="text-sm font-semibold text-foreground">
              {t("title")}
            </p>
            <p className="text-ui-xs text-muted-foreground">
              {summary}
            </p>
          </div>
          {unreadCount > 0 && (
            <button
              type="button"
              onClick={markAllRead}
              className="text-ui-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {t("markAllRead")}
            </button>
          )}
        </div>
        <div className="max-h-[320px] overflow-y-auto">
          {/* Open alerts first: they are the rows that need someone to act. */}
          {alerts.alerts.map((a) => (
            <AlertRow key={`alert-${a.id}`} n={a} org={org} />
          ))}
          {openAlerts > alerts.alerts.length && (
            <Link
              href={globalHref(org, "alerts")}
              className="block border-b border-border/20 px-4 py-2 text-ui-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground"
            >
              {t("alertsMore", { count: openAlerts - alerts.alerts.length })}
            </Link>
          )}
          {feed.map((item) =>
            item.kind === "job" ? (
              <JobRow
                key={`job-${item.job.jobId}`}
                n={item.job}
                org={org}
                onRead={jobs.markAsRead}
              />
            ) : (
              <SupportRow
                key={`support-${item.support.caseId}`}
                n={item.support}
                org={org}
                onRead={support.markAsRead}
              />
            ),
          )}
          {body.pending && (
            <div role="status" aria-label={t("loadingLabel")} data-state="pending">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="flex items-center gap-3 border-b border-border/20 px-4 py-2.5"
                >
                  <Skeleton className="h-5.5 w-5.5 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Skeleton className="h-3 w-2/3" />
                    <Skeleton className="h-2.5 w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          )}
          {body.failed.length > 0 && (
            <RegionError
              title={t("failedTitle")}
              description={
                body.failed.length > 1
                  ? t("failedSeveral")
                  : body.failed[0]?.id === "support"
                    ? t("failedSupport")
                    : body.failed[0]?.id === "alerts"
                      ? t("failedAlerts")
                      : t("failedJobs")
              }
              onRetry={() => {
                for (const s of body.failed) s.feed.retry();
              }}
            />
          )}
          {body.refused.map((s) => (
            <p
              key={s.id}
              data-state="forbidden"
              className="border-b border-border/20 px-4 py-2.5 text-ui-xs text-muted-foreground"
            >
              {s.refused}
            </p>
          ))}
          {body.empty && (
            <EmptyState
              title={t("emptyTitle")}
              description={t("emptyDescription")}
              className="p-6 md:p-6"
            />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** One job notification row: type + status, its scope, and an unread dot for finished work. */
function JobRow({
  n,
  org,
  onRead,
}: {
  n: JobNotification;
  org: string;
  onRead: (jobId: string) => void;
}) {
  const t = useTranslations("shell.notifications");
  const formatLocale = useFormatLocale();
  const label = JOB_TYPES[n.jobType]?.label ?? n.jobType;
  const status = isEnumMember(n.status, JOB_STATUS_WORDS) ? t(`jobStatus.${n.status}`) : n.status.toLowerCase();
  const scope = [n.projectName, n.environmentName].filter(Boolean).join(" · ");
  return (
    <Link href={globalHref(org, `jobs/${n.jobId}`)} onClick={() => onRead(n.jobId)}>
      <div
        className={cn(
          "flex items-center gap-3 border-b border-border/20 px-4 py-2.5 transition-colors hover:bg-muted/50",
          !n.read && "bg-muted/20",
        )}
      >
        <div
          className={cn(
            "shrink-0 rounded-md p-1",
            n.status === "FAILED" ? "bg-destructive/10" : "bg-muted",
          )}
        >
          <ClipboardList
            className={cn(
              "h-3.5 w-3.5",
              n.status === "FAILED"
                ? "text-destructive"
                : n.status === "SUCCESS"
                  ? "text-foreground"
                  : "text-muted-foreground",
            )}
          />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-foreground">
            {label} — {status}
          </p>
          <p className="mt-0.5 truncate text-ui-xs text-muted-foreground">
            {scope ? `${scope} · ` : ""}
            {formatRelative(n.createdAt, undefined, formatLocale)}
          </p>
        </div>
        {!n.read && TERMINAL_BADGE.has(n.status) && (
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              n.status === "FAILED" ? "bg-destructive" : "bg-foreground",
            )}
          />
        )}
      </div>
    </Link>
  );
}

/**
 * One open alert: its title, where it is and when it last fired, a count when it fired more than
 * once, and a severity mark. It links to the alert on the Alerts page, where it is acknowledged,
 * snoozed or resolved.
 */
function AlertRow({ n, org }: { n: AlertFeedItem; org: string }) {
  const t = useTranslations("shell.notifications");
  const formatLocale = useFormatLocale();
  const scope = [n.projectName, n.environmentName].filter(Boolean).join(" · ");
  const critical = n.severity === "critical";
  return (
    <Link href={globalHref(org, `alerts?alert=${n.id}`)}>
      <div className="flex items-center gap-3 border-b border-border/20 bg-muted/20 px-4 py-2.5 transition-colors hover:bg-muted/50">
        <div className={cn("shrink-0 rounded-md p-1", critical ? "bg-destructive/10" : "bg-muted")}>
          <Siren className={cn("h-3.5 w-3.5", critical ? "text-destructive" : "text-foreground")} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-foreground">{n.title}</p>
          <p className="mt-0.5 truncate text-ui-xs text-muted-foreground">
            {scope ? `${scope} · ` : ""}
            {n.events > 1 ? `${t("alertEvents", { count: n.events })} · ` : ""}
            {formatRelative(n.lastAt, undefined, formatLocale)}
          </p>
        </div>
        <span className="sr-only">{critical ? t("alertCritical") : t("alertWarning")}</span>
        <span
          aria-hidden
          className={cn("h-2 w-2 shrink-0 rounded-full", critical ? "bg-destructive" : "bg-foreground")}
        />
      </div>
    </Link>
  );
}

/** One support-case row: the case reference + subject + status, with an unread dot. */
function SupportRow({
  n,
  org,
  onRead,
}: {
  n: SupportNotification;
  org: string;
  onRead: (caseId: string) => void;
}) {
  const formatLocale = useFormatLocale();
  return (
    <Link
      href={globalHref(org, `support/cases/${n.caseId}`)}
      onClick={() => onRead(n.caseId)}
    >
      <div
        className={cn(
          "flex items-center gap-3 border-b border-border/20 px-4 py-2.5 transition-colors hover:bg-muted/50",
          !n.read && "bg-muted/20",
        )}
      >
        <div className="shrink-0 rounded-md bg-muted p-1">
          <LifeBuoy className="h-3.5 w-3.5 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-foreground">
          <span className="font-mono text-ui-xs text-muted-foreground">
              {formatCaseNumber(n.caseNumber)}
            </span>{" "}
            {n.subject}
          </p>
          <p className="mt-0.5 truncate text-ui-xs text-muted-foreground">
            {SUPPORT_STATUS_LABELS[n.status]} ·{" "}
            {formatRelative(n.lastMessageAt, undefined, formatLocale)}
          </p>
        </div>
        {!n.read && (
          <span className="h-2 w-2 shrink-0 rounded-full bg-foreground" />
        )}
      </div>
    </Link>
  );
}

/** The job statuses the bell has a word for; any other is shown lower-cased, as it comes. */
const JOB_STATUS_WORDS = ["PENDING", "QUEUED", "RUNNING", "SUCCESS", "FAILED", "CANCELLED"] as const;

/** Statuses that earn an unread dot in the list (finished, unacknowledged work). */
const TERMINAL_BADGE = new Set(["SUCCESS", "FAILED", "CANCELLED"]);
