"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Filter 1 — the quick-range dropdown. A Popover whose trigger shows the current
// selection label (clock icon + label + chevron). The panel is two columns: a preset list
// on the left, and on the right two typed-entry groups (relative + fixed) backed by chips
// and a free-text Input. All resolution goes through lib/filters/range (pure + tested). With
// `custom`, the preset list ends in "Custom range…", which turns the same popover into the precise
// picker the caller passes (`DateRangePanel`), so the page needs no second range control beside it.
// Generic and reusable — it takes a `value`/`label`/`onChange`, nothing usage-specific.

import { Check, ChevronDown, ChevronLeft } from "lucide-react";
import { type ComponentType, useState } from "react";
import {
  type DateRange,
  parseRangeInput,
  presetRange,
  RANGE_PRESETS,
  type RangePreset,
} from "./range";
import { Badge } from "./badge";
import type { DateRangeLabels, DateRangePanelProps } from "./date-range-filter";
import { Button } from "./button";
import { Input } from "./input";
import { Label } from "./label";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { cn } from "./utils";

const RELATIVE_CHIPS = [
  "45m",
  "12 hours",
  "10d",
  "2 weeks",
  "last month",
  "yesterday",
  "today",
];
const FIXED_CHIPS = ["Jan 1", "Jan 1 - Jan 2", "1/1", "1/1 - 1/2"];

interface QuickRangeFilterProps {
  /** The label shown on the trigger (and used to mark the active preset). */
  label: string;
  value: DateRange;
  onChange: (range: DateRange, label: string) => void;
  /** Override the preset list (defaults to the shared RANGE_PRESETS). */
  presets?: RangePreset[];
  /**
   * An unbounded first entry ("All time"), for a list whose default is no window at all. The
   * presets all resolve to a window, so without it such a list's default label named an option
   * the menu could not select (#6731).
   */
  unbounded?: { label: string; onSelect: () => void };
  align?: "start" | "center" | "end";
  /**
   * A last entry, "Custom range…", that swaps the preset panel for the precise picker
   * (`DateRangePanel`) inside the same popover — so a page needs ONE range control, not a quick
   * range beside a calendar button that set the same thing (2026-12-31 Activity design, Δ1).
   * `active` marks it as the current choice (an explicit window); `onApply` receives the window.
   *
   * `panel` is the picker to open — pass `DateRangePanel` from `@repo/ui/date-range-filter`. It is
   * the caller's import, not this module's, so a page whose quick range has no custom entry does not
   * carry the calendar, the time-zone list and date-fns-tz in its first load (the job detail page
   * went over its R10 bundle ceiling when this module imported it).
   */
  custom?: {
    label: string;
    active: boolean;
    onApply: (range: DateRange) => void;
    panel: ComponentType<DateRangePanelProps>;
    /** The precise picker's words and the "back to the presets" button's name. */
    labels?: Partial<DateRangeLabels> & { back?: string };
  };
  /**
   * The panel's own words, for a screen in another language; each defaults to its English. The
   * chips and the typed grammar ("10d", "yesterday") stay as they are: they are what the parser
   * reads, not prose.
   */
  labels?: Partial<QuickRangeLabels>;
}

/** The words of the quick-range panel that are prose, not input grammar. */
export interface QuickRangeLabels {
  /** The heading over the relative entry. */
  relative: string;
  /** The relative entry's placeholder. */
  relativePlaceholder: string;
  /** Shown when a typed range is not understood. */
  relativeError: string;
  /** The heading over the fixed-date chips. */
  fixed: string;
}

const DEFAULT_LABELS: QuickRangeLabels = {
  relative: "Type relative times",
  relativePlaceholder: "e.g. 10d, 2 weeks",
  relativeError: `Try "10d", "2 weeks", "yesterday", or "Jan 1 - Jan 2".`,
  fixed: "Type fixed times",
};

/** A clickable chip that resolves a relative/fixed range string on click. */
function Chip({
  text,
  onPick,
}: {
  text: string;
  onPick: (text: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onPick(text)}
      className="appearance-none"
    >
      <Badge
        variant="outline"
        className="cursor-pointer font-mono text-[11px] font-normal transition-colors hover:bg-surface-muted hover:text-text-primary"
      >
        {text}
      </Badge>
    </button>
  );
}

/** One entry of the preset list, checked when it is the current selection. */
function PresetButton({
  label,
  active,
  onPick,
}: {
  label: string;
  active: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      // The applied preset's state is `aria-pressed` (#6734); the check is drawing.
      aria-pressed={active}
      onClick={onPick}
      className={cn(
        "flex items-center justify-between rounded-sm px-2.5 py-1.5 text-left text-[13px] transition-colors",
        active
          ? "bg-surface-muted text-text-primary"
          : "text-text-secondary hover:bg-surface-muted hover:text-text-primary",
      )}
    >
      {label}
      {active && <Check size={13} />}
    </button>
  );
}

