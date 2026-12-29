// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "As of a date" for Evidence (SPEC §1, §2.5, §2.6): an auditor asks what was in force at the end of a
// day. The day is the reader's — a calendar date in their display time zone — and the reads take the
// instant that day ends, so the client turns one into the other and the server only compares
// instants. Pure and client-safe.

/** A calendar date as the date input writes it (`2026-12-26`). */
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `value` is a calendar date in `YYYY-MM-DD` form that exists. */
export function isDay(value: string | null | undefined): value is string {
	const m = value ? DAY.exec(value) : null;
	if (!m) return false;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const t = new Date(Date.UTC(y, mo - 1, d));
	return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** The wall-clock parts of `instant` in `timeZone`, as a UTC timestamp of those parts. */
function wallClock(instant: number, timeZone: string | undefined): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	}).formatToParts(new Date(instant));
	const n = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
	return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
}

/**
 * The last millisecond of `day` in `timeZone` (the runtime's own zone when undefined, as
 * `useDisplayZone` means it), as an instant; null for a value that is not a day. Two passes, so a day
 * on which the zone changes its offset still ends at its own midnight.
 */
export function endOfDayIn(day: string, timeZone: string | undefined): Date | null {
	if (!isDay(day)) return null;
	const [y, mo, d] = day.split("-").map(Number);
	const wall = Date.UTC(y, mo - 1, d, 23, 59, 59, 999);
	const first = wall - (wallClock(wall, timeZone) - Math.floor(wall / 1000) * 1000);
	const second = wall - (wallClock(first, timeZone) - Math.floor(first / 1000) * 1000);
	return new Date(second);
}

/** The calendar date `instant` falls on in `timeZone` (`YYYY-MM-DD`; the runtime's zone when undefined). */
export function dayIn(instant: Date | number | string, timeZone: string | undefined): string {
	return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
		instant instanceof Date ? instant : new Date(instant),
	);
}

/** What a bundle is cut at and how it is labelled, decided on the server from what the reader asked. */
export interface ExportCut {
	/** The cut-off instant; null when the export reads as of now. */
	at: Date | null;
	/** The day the label names: the asked day when the cut is that day's end, else today (UTC). */
	day: string;
}

/**
 * The export's cut and label from the reader's asked day and the instant it ends in their zone, or
 * null when the two do not belong together. A day ends, in some real time zone (UTC−12 to UTC+14),
 * between 09:59:59.999Z that day and 11:59:59.999Z the next, so an `at` outside that window does not
 * end the day it is labelled with. A day not yet over reads as of now and is labelled with today's
 * UTC date, so the label never names a day the contents do not reflect.
 */
export function exportCut(asked: { day: string; at: string } | undefined, now: Date): ExportCut | null {
	if (!asked) return { at: null, day: dayIn(now, "UTC") };
	if (!isDay(asked.day)) return null;
	const at = Date.parse(asked.at);
	if (Number.isNaN(at)) return null;
	const [y, mo, d] = asked.day.split("-").map(Number);
	const start = Date.UTC(y, mo - 1, d);
	if (at < start + 9 * 3_600_000 || at > start + 36 * 3_600_000) return null;
	if (at >= now.getTime()) return { at: null, day: dayIn(now, "UTC") };
	return { at: new Date(at), day: asked.day };
}
