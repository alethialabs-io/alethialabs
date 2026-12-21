"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import {
  Brain,
  Check,
  ChevronsRight,
  type LucideIcon,
  Pencil,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@repo/ui/tooltip";
import { AI_MODELS } from "@/lib/config/ai-models";
import { useElenchStore } from "@/lib/stores/use-elench-store";
import { cn } from "@repo/ui/utils";
import { useAiTier } from "./use-ai-tier";

/**
 * The composer Ask-mode pill + popover. "Ask before editing" → `mode: "ask"`
 * (review & approve each change); "Automatically edit" → `mode: "act"` (allow edits
 * for this conversation). Drives the shared store's mode (the org agent route reads
 * it to gate the mutation tools).
 *
 * The two segments are a `role="group"` of `aria-pressed` toggle buttons — the house pattern,
 * stated in `packages/ui/src/segmented-control.tsx`: "`aria-pressed` rather than a radiogroup:
 * these are toggle buttons that act immediately, not a form input that gets submitted." The
 * closest precedent is `components/overview/overview-toolbar.tsx`'s `SortRow`, which is the same
 * shape — a right-checked `aria-pressed` button inside a `@repo/ui/popover` — and calls itself
 * "the console picker convention". `SegmentedControl` itself cannot serve: its `label` is a short
 * string ("Kept short"), and each of these segments is an icon, a title, a description and a
 * check. So the pattern is applied, not the component. #4618.
 *
 * NOT `role="menuitemradio"` + `aria-checked`, which #4618 prescribes. That role's required
 * context is a `menu` (or a `group` owned by one), and this popover cannot provide it: it is
 * base-ui's, whose popup is a `dialog`: on `@base-ui-components/react@1.0.0-rc.0` through
 * `PopoverRoot` calling floating-ui's `useRole(floatingRootContext)` with no options (that hook
 * defaults to `role = 'dialog'`, `@floating-ui/react@0.27.20`), and on `@base-ui/react@1.9.0`
 * because `PopoverPopup` sets `role: 'dialog'` itself (`popover/popup/PopoverPopup.js`). A `menuitemradio`
 * inside a dialog is in an invalid context, where assistive tech forms no radio set and the
 * `aria-checked` the issue asks for may not be exposed at all — a fix that tests green and
 * announces nothing. Overriding the popup to `role="menu"` instead would trade this defect for
 * the loss of the dialog semantics base-ui's own focus management assumes. `aria-pressed` needs
 * neither, and the console already speaks it in 15 files against 1 radiogroup and 0 menuitemradio.
 */
export function ElenchAskMode() {
  const t = useTranslations("agent.controls");
  const mode = useElenchStore((s) => s.mode);
  const setMode = useElenchStore((s) => s.setMode);
  const isAsk = mode === "ask";

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1 text-xs text-foreground transition-colors hover:bg-muted"
          >
            {isAsk ? (
              <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
            ) : (
              <ChevronsRight className="h-3.5 w-3.5 text-muted-foreground" />
            )}
            {isAsk ? t("ask") : t("auto")}
          </button>
        }
      />
      <PopoverContent
        align="start"
        side="top"
        className="w-[270px] rounded-none p-1.5"
      >
        <div role="group" aria-label={t("editingMode")}>
          <button
            type="button"
            aria-pressed={isAsk}
            onClick={() => setMode("ask")}
            className={cn(
              "flex w-full items-start gap-2.5 rounded-none px-2.5 py-2 text-left transition-colors hover:bg-muted",
              isAsk && "bg-muted",
            )}
          >
            <Pencil className="mt-0.5 h-4 w-4 flex-none text-muted-foreground" />
            <span className="flex-1">
              <span className="block text-ui-md font-medium text-foreground">
                {t("askTitle")}
              </span>
              <span className="block text-xs text-muted-foreground">
                {t("askBody")}
              </span>
            </span>
            {isAsk && (
              <Check className="mt-0.5 h-3.5 w-3.5 flex-none text-foreground" />
            )}
          </button>
          <button
            type="button"
            aria-pressed={!isAsk}
            onClick={() => setMode("act")}
            className={cn(
              "flex w-full items-start gap-2.5 rounded-none px-2.5 py-2 text-left transition-colors hover:bg-muted",
              !isAsk && "bg-muted",
            )}
          >
            <ChevronsRight className="mt-0.5 h-4 w-4 flex-none text-muted-foreground" />
            <span className="flex-1">
              <span className="block text-ui-md font-medium text-foreground">
                {t("autoTitle")}
              </span>
              <span className="block text-xs text-muted-foreground">
                {t("autoBody")}
              </span>
            </span>
            {!isAsk && (
              <Check className="mt-0.5 h-3.5 w-3.5 flex-none text-foreground" />
            )}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The per-message "Deep reasoning" toggle. Renders ONLY on the `ai_max` tier, whose state
 * rides the request as `deepReasoning` (the route swaps in a deeper planning model for that
 * turn). Hidden on every other tier (and while the tier is still resolving), so it's a
 * Max-only affordance. Deliberately names no model — only the intent.
 */
