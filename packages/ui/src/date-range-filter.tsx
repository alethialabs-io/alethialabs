"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Filter 2 — the precise range picker. A Popover whose trigger shows the resolved range
// ("May 27, 11pm – Jun 26"). The panel puts a range-mode Calendar beside Start/End day and
// 24-hour time fields ("24 Dec 2026", "13:05"), a full IANA timezone Select and Apply.
//
// Model: the committed range is two UTC instants; the chosen timezone is purely the
// *display* basis. Every field (calendar day, date input, time input) is derived from the
// instants via `formatInZone`, and every edit recomposes the instant with
// `zonedWallClockToInstant(date, time, tz)` (both in ./range, over `@date-fns/tz`). So
// changing the timezone keeps the instants and just re-renders the wall-clock. Generic/reusable: `value` / `onChange` only.
//
// The panel is exported on its own as `DateRangePanel`, which `QuickRangeFilter` opens from its
// "Custom range…" entry, so one trigger can carry both the presets and the precise window.

import { format, isValid, type Locale, parse } from "date-fns";
import { CalendarDays } from "lucide-react";
import { useMemo, useState } from "react";
import {
  type DateRange,
  formatInZone,
  formatRangeLabel,
  localTimeZone,
  rangeLabelCarriesYear,
  timeZoneOptions,
  zonedWallClockToInstant,
} from "./range";
import { Button } from "./button";
import { Calendar, type CalendarRange } from "./calendar";
import { useDateLocale } from "./date-locale";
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
  /** The day field's name, after the end's ("Start: Date"). */
  day: string;
  /** The time field's name, after the end's ("Start: Time"). */
  time: string;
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

// The same shape with the year on both sides, for a range whose label writes it ("Dec 25, 2026,
// 12:24am – Jan 1, 2027, 12:24am"). In the first week of January the default "Last 7 days" window
// crosses the year, the label is ~12 characters longer than TRIGGER_SIZER, and the trigger grew at
// mount by that much: on the usage page that slid the "Last 7 days" trigger beside it ~80 px left
// between the press and the release of a click, so the click never reached it (release-gate run
// 53060694804, 1 January 2027, all three attempts).
const TRIGGER_SIZER_YEAR = "Mmm 00, 0000, 00:00xx - Mmm 00, 0000, 00:00xx";

/**
 * The pre-mount sizer for `value`. Decided in UTC, not in the viewer's zone: the server does not know
 * that zone, and the sizer is server-rendered text, so it must come out the same on both sides. A
 * viewer whose year differs from UTC's at one end of the window (a few hours a year, near New Year's
 * midnight) still sees the trigger change width by the year's characters at mount.
 */
function triggerSizer(value: DateRange): string {
  return rangeLabelCarriesYear(value, "UTC") ? TRIGGER_SIZER_YEAR : TRIGGER_SIZER;
}

const DEFAULT_LABELS: DateRangeLabels = {
  placeholder: TRIGGER_PLACEHOLDER_EN,
  start: "Start",
  end: "End",
  apply: "Apply",
  day: "Date",
  time: "Time",
  localZone: (zone) => `Local (${zone})`,
};

/** A text field styled to match the design system. */
function inputCls() {
  return "h-8 min-w-0 rounded-sm border border-input bg-transparent px-2 text-ui-sm text-text-primary outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50 aria-invalid:border-destructive";
}

// How a day is WRITTEN in the fields: "24 Dec 2026", the console's own date shape (`@repo/format`'s
// "date" style is the en-GB day-month-year; this is the same text, from the same date-fns locale the
// calendar uses). The browser's native date input drew "12/24/2026" here, its own locale's shape,
// beside a page that writes "24 Dec 2026" everywhere else.
const DAY_FORMAT = "d MMM yyyy";
// What a person may TYPE for a day, tried in order: the shape shown, the full month name, ISO, and
// the numeric day-first forms. Month-first numeric ("12/24") is deliberately not accepted: "1/2"
// would mean two different days to two readers.
const DAY_INPUTS = [DAY_FORMAT, "d MMMM yyyy", "yyyy-MM-dd", "d/M/yyyy", "d.M.yyyy", "d-M-yyyy"];

/** Reads a typed day ("24 Dec 2026", "2026-12-24", "24/12/2026") as "yyyy-MM-dd", or null. */
function parseDayText(text: string, locale: Locale | undefined): string | null {
  const t = text.trim();
  for (const fmt of DAY_INPUTS) {
    const d = parse(t, fmt, new Date(2000, 0, 1), { locale });
    if (isValid(d) && d.getFullYear() >= 1970) return format(d, "yyyy-MM-dd");
  }
  return null;
}

/** Reads a typed 24-hour time ("13:05", "9:05", "1305") as "HH:mm", or null. */
function parseTimeText(text: string): string | null {
  const m = /^([01]?\d|2[0-3])(?::?([0-5]\d))$/.exec(text.trim());
  if (!m) return null;
  return `${m[1]?.padStart(2, "0")}:${m[2]}`;
}

/**
 * One end of the window as two text fields — the day ("24 Dec 2026") and the 24-hour time — in the
 * panel's zone. A field shows the committed instant until the person types in it; what they type
 * moves the instant as soon as it reads as a day or a time, and is written back in the canonical
 * shape when the field loses focus. Text that does not read is kept, marked invalid, and holds
 * Apply back.
 */
