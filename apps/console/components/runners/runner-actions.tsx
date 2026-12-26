"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Runner action + version controls, shared by the runner card. Extracted from the
// former table columns when the runners list moved to cards.

import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { INLINE_STROKE, MarkGlyph } from "@repo/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@repo/ui/tooltip";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { ReleaseNotesPopover } from "@/components/runners/release-notes-popover";
import { RunnerSelectPopover } from "@/components/runners/runner-select-popover";
import {
  useRunnersQuery,
  useSetDefaultRunner,
  useDestroyRunner,
  useDeleteRunner,
  type RunnerView,
} from "@/lib/query/use-runners-query";
import { globalHref } from "@/lib/routing";
import { useActiveOrgSlug } from "@/lib/stores/use-workspace-store";
import { ArrowUpCircle, Star } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";


/** A runner with its in-flight job (if any), joined on the server — the unit the card renders. */
export type RunnerRow = RunnerView;

/** The lifecycle job currently acting on a runner, or null when idle. */
export function runnerBusyKind(
  runner: RunnerRow,
): "DEPLOY_RUNNER" | "UPDATE_RUNNER" | "DESTROY_RUNNER" | null {
  const t = runner.active_job?.job_type;
  if (
    t === "DEPLOY_RUNNER" ||
    t === "UPDATE_RUNNER" ||
    t === "DESTROY_RUNNER"
  ) {
    return t;
  }
  return null;
}

/** Version label for a runner with an inline popover of its release notes, plus an
 *  "update available" badge (also a popover, with the Update action) when outdated. */
export function RunnerVersion({ runner }: { runner: RunnerRow }) {
  const { data: runnersData } = useRunnersQuery();
  const t = useTranslations("runners.actions");
  const latestRelease = runnersData?.latestRelease ?? null;

  const release = runner.runner_releases;
  const displayVersion = release?.version ?? runner.version;
  const isRelease = displayVersion && displayVersion !== "dev";
  const isOutdated =
    latestRelease && isRelease && displayVersion !== latestRelease.version;

  return (
    <span
      className="flex items-center gap-1.5"
      onClick={(e) => e.stopPropagation()}
    >
      {displayVersion ? (
        isRelease ? (
          <ReleaseNotesPopover version={displayVersion}>
            <button
              type="button"
              className="cursor-pointer font-mono text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline"
            >
              v{displayVersion}
            </button>
          </ReleaseNotesPopover>
        ) : (
          <span className="font-mono text-xs text-muted-foreground">
            {displayVersion}
          </span>
        )
      ) : (
        <span className="font-mono text-xs text-muted-foreground">{t("unknownVersion")}</span>
      )}
      {isOutdated && (
        <ReleaseNotesPopover
          version={latestRelease.version}
          runnerId={runner.id}
          isOutdated
        >
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button type="button">
                    <Badge
                      variant="outline"
                      className="gap-1 cursor-pointer border-border bg-muted py-0 text-ui-2xs text-muted-foreground hover:bg-muted/80"
                    >
                      <ArrowUpCircle className="h-3 w-3" />v
                      {latestRelease.version}
                    </Badge>
                  </button>
                }
              />
              <TooltipContent side="top" className="text-xs">
                {t("viewNotes")}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </ReleaseNotesPopover>
      )}
    </span>
  );
}

/** The default-star toggle + destroy/remove controls for a runner. While a lifecycle job
 *  is in flight it renders a link to that job instead. */
