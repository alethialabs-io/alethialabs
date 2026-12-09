"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { BookmarkPlus, FolderOpen } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import {
  listArtifacts,
  openArtifactOnGrid,
  saveArtifact,
} from "@/app/server/actions/artifacts";
import type { AgentArtifact, ThreadWidget } from "@/lib/db/schema";
import { useWidgetGridStore } from "@/lib/stores/use-widget-grid-store";
import type { ArtifactSpec } from "@/types/jsonb.types";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";

/**
 * Portal these grid-header popovers to `<body>` instead of base-ui's default (which nests the popup
 * into the enclosing Elench `Dialog`'s floating-tree portal). Nested there, the popup lands DOM-before
 * the `position: relative` widget-grid, which then paints over it and swallows the click on "Save" /
 * an artifact row. Portaling to `<body>` makes the popup a later body child that paints above the
 * dialog content, while base-ui keeps it in the dialog's React floating tree (so dismiss + inert
 * exemption still work). Guarded for SSR — the portal only renders once the popover is open (client).
 */
function bodyContainer() {
  return typeof document !== "undefined" ? document.body : undefined;
}

/** Portable spec from live rows: positions normalized to the selection's top row. */
export function specFromWidgets(widgets: ThreadWidget[]): ArtifactSpec {
  const minY = widgets.reduce(
    (m, w) => Math.min(m, w.pos_y),
    Number.POSITIVE_INFINITY,
  );
  return {
    widgets: widgets.map((w) => ({
      kind: w.kind,
      title: w.title,
      source: w.source,
      data: w.data,
      mode: w.mode,
      position: { x: w.pos_x, y: w.pos_y - (Number.isFinite(minY) ? minY : 0) },
      size: { colspan: w.colspan, rowspan: w.rowspan },
    })),
  };
}

/**
 * Name-and-save popover: promotes the given widgets (one, or the whole grid) into a
 * named org-scoped artifact other chats can @-reference and edit.
 */
export function SaveArtifactButton({
  widgets,
  kind,
  iconOnly = false,
  defaultName = "",
}: {
  widgets: ThreadWidget[];
  kind: "widget" | "dashboard";
  iconOnly?: boolean;
  defaultName?: string;
}) {
  const t = useTranslations("agent.artifacts");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(defaultName);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">(
    "idle",
  );

  const save = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed || widgets.length === 0) return;
    setState("saving");
    try {
      await saveArtifact(trimmed, kind, specFromWidgets(widgets));
      setState("saved");
      setTimeout(() => {
        setOpen(false);
        setState("idle");
      }, 900);
    } catch {
      setState("error");
    }
  }, [name, widgets, kind]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size={iconOnly ? "icon-sm" : "sm"}
            aria-label={
              kind === "widget"
                ? t("saveWidget")
                : t("saveDashboard")
            }
            className="h-5 gap-1 rounded-none px-1 text-ui-2xs text-muted-foreground hover:text-foreground"
            disabled={widgets.length === 0}
          >
            <BookmarkPlus className="h-3 w-3" />
            {!iconOnly && t("saveAs")}
          </Button>
        }
      />
      <PopoverContent
        align="end"
        container={bodyContainer()}
        // An overlay opened from INSIDE another overlay: portaled to <body> it is a sibling of the
        // enclosing fullscreen Elench Dialog, so it has to out-rank that dialog's --z-overlay to
        // paint above the grid — at an equal z the later-painted grid swallows the Save click.
        // That is exactly what --z-overlay-nested names (packages/brand/src/tokens.css), which
        // `nested` puts on the popover's Positioner.
        nested
        className="w-[240px] rounded-none p-2"
      >
        <div className="vx-eyebrow pb-1.5 text-ui-3xs">
          {kind === "widget" ? t("saveWidget") : t("saveDashboard")}
        </div>
        <Input
          aria-label={t("name")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("name")}
          className="h-7 rounded-none text-xs"
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
          }}
        />
        <div className="mt-2 flex items-center justify-between">
          <span className="text-ui-2xs text-muted-foreground">
            {state === "error"
              ? t("saveFailed")
              : state === "saved"
                ? t("saved")
                : t("widgetCount", { count: widgets.length })}
          </span>
          <Button
            size="sm"
            className="h-6 rounded-none px-2 text-ui-xs"
            onClick={() => void save()}
            disabled={!name.trim() || state === "saving"}
          >
            {t("save")}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Artifact browser: lists the user's own saved artifacts; "Open on grid" materializes one
 * onto the active thread's grid (fresh linked rows, shifted below existing widgets).
 */
export function ArtifactBrowser({ threadId }: { threadId: string | null }) {
  const t = useTranslations("agent.artifacts");
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AgentArtifact[] | null>(null);
  const hydrate = useWidgetGridStore((s) => s.hydrate);

  // The list is cleared where the popover OPENS (`onOpenChange` below), so each open shows the
  // loading state instead of the previous open's list; this effect only fetches.
  useEffect(() => {
    if (!open) return;
    void listArtifacts()
      .then(setItems)
      .catch(() => setItems([]));
  }, [open]);

  const openOnGrid = useCallback(
    async (id: string) => {
      if (!threadId) return;
      await openArtifactOnGrid(id, threadId);
      // Re-pull the grid so the materialized rows appear.
      useWidgetGridStore.setState({ threadId: null });
      await hydrate(threadId);
      setOpen(false);
    },
    [threadId, hydrate],
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setItems(null);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("browse")}
            className="h-5 gap-1 rounded-none px-1 text-ui-2xs text-muted-foreground hover:text-foreground"
          >
            <FolderOpen className="h-3 w-3" />
            {t("artifacts")}
          </Button>
        }
      />
      <PopoverContent
        align="end"
        container={bodyContainer()}
        // Same reason as SaveArtifactButton: a nested overlay that must sit above the enclosing
        // fullscreen dialog so the grid can't intercept clicks on artifact rows.
        nested
        className="w-[260px] rounded-none p-2"
      >
        <div className="vx-eyebrow pb-1.5 text-ui-3xs">{t("savedHeading")}</div>
        {items === null ? (
          <div className="py-3 text-center text-ui-xs text-muted-foreground">
            {t("loading")}
          </div>
        ) : items.length === 0 ? (
          <div className="py-3 text-center text-ui-xs text-muted-foreground">
            {t("nothingSaved")}
          </div>
        ) : (
          <div className="max-h-[240px] overflow-y-auto">
            {items.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => void openOnGrid(a.id)}
                disabled={!threadId}
                className="flex w-full items-center justify-between gap-2 px-2 py-1.5 text-left transition-colors hover:bg-muted disabled:opacity-50"
              >
                <span
                  title={a.name}
                  className="min-w-0 flex-1 truncate text-ui-sm text-foreground"
                >
                  {a.name}
                </span>
                <span className="flex-none font-mono text-ui-3xs uppercase text-muted-foreground">
                  {t(`kind.${a.kind}`)} · {a.spec.widgets.length}
                </span>
              </button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
