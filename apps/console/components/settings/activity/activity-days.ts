// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Activity feed's day buckets (2026-12-31 design, Δ3). An audit log is read by WHEN, so rows
// group under one heading per calendar day — "Today · Thu 31 Dec", "Yesterday · Wed 30 Dec",
// "Tue 29 Dec" — and each row prints only its clock time. Month buckets carried nothing in the
// default 7-day window (one "December 2026" over everything), and a row's relative time lost the day
// after "Yesterday".
//
// Pure — no React, no clock read of its own — so the grouping and the words are unit-tested with a
// fixed `now` and zone. The caller passes the zone the rows are read in: "UTC" until hydration (the
// rows are server-rendered, and a day named in the server's zone and again in the browser's is text
// React refuses to hydrate), then the browser's own (`undefined`).

import { type DateLocale, formatDate, formatRecentDate } from "@repo/format";

/** One day's rows, newest first, under its heading. */
export interface DayGroup<R> {
	/** The calendar day in the reading zone — stable, unique per day, never shown. */
	key: string;
	/** The heading: "Today · Thu 31 Dec", "Yesterday · Wed 30 Dec", "Tue 29 Dec", or "29 Dec 2025". */
	label: string;
	rows: R[];
}

/** What {@link groupByDay} reads besides the rows. */
export interface DayGroupingContext {
	/** The instant "today" is measured from. */
	now: Date;
	/** The IANA zone the days are read in; `undefined` for the runtime's own. */
	timeZone: string | undefined;
	locale: DateLocale;
	/** The words for the two relative days, in the interface language. */
	words: { today: string; yesterday: string };
}

const DAY_MS = 86_400_000;

/** The calendar day an instant falls on in `timeZone`, as a key. */
function dayKey(at: string | Date, timeZone: string | undefined): string {
	// The `date` style always carries day, month and year, so it is unique per calendar day; English
	// so the key never depends on the interface language.
	return formatDate(at, "date", timeZone, "en-GB");
}

/**
 * Groups rows (newest first, as the server sends them) into consecutive day buckets, preserving
 * their order, and names each day. "Yesterday" is the calendar day 24 hours before `now`, read in
 * the same zone. For one hour next to a daylight-saving change that step lands a day off, and the
 * previous day's heading then shows its date without the word; the date itself is always right.
 */
export function groupByDay<R extends { ts: string }>(rows: readonly R[], ctx: DayGroupingContext): DayGroup<R>[] {
	const today = dayKey(ctx.now, ctx.timeZone);
	const yesterday = dayKey(new Date(ctx.now.getTime() - DAY_MS), ctx.timeZone);
	const out: DayGroup<R>[] = [];
	for (const row of rows) {
		const key = dayKey(row.ts, ctx.timeZone);
		const last = out[out.length - 1];
		if (last && last.key === key) {
			last.rows.push(row);
			continue;
		}
		const date = formatRecentDate(row.ts, "day", ctx.now, ctx.timeZone, ctx.locale);
		const relative = key === today ? ctx.words.today : key === yesterday ? ctx.words.yesterday : null;
		out.push({ key, label: relative ? `${relative} · ${date}` : date, rows: [row] });
	}
	return out;
}
