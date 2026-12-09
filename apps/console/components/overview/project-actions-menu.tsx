"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared ⋮ actions menu for a project, used by both the overview card and the table row so the
// two surfaces never drift. Its entries are the project's own pages under the names the sidebar
// gives them (Architecture, Jobs, Settings), the duplicate-to-another-cloud dialog, and the star.

import {
  ClipboardList,
  Copy,
  MoreVertical,
  Settings,
  Star,
  Waypoints,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { cn } from "@repo/ui/utils";
import type { ProjectListItem } from "@/app/server/actions/projects";
import { DuplicateProjectDialog } from "@/components/projects/duplicate-project-dialog";
import { projectGlobalHref, projectHref } from "@/lib/routing";

/** The project actions dropdown. `triggerClassName` positions/reveals the trigger per surface. */
export function ProjectActionsMenu({
  project,
  orgSlug,
  isFavorite,
  onToggleFavorite,
  triggerClassName,
}: {
  project: ProjectListItem;
  orgSlug: string;
  isFavorite: boolean;
  /** Stars or unstars the project. Absent while nobody is signed in to star it for. */
  onToggleFavorite?: () => void;
  triggerClassName?: string;
}) {
  const t = useTranslations("overview.menu");
  const router = useRouter();
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const slug = project.slug;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("trigger", { name: project.project_name })}
          className={cn(
            "grid size-6 place-items-center rounded-sm text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[popup-open]:bg-muted data-[popup-open]:text-foreground",
            triggerClassName,
          )}
        >
          <MoreVertical aria-hidden className="h-3.5 w-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem
            disabled={!slug}
            onSelect={() => slug && router.push(projectHref(orgSlug, slug))}
          >
            <Waypoints className="mr-2 h-3.5 w-3.5" />
            {t("architecture")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!slug}
            onSelect={() =>
              slug && router.push(projectGlobalHref(orgSlug, slug, "jobs"))
            }
          >
            <ClipboardList className="mr-2 h-3.5 w-3.5" />
            {t("jobs")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!slug}
            onSelect={() =>
              slug && router.push(projectGlobalHref(orgSlug, slug, "settings"))
            }
          >
            <Settings className="mr-2 h-3.5 w-3.5" />
            {t("settings")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!slug}
            onSelect={() => setDuplicateOpen(true)}
          >
            <Copy className="mr-2 h-3.5 w-3.5" />
            {t("duplicate")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!onToggleFavorite}
            onSelect={() => onToggleFavorite?.()}
          >
            <Star
              className={cn("mr-2 h-3.5 w-3.5", isFavorite && "fill-current")}
            />
            {isFavorite ? t("unfavourite") : t("favourite")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DuplicateProjectDialog
        open={duplicateOpen}
        onOpenChange={setDuplicateOpen}
        sourceProjectId={project.id}
        sourceProjectName={project.project_name}
        orgSlug={orgSlug}
      />
    </>
  );
}