export function RunnerActions({ runner }: { runner: RunnerRow }) {
  const router = useRouter();
  const orgSlug = useActiveOrgSlug();
  const setDefault = useSetDefaultRunner();
  const destroy = useDestroyRunner();
  const remove = useDeleteRunner();
  const t = useTranslations("runners.actions");
  const [showRemoveDialog, setShowRemoveDialog] = useState(false);
  // The destroy is two steps (R6 C-20): the popover picks which runner carries out the destroy job,
  // then the typed confirmation names what is torn down. `undefined` = no confirmation open.
  const [destroyWith, setDestroyWith] = useState<string | null | undefined>(undefined);

  const isManaged = runner.operator === "managed";
  const busy = runnerBusyKind(runner);
  const hasCloudResources = runner.in_place;
  // A destroy stays "Destroying…" from the click until the job it queued shows on the card.
  const destroying = destroy.isPending || destroy.isSuccess;

  /** Sets this runner as the org default, or clears the default when it already is. */
  const handleToggleDefault = () => {
    const newValue = !runner.is_default;
    setDefault.mutate(newValue ? runner.id : null, {
      onSuccess: () => {
        toast.success(newValue ? t("defaultSet", { name: runner.name }) : t("defaultCleared"));
      },
    });
  };

  /** Queues the destroy job on the picked runner (null = any available). */
  const handleDestroy = (assignedRunnerId: string | null) => {
    destroy.mutate(
      { runnerId: runner.id, assignedRunnerId },
      {
        onSuccess: ({ jobId }) => {
          toast.success(t("destroyQueued"), {
            action: {
              label: t("viewJob"),
              onClick: () => router.push(globalHref(orgSlug, `jobs/${jobId}`)),
            },
          });
        },
      },
    );
  };

  // The removal the confirmation runs: it closes on success (with one toast) and stays open on a
  // failure, which `useActionMutation` has already reported.
  const confirmableRemove = {
    isPending: remove.isPending,
    mutate: (runnerId: string, options?: { onSuccess?: () => void; onSettled?: () => void }) => {
      remove.mutate(runnerId, {
        onSuccess: () => {
          toast.success(t("removed", { name: runner.name }));
          options?.onSuccess?.();
        },
        onSettled: options?.onSettled,
      });
    },
  };

  if (busy && runner.active_job) {
    const label =
      busy === "DEPLOY_RUNNER"
        ? t("deploying")
        : busy === "UPDATE_RUNNER"
          ? t("updating")
          : t("destroying");
    return (
      <Link
        href={globalHref(orgSlug, `jobs/${runner.active_job.id}`)}
        onClick={(e) => e.stopPropagation()}
        className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground hover:underline"
      >
        {/* Decorative: the link's words name the job in flight, and a status region inside a link
            would be read as part of its name. */}
        <MarkGlyph width={12} height={12} bracketStroke={INLINE_STROKE} aria-hidden="true" />
        {label}
      </Link>
    );
  }

  return (
    <div
      className="flex items-center gap-1"
      onClick={(e) => e.stopPropagation()}
    >
      {runner.personal_elsewhere ? (
        // A default is chosen per org, and this runner's org is the personal workspace: the star is
        // gated here, with the reason, rather than offered and then refused.
        <DisabledReason reason={t("personalDefaultReason")}>
          <button
            type="button"
            aria-label={t("setDefaultRunner")}
            className="rounded p-1"
          >
            <Star className="h-3.5 w-3.5 text-muted-foreground" />
          </button>
        </DisabledReason>
      ) : (
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger
              render={
                // The tooltip is the only thing that named this control, and a tooltip
                // is not an accessible name — the star was an unlabelled icon button
                // that a spec could only reach positionally (`getByRole("button").first()`).
                // The label states the ACTION the click performs, so it flips with the
                // state the same way the tooltip does.
                <button
                  type="button"
                  aria-label={
                    runner.is_default ? t("clearDefaultRunner") : t("setDefaultRunner")
                  }
                  onClick={handleToggleDefault}
                  disabled={setDefault.isPending}
                  className="rounded p-1 transition-colors hover:bg-muted"
                >
                  <Star
                    className={`h-3.5 w-3.5 ${runner.is_default ? "fill-foreground text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                  />
                </button>
              }
            />
            <TooltipContent side="top" className="text-xs">
              {runner.is_default ? t("clearDefault") : t("setDefault")}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}

      {!isManaged &&
        runner.provisioning === "deployed" &&
        hasCloudResources && (
          <>
            <RunnerSelectPopover
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                  disabled={destroying}
                >
                  {destroying ? t("destroying") : t("destroy")}
                </Button>
              }
              variant="destructive"
              title={t("destroyPickTitle", { name: runner.name })}
              subtitle={t("destroyPickSubtitle")}
              confirmLabel={t("continueDestroy")}
              excludeId={runner.id}
              onConfirm={(assignedRunnerId) => setDestroyWith(assignedRunnerId)}
              disabled={destroying}
            />
            <ConfirmAction
              open={destroyWith !== undefined}
              onOpenChange={(open) => {
                if (!open) setDestroyWith(undefined);
              }}
              title={t("destroyTitle", { name: runner.name })}
              description={t("destroyDescription")}
              confirmLabel={t("destroyConfirm")}
              pendingLabel={t("queuing")}
              severity={{
                level: "destroy",
                subject: runner.name,
                consequences: [t("destroyConsequenceCloud"), t("destroyConsequenceRunner")],
              }}
              run={() => {
                if (destroyWith === undefined) return false;
                handleDestroy(destroyWith);
                return true;
              }}
            />
          </>
        )}

      {!isManaged &&
        !(runner.provisioning === "deployed" && hasCloudResources) && (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
              onClick={() => setShowRemoveDialog(true)}
            >
              {t("remove")}
            </Button>

            <ConfirmAction
              open={showRemoveDialog}
              onOpenChange={setShowRemoveDialog}
              title={t("removeTitle", { name: runner.name })}
              description={t("removeDescription")}
              confirmLabel={t("removeConfirm")}
              pendingLabel={t("removing")}
              severity={{ level: "confirm" }}
              mutation={confirmableRemove}
              variables={showRemoveDialog ? runner.id : null}
            />
          </>
        )}
    </div>
  );
}
