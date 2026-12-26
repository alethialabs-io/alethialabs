"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { ScrollArea } from "@repo/ui/scroll-area";
import { Button } from "@repo/ui/button";
import { Badge } from "@repo/ui/badge";
import { StatusBadge } from "@repo/ui/status-badge";
import { Skeleton } from "@repo/ui/skeleton";
import { RegionError } from "@repo/ui/region-error";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useUpdateRunner } from "@/lib/query/use-runners-query";
import { globalHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { orpc } from "@/lib/rpc/client";
import { useQuery } from "@tanstack/react-query";
import { formatRelative } from "@repo/format";
import { ArrowUpCircle, ExternalLink } from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { notify } from "@repo/ui/notify";

/** Fetches the markdown renderer's chunk (streamdown and its unified pipeline). */
function loadReleaseNotesMarkdown() {
  return import("./release-notes-markdown").then((m) => m.ReleaseNotesMarkdown);
}

/** The notes skeleton: the popover's loading state for both the fetch and the renderer chunk. */
function ReleaseNotesSkeleton() {
  return (
    <div className="space-y-2">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-4 w-5/6" />
    </div>
  );
}

/**
 * Loaded on demand, never statically. This popover is imported by the jobs table's version
 * column, the runner card, runner actions and the versions panel, so a static import would put
 * streamdown in the first hydration of `/~/jobs`, `/~/jobs/[id]` and `/~/runners` — the cost
 * #5849 removed from the shell — while the notes render only once someone opens a popover.
 */
const ReleaseNotesMarkdown = dynamic(loadReleaseNotesMarkdown, {
  ssr: false,
  loading: ReleaseNotesSkeleton,
});

/**
 * Starts loading the renderer before the popover opens — on the trigger's hover and focus — so
 * the first open does not wait for the chunk. Safe to call repeatedly: the import is cached.
 */
function preloadReleaseNotesMarkdown(): void {
  void loadReleaseNotesMarkdown();
}

interface ReleaseNotesPopoverProps {
  /** The version whose notes to show; null disables the popover. */
  version: string | null;
  /** When set with `isOutdated`, shows an "Update Runner" action. */
  runnerId?: string;
  isOutdated?: boolean;
  /** The clickable trigger (e.g. the version cell button). */
  children: React.ReactElement<Record<string, unknown>>;
}

/** Popover showing release notes for a specific runner version. Replaces the former modal
 *  dialog — opens inline from the version cell, with long notes in a scroll area. */
export function ReleaseNotesPopover({
  version,
  runnerId,
  isOutdated,
  children,
}: ReleaseNotesPopoverProps) {
  const router = useRouter();
  const orgSlug = useActiveOrgSlug();
  const updateRunner = useUpdateRunner();
  const t = useTranslations("runners.releaseNotes");
  const formatLocale = useFormatLocale();
  const [open, setOpen] = useState(false);
  // Read when the popover opens (the reader's own action), through the read router; cached per
  // version, so reopening it is instant. Release notes never change after publication.
  const notes = useQuery(
    orpc.runners.releaseNotes.queryOptions({
      input: { version: version ?? "" },
      enabled: open && !!version,
      staleTime: Infinity,
    }),
  );
  const release = notes.data ?? null;

  const handleUpdate = () => {
    if (!runnerId) return;
    updateRunner.mutate(runnerId, {
      onSuccess: ({ jobId }) => {
        // The update runs as a job elsewhere (row 3), with a way to it.
        notify.done(t("queued"), {
          subject: `runner-update:${runnerId}`,
          view: { onSelect: () => router.push(globalHref(orgSlug, `jobs/${jobId}`)) },
        });
        setOpen(false);
      },
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={children}
        onPointerEnter={preloadReleaseNotesMarkdown}
        onFocus={preloadReleaseNotesMarkdown}
      />
      <PopoverContent align="start" className="w-96 p-0">
        <div className="flex flex-col gap-1 border-b border-border p-3">
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm font-medium">v{version}</span>
            {release?.is_breaking && (
              <Badge variant="destructive" className="py-0 text-ui-2xs">
                {t("breaking")}
              </Badge>
            )}
            {isOutdated && <StatusBadge status="pending" label={t("outdated")} />}
          </div>
          {release?.released_at && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{t("released", { when: formatRelative(release.released_at, undefined, formatLocale) })}</span>
              {release.commit_sha && (
                <span className="font-mono text-ui-2xs text-text-tertiary">
                  {release.commit_sha.slice(0, 7)}
                </span>
              )}
            </div>
          )}
        </div>

        <ScrollArea className="max-h-[50vh]">
          <div className="p-3">
            {notes.isError ? (
              <RegionError
                title={t("failedTitle")}
                description={t("failedDescription")}
                onRetry={() => void notes.refetch()}
              />
            ) : notes.isPending && version ? (
              <ReleaseNotesSkeleton />
            ) : release?.release_notes ? (
              <ReleaseNotesMarkdown markdown={release.release_notes} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("none")}
              </p>
            )}
          </div>
        </ScrollArea>

        {(release?.github_release_url || (isOutdated && runnerId)) && (
          <div className="flex items-center justify-end gap-2 border-t border-border p-3">
            {release?.github_release_url && (
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={
                  <a
                    href={release.github_release_url}
                    target="_blank"
                    rel="noopener noreferrer"
                  />
                }
              >
                <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                {t("github")}
              </Button>
            )}
            {isOutdated && runnerId && (
              <Button size="sm" pending={updateRunner.isPending} onClick={handleUpdate}>
                <ArrowUpCircle className="mr-1.5 h-3.5 w-3.5" />
                {updateRunner.isPending ? t("updating") : t("update")}
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