export function ElenchDeepReasoning() {
  const t = useTranslations("agent.controls");
  const tier = useAiTier();
  const deepReasoning = useElenchStore((s) => s.deepReasoning);
  const setDeepReasoning = useElenchStore((s) => s.setDeepReasoning);

  if (tier !== "ai_max") return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-pressed={deepReasoning}
            onClick={() => setDeepReasoning(!deepReasoning)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors",
              deepReasoning
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background text-foreground hover:bg-muted",
            )}
          >
            <Sparkles
              className={cn(
                "h-3.5 w-3.5",
                deepReasoning
                  ? "text-primary-foreground"
                  : "text-muted-foreground",
              )}
            />
            {t("deepReasoning")}
          </button>
        }
      />
      <TooltipContent side="top" className="max-w-[240px] text-xs">
        {t("deepReasoningTip")}
      </TooltipContent>
    </Tooltip>
  );
}

/** The picker entries whose `label` has a translation in `agent.controls.model`. */
const MODEL_LABELS = ["Fast", "Thinking"] as const;

/** Intent icon for a picker entry — keyed off its `label` (never the model name). */
const MODEL_ICON: Record<string, LucideIcon> = {
  Fast: Zap,
  Thinking: Brain,
};

/**
 * The composer model picker — the sliders button that opens a two-choice intent popover
 * ("Fast" / "Thinking"). It deliberately shows only the INTENT, never the underlying model
 * name/provider; the store still holds (and the request still sends) the real
 * `provider/native-id` key. Org context only (the project route has no user-selectable model).
 *
 * Its entries carry the SAME defect #4618 reports against the Ask-mode segments, and the issue
 * does not mention them: exactly one is current, and the only marks of which were an
 * `active && "bg-muted"` background and an unnamed `<Check>`, neither of which reaches the
 * accessibility tree. It is the same control shape in the same file behind the same primitive,
 * so it takes the same `role="group"` + `aria-pressed` treatment rather than being left as a
 * second instance of a defect this PR is closing.
 */
export function ElenchModelButton() {
  const t = useTranslations("agent.controls");
  const model = useElenchStore((s) => s.model);
  const setModel = useElenchStore((s) => s.setModel);

  return (
    <Popover>
      <PopoverTrigger
        aria-label={t("responseStyle")}
        className="inline-flex size-7 items-center justify-center rounded-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <SlidersHorizontal className="h-4 w-4" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        className="w-[270px] rounded-none p-1.5"
      >
        <div role="group" aria-label={t("responseStyle")}>
          {AI_MODELS.map((m) => {
            const Icon = MODEL_ICON[m.label] ?? Zap;
            const active = m.id === model;
            const known = MODEL_LABELS.find((l) => l === m.label);
            return (
              <button
                key={m.id}
                type="button"
                aria-pressed={active}
                onClick={() => setModel(m.id)}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-none px-2.5 py-2 text-left transition-colors hover:bg-muted",
                  active && "bg-muted",
                )}
              >
                <Icon className="mt-0.5 h-4 w-4 flex-none text-muted-foreground" />
                <span className="flex-1">
                  <span className="block text-ui-md font-medium text-foreground">
                    {known ? t(`model.${known}.label`) : m.label}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {known ? t(`model.${known}.blurb`) : m.blurb}
                  </span>
                </span>
                {active && (
                  <Check className="mt-0.5 h-3.5 w-3.5 flex-none text-foreground" />
                )}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
