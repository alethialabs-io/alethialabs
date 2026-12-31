"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Filter 2 — the precise range picker. A Popover whose trigger shows the resolved range
// ("May 27, 11pm – Jun 26"). The panel stacks a range-mode Calendar, Start/End date+time
// inputs, an Apply button, and a full IANA timezone Select.
//
// Model: the committed range is two UTC instants; the chosen timezone is purely the
// *display* basis. Every field (calendar day, date input, time input) is derived from the
// instants via `formatInZone`, and every edit recomposes the instant with
// `zonedWallClockToInstant(date, time, tz)` (both in ./range, over `@date-fns/tz`). So
// changing the timezone keeps the instants and just re-renders the wall-clock. Generic/reusable: `value` / `onChange` only.
//
// The panel is exported on its own as `DateRangePanel`, which `QuickRangeFilter` opens from its
// "Custom range…" entry, so one trigger can carry both the presets and the precise window.

import { format } from "date-fns";
import { CalendarDays } from "lucide-react";
import { useMemo, useState } from "react";
import {
  type DateRange,
  formatInZone,
  formatRangeLabel,
  localTimeZone,
  timeZoneOptions,
  zonedWallClockToInstant,
} from "./range";
import { Button } from "./button";
import { Calendar, type CalendarRange } from "./calendar";
import { useDateLocale } from "./date-locale";
import { Label } from "./label";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./select";
import { useHydrated } from "./use-hydrated";

interface DateRangeFilterProps {
  value: DateRange;
  onChange: (range: DateRange) => void;
  /** Initial display timezone (IANA); defaults to the browser's. */
  defaultTimeZone?: string;
  /**
   * When set, the filter has NO window and the trigger says this instead of a range; `value` is
   * then only where the popover opens. Without it an unbounded list's trigger showed the
   * fallback window as if it were the filter (#6731).
   */
  emptyLabel?: string;
  /**
   * The panel's words, for a screen in another language; each defaults to its English. The trigger's
   * range and the calendar follow the app's `DateLocaleProvider` (default English).
   */
  labels?: Partial<DateRangeLabels>;
}

/** The words of the precise range picker. */
export interface DateRangeLabels {
  /** What the trigger says for the one frame before mount (the control's own name). */
  placeholder: string;
  /** The start fields' label. */
  start: string;
  /** The end fields' label. */
  end: string;
  /** The commit button. */
  apply: string;
  /** The first time-zone option, the viewer's own zone, given its IANA name. */
  localZone: (zone: string) => string;
}

// What the trigger says for the one frame before mount. The control's own name rather than a
// blank, so the button keeps a sensible width and a reader is never shown a wall-clock computed
// in a zone that is not theirs.
const TRIGGER_PLACEHOLDER_EN = "Date range";

// The width the trigger holds before mount: the SHAPE of a default label ("Oct 2, 10:44am – Oct 9,
// 10:44am") in fixed characters, rendered invisibly under the placeholder (#5849). Without it the
// trigger grew by ~20 characters the moment it mounted, and a filter bar whose search box is
// `flex-1` gave that width back by sliding every control between the two LEFT — on Activity the
// "Last 7 days" trigger moved 136 px, its own width, so a click aimed at it in that window landed
// on the bar (release-gate run 37919762246, 4 of 4 cold loads). It is a fixed string, not a
// formatted one, so the server and the hydrating client still render the same text; the real
// label differs from it by a few characters, which moves its neighbours a few pixels, not a width.
const TRIGGER_SIZER = "Mmm 00, 00:00xx - Mmm 00, 00:00xx";

const DEFAULT_LABELS: DateRangeLabels = {
  placeholder: TRIGGER_PLACEHOLDER_EN,
  start: "Start",
  end: "End",
  apply: "Apply",
  localZone: (zone) => `Local (${zone})`,
};

/** A bare date/time input pair styled to match the design system. */
function inputCls() {
  return "h-8 min-w-0 flex-1 rounded-sm border border-input bg-transparent px-2 text-[12px] text-text-primary outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50";
}

/** Props for {@link DateRangePanel}. */
export interface DateRangePanelProps {
  /** The committed range the panel opens on. Mount the panel afresh for each opening. */
  value: DateRange;
  /** Called with the picked range (start and end swapped if picked backwards) on Apply. */
  onApply: (range: DateRange) => void;
  /** Initial display timezone (IANA); defaults to the browser's. Ignored when `timeZone` is given. */
  defaultTimeZone?: string;
  /** The display timezone, when the caller keeps it (so it outlives one opening of the panel). */
  timeZone?: string;
  /** Called when the person picks another display timezone. */
  onTimeZoneChange?: (zone: string) => void;
  labels?: Partial<DateRangeLabels>;
}

/**
 * The precise picker's panel on its own: the range calendar, Start/End date+time inputs, Apply and
 * the time-zone select. `DateRangeFilter` renders it in its popover, and `QuickRangeFilter` renders
 * it in place of its preset list when "Custom range…" is chosen, so a page needs only one range
 * control (2026-12-31 Activity design, Δ1). Its draft is its own state, seeded from `value` at
 * mount, so an edit abandoned by closing is gone the next time it opens.
 */