/** The quick-range dropdown: presets on the left, typed relative/fixed entry on the right. */
export function QuickRangeFilter({
  label,
  value,
  onChange,
  presets = RANGE_PRESETS,
  unbounded,
  align = "end",
  custom,
  labels,
}: QuickRangeFilterProps) {
  const words: QuickRangeLabels = { ...DEFAULT_LABELS, ...labels };
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [typedError, setTypedError] = useState(false);
  // Which face the popover shows: the presets and typed entry, or the precise picker.
  const [view, setView] = useState<"presets" | "custom">("presets");

  /** Open or close; every opening starts on the presets. */
  function onOpenChange(next: boolean) {
    if (next) setView("presets");
    setOpen(next);
  }

  /** Commit a resolved range + label and close. */
  function apply(range: DateRange, nextLabel: string) {
    onChange(range, nextLabel);
    setTyped("");
    setTypedError(false);
    setOpen(false);
  }

  /** Resolve a typed/chip string; flag an error if it isn't understood. */
  function applyText(text: string) {
    const parsed = parseRangeInput(text);
    if (!parsed) {
      setTypedError(true);
      return;
    }
    apply(parsed, text.trim());
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          // The facet trigger's own type (facet-filter.tsx): 13px, secondary ink, no leading icon. The
          // clock made it ~20px wider and darker than the facets beside it, and at 1280 that pushed the
          // toolbar's last action onto a second row (2026-12-29 fidelity re-audit 2).
          <Button
            variant="outline"
            size="sm"
            data-range-trigger=""
            className="gap-1.5 text-ui-md text-text-secondary"
          >
            {label}
            <ChevronDown size={13} className="text-text-tertiary" />
          </Button>
        }
      />
      <PopoverContent align={align} className={cn("p-0", view === "custom" ? "w-auto" : "w-[460px]")}>
        {view === "custom" && custom ? (
          <div>
            <div className="border-b border-border p-1.5">
              <button
                type="button"
                onClick={() => setView("presets")}
                className="flex items-center gap-1 rounded-sm px-1.5 py-1 text-ui-md text-text-secondary transition-colors hover:bg-surface-muted hover:text-text-primary"
              >
                <ChevronLeft size={13} />
                {custom.labels?.back ?? custom.label}
              </button>
            </div>
            <custom.panel
              value={value}
              labels={custom.labels}
              onApply={(range) => {
                custom.onApply(range);
                setOpen(false);
              }}
            />
          </div>
        ) : (
        <div className="grid grid-cols-[170px_1fr]">
          {/* Left — preset list. */}
          <div className="flex flex-col gap-0.5 border-r border-border p-1.5">
            {unbounded && (
              <PresetButton
                label={unbounded.label}
                active={unbounded.label === label}
                onPick={() => {
                  unbounded.onSelect();
                  setTyped("");
                  setTypedError(false);
                  setOpen(false);
                }}
              />
            )}
            {presets.map((p) => {
              return (
                <PresetButton
                  key={p.id}
                  label={p.label}
                  active={p.label === label}
                  onPick={() => apply(presetRange(p.id), p.label)}
                />
              );
            })}
            {custom && (
              <>
                <div aria-hidden className="my-1 border-t border-border" />
                <PresetButton
                  label={custom.label}
                  active={custom.active}
                  onPick={() => setView("custom")}
                />
              </>
            )}
          </div>

          {/* Right — typed relative + fixed entry. */}
          <div className="flex flex-col gap-4 p-3">
            <div className="flex flex-col gap-2">
              <Label className="vx-label text-text-tertiary">
                {words.relative}
              </Label>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  applyText(typed);
                }}
              >
                <Input
                  value={typed}
                  onChange={(e) => {
                    setTyped(e.target.value);
                    setTypedError(false);
                  }}
                  placeholder={words.relativePlaceholder}
                  aria-invalid={typedError}
                  className="h-8 text-[12.5px]"
                />
              </form>
              <div className="flex flex-wrap gap-1.5">
                {RELATIVE_CHIPS.map((c) => (
                  <Chip key={c} text={c} onPick={applyText} />
                ))}
              </div>
              {typedError && (
                <p className="text-[11px] text-destructive">
                  {words.relativeError}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <Label className="vx-label text-text-tertiary">
                {words.fixed}
              </Label>
              <div className="flex flex-wrap gap-1.5">
                {FIXED_CHIPS.map((c) => (
                  <Chip key={c} text={c} onPick={applyText} />
                ))}
              </div>
            </div>
          </div>
        </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