function EndFields({
  label,
  dayLabel,
  timeLabel,
  day,
  time,
  locale,
  onChange,
  onValidity,
}: {
  label: string;
  dayLabel: string;
  timeLabel: string;
  /** The end's civil day, "yyyy-MM-dd", in the panel's zone. */
  day: string;
  /** The end's wall-clock time, "HH:mm", in the panel's zone. */
  time: string;
  locale: Locale | undefined;
  onChange: (day: string, time: string) => void;
  onValidity: (valid: boolean) => void;
}) {
  const [dayDraft, setDayDraft] = useState<string | null>(null);
  const [timeDraft, setTimeDraft] = useState<string | null>(null);
  const dayShown = format(new Date(`${day}T00:00:00`), DAY_FORMAT, { locale });
  const dayBad = dayDraft !== null && parseDayText(dayDraft, locale) === null;
  const timeBad = timeDraft !== null && parseTimeText(timeDraft) === null;
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="vx-label mb-1.5 text-text-tertiary">{label}</legend>
      <div className="flex items-center gap-2">
        <input
          type="text"
          aria-label={`${label}: ${dayLabel}`}
          data-field="day"
          autoComplete="off"
          spellCheck={false}
          value={dayDraft ?? dayShown}
          aria-invalid={dayBad || undefined}
          onChange={(e) => {
            const text = e.target.value;
            setDayDraft(text);
            const parsed = parseDayText(text, locale);
            onValidity(parsed !== null && !timeBad);
            if (parsed) onChange(parsed, time);
          }}
          onBlur={() => {
            if (!dayBad) setDayDraft(null);
          }}
          className={`${inputCls()} w-28`}
        />
        <input
          type="text"
          inputMode="numeric"
          aria-label={`${label}: ${timeLabel}`}
          data-field="time"
          autoComplete="off"
          placeholder="HH:mm"
          value={timeDraft ?? time}
          aria-invalid={timeBad || undefined}
          onChange={(e) => {
            const text = e.target.value;
            setTimeDraft(text);
            const parsed = parseTimeText(text);
            onValidity(parsed !== null && !dayBad);
            if (parsed) onChange(day, parsed);
          }}
          onBlur={() => {
            if (!timeBad) setTimeDraft(null);
          }}
          className={`${inputCls()} w-16 font-mono`}
        />
      </div>
    </fieldset>
  );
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
 * The precise picker's panel on its own: the range calendar beside the Start/End day and time
 * fields, the time-zone select and Apply. `DateRangeFilter` renders it in its popover, and
 * `QuickRangeFilter` renders it in place of its preset list when "Custom range…" is chosen, so a
 * page needs only one range control (2026-12-31 Activity design, Δ1). Its draft is its own state,
 * seeded from `value` at mount, so an edit abandoned by closing is gone the next time it opens.
 *
 * The calendar and the fields sit SIDE BY SIDE from `sm` up. Stacked, the panel was ~560px tall,
 * taller than the room under a toolbar half-way down a 900px window, so the popover flipped
 * upward and covered the breadcrumb; side by side it is about 330px.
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
  const dateLocale = useDateLocale();
  const [ownTz, setOwnTz] = useState(defaultTimeZone ?? localTimeZone());
  const tz = timeZone ?? ownTz;
  /** Pick a display zone: the caller's when it keeps one, else this panel's own. */
  function setTz(zone: string) {
    setOwnTz(zone);
    onTimeZoneChange?.(zone);
  }
  const [from, setFrom] = useState<Date>(value.from);
  const [to, setTo] = useState<Date>(value.to);
  const [fromValid, setFromValid] = useState(true);
  const [toValid, setToValid] = useState(true);
  const [picks, setPicks] = useState(0);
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
    setPicks((n) => n + 1);
    setFromValid(true);
    setToValid(true);
    if (range?.from)
      setFrom(combine(format(range.from, "yyyy-MM-dd"), fromTime));
    if (range?.to) setTo(combine(format(range.to, "yyyy-MM-dd"), toTime));
  }

  /** Commit (swapping if the user picked end before start). */
  function apply() {
    if (!fromValid || !toValid) return;
    let f = from;
    let t = to;
    if (f > t) [f, t] = [t, f];
    onApply({ from: f, to: t });
  }

  return (
    <form
      className="flex flex-col sm:flex-row"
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

      <div className="flex flex-col gap-3 border-t border-border p-3 sm:w-60 sm:border-t-0 sm:border-l">
        {/* Keyed on calendar picks, not on the day itself: a pick re-seeds the fields and drops any
            half-typed text, which is what a pick means, while typing a day that already reads
            ("2026-12-2", on its way to "2026-12-24") must not remount the field under the cursor. */}
        <EndFields
          key={`from:${picks}`}
          label={words.start}
          dayLabel={words.day}
          timeLabel={words.time}
          day={fromDate}
          time={fromTime}
          locale={dateLocale}
          onChange={(d, t) => setFrom(combine(d, t))}
          onValidity={setFromValid}
        />
        <EndFields
          key={`to:${picks}`}
          label={words.end}
          dayLabel={words.day}
          timeLabel={words.time}
          day={toDate}
          time={toTime}
          locale={dateLocale}
          onChange={(d, t) => setTo(combine(d, t))}
          onValidity={setToValid}
        />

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

        <Button type="submit" size="sm" className="mt-auto w-full" disabled={!fromValid || !toValid}>
          {words.apply}
        </Button>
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
                  {triggerSizer(value)}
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