export function DateRangePanel({
  value,
  onApply,
  defaultTimeZone,
  timeZone,
  onTimeZoneChange,
  labels,
}: DateRangePanelProps) {
  const words: DateRangeLabels = { ...DEFAULT_LABELS, ...labels };
  const [ownTz, setOwnTz] = useState(defaultTimeZone ?? localTimeZone());
  const tz = timeZone ?? ownTz;
  /** Pick a display zone: the caller's when it keeps one, else this panel's own. */
  function setTz(zone: string) {
    setOwnTz(zone);
    onTimeZoneChange?.(zone);
  }
  const [from, setFrom] = useState<Date>(value.from);
  const [to, setTo] = useState<Date>(value.to);
  const tzOptions = useMemo(() => timeZoneOptions(), []);

  // Derived display fields (all in the chosen tz).
  const fromDate = formatInZone(from, tz, "yyyy-MM-dd");
  const fromTime = formatInZone(from, tz, "HH:mm");
  const toDate = formatInZone(to, tz, "yyyy-MM-dd");
  const toTime = formatInZone(to, tz, "HH:mm");
  // Floating local-midnight markers so the Calendar highlights the right civil day.
  const calRange: CalendarRange = {
    from: new Date(`${fromDate}T00:00:00`),
    to: new Date(`${toDate}T00:00:00`),
  };

  /** Compose a wall-clock "YYYY-MM-DD HH:mm" in the chosen tz into a UTC instant. */
  const combine = (dateStr: string, timeStr: string) =>
    zonedWallClockToInstant(dateStr, timeStr, tz);

  /** Calendar selection — keep each end's time-of-day, move only its civil day. */
  function onSelectRange(range: CalendarRange | undefined) {
    if (range?.from)
      setFrom(combine(format(range.from, "yyyy-MM-dd"), fromTime));
    if (range?.to) setTo(combine(format(range.to, "yyyy-MM-dd"), toTime));
  }

  /** Commit (swapping if the user picked end before start). */
  function apply() {
    let f = from;
    let t = to;
    if (f > t) [f, t] = [t, f];
    onApply({ from: f, to: t });
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <Calendar
        mode="range"
        defaultMonth={calRange.from}
        selected={calRange}
        onSelect={onSelectRange}
        numberOfMonths={1}
      />

      <div className="flex flex-col gap-3 border-t border-border p-3">
        <div className="flex flex-col gap-1.5">
          <Label className="vx-label text-text-tertiary">
            {words.start}
          </Label>
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFrom(combine(e.target.value, fromTime))}
              className={inputCls()}
            />
            <input
              type="time"
              value={fromTime}
              onChange={(e) => setFrom(combine(fromDate, e.target.value))}
              className={inputCls()}
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label className="vx-label text-text-tertiary">
            {words.end}
          </Label>
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={toDate}
              onChange={(e) => setTo(combine(e.target.value, toTime))}
              className={inputCls()}
            />
            <input
              type="time"
              value={toTime}
              onChange={(e) => setTo(combine(toDate, e.target.value))}
              className={inputCls()}
            />
          </div>
        </div>

        <Button type="submit" size="sm" className="w-full">
          {words.apply}
        </Button>

        <Select value={tz} onValueChange={setTz}>
          <SelectTrigger size="sm" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="max-h-[280px]">
            {tzOptions.map((z, i) => (
              <SelectItem key={z} value={z}>
                {i === 0 ? words.localZone(z) : z}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </form>
  );
}

/** The precise range picker: a trigger showing the committed range, opening {@link DateRangePanel}. */
export function DateRangeFilter({
  value,
  onChange,
  defaultTimeZone,
  emptyLabel,
  labels,
}: DateRangeFilterProps) {
  const words: DateRangeLabels = { ...DEFAULT_LABELS, ...labels };
  const dateLocale = useDateLocale();
  const [open, setOpen] = useState(false);
  // The display zone outlives one opening of the panel, and the trigger's label is read in it.
  const [tz, setTz] = useState(defaultTimeZone ?? localTimeZone());
  // THE TRIGGER LABEL IS NOT SERVER-RENDERABLE, so it is not rendered until mount.
  //
  // `formatRangeLabel(value, tz)` reads two things the server does not have: the viewer's
  // timezone (`localTimeZone()` resolves to the SERVER's zone during SSR) and, at every call
  // site, a `value` whose default end is the wall clock to the minute. Both render into a text
  // node, so the server's string and the hydrating client's string differ — React #418,
  // "text content did not match". It is intermittent only because the two halves of a CI run
  // share a clock and a zone and have to straddle a minute boundary to disagree; against a UTC
  // server and a real browser it is the common case, not the rare one.
  //
  // Gating on mount is the fix rather than `suppressHydrationWarning`, which suppresses the
  // REPORT and leaves the server's wrong wall-clock on screen. The committed range is unchanged
  // and the popover is closed during SSR, so nothing else here reaches the server's HTML.
  // `useHydrated` answers "past hydration?" without a mount effect: false for the server render
  // and the hydrating one, true for every render after and for a client-only mount.
  const mounted = useHydrated();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" className="gap-1.5">
            <CalendarDays size={14} />
            {emptyLabel !== undefined ? (
              emptyLabel
            ) : mounted ? (
              formatRangeLabel(value, tz, undefined, dateLocale)
            ) : (
              <span className="inline-grid">
                <span aria-hidden className="invisible col-start-1 row-start-1">
                  {TRIGGER_SIZER}
                </span>
                <span className="col-start-1 row-start-1">{words.placeholder}</span>
              </span>
            )}
          </Button>
        }
      />
      <PopoverContent align="end" className="w-auto p-0">
        {/* Mounted per opening (the popover unmounts its content when closed), so the panel's
            draft starts from the committed value every time. */}
        <DateRangePanel
          value={value}
          timeZone={tz}
          onTimeZoneChange={setTz}
          labels={labels}
          onApply={(range) => {
            onChange(range);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
