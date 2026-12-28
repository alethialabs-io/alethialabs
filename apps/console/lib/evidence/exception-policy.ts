// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How long a verification exception may last — ONE policy for every writer (#10095).
//
// An exception waives failing checks for a deploy, so its length is a risk decision. The person
// granting it chooses: a preset (24 hours, 3 days, 7 days) or an exact end. The organization bounds
// it: an owner sets the longest an exception may run (`capHours`, 1 to 2160 hours, i.e. 90 days);
// until they do, the longest is 7 days. The server decides, here; the form only previews the same
// rule, so a crafted request cannot outrun the cap.
//
// Pure on purpose: the console form, the server actions and the unit tests read one function.

/** The organization's maximum when no owner has set one: 7 days. */
export const DEFAULT_EXCEPTION_CAP_HOURS = 168;

/** The bounds an owner may set the maximum within: 1 hour to 90 days. */
export const EXCEPTION_CAP_RANGE = { min: 1, max: 2160 } as const;

/** The length offered first, and the one a writer that names none gets: 24 hours. */
export const DEFAULT_EXCEPTION_HOURS = 24;

/** The preset lengths the form offers, in hours. Ones above the org's cap are not offered. */
export const EXCEPTION_PRESET_HOURS = [24, 72, 168] as const;

/** The shortest exception: an hour. Shorter than that, the deploy may not even have run. */
export const MIN_EXCEPTION_MINUTES = 60;

/** The longest reason (and renewal reason) an exception may carry. */
export const EXCEPTION_REASON_MAX = 500;

/** How long an exception should last, as the writer asked for it. */
export type ExceptionLength = { hours: number } | { endsAt: string };

/** The decision: the exact end, or the sentence that says why the length was refused. */
export type ExceptionEnd = { ok: true; endsAt: Date } | { ok: false; reason: "invalid" | "too-short" | "over-cap" };

/** Clamps an owner's chosen maximum into the allowed range; a missing one is the default. */
export function effectiveCapHours(capHours: number | null | undefined): number {
	if (capHours == null || !Number.isFinite(capHours)) return DEFAULT_EXCEPTION_CAP_HOURS;
	return Math.min(EXCEPTION_CAP_RANGE.max, Math.max(EXCEPTION_CAP_RANGE.min, Math.round(capHours)));
}

/**
 * The exact end of an exception asked for as `length`, counted from `from` (now for a new exception;
 * the current end for a renewal, so a renewal can never end sooner than what it renews), or why it is
 * refused. The cap is measured from NOW, not from `from`: an owner's maximum bounds how far ahead any
 * exception may reach, so renewing cannot be used to stack past it.
 */
export function resolveExceptionEnd(length: ExceptionLength, opts: { now: Date; from?: Date; capHours: number }): ExceptionEnd {
	const from = opts.from ?? opts.now;
	let end: number;
	if ("hours" in length) {
		if (!Number.isFinite(length.hours) || length.hours <= 0) return { ok: false, reason: "invalid" };
		end = from.getTime() + length.hours * 3_600_000;
	} else {
		end = Date.parse(length.endsAt);
		if (Number.isNaN(end)) return { ok: false, reason: "invalid" };
	}
	if (end - Math.max(from.getTime(), opts.now.getTime()) < MIN_EXCEPTION_MINUTES * 60_000) {
		return { ok: false, reason: "too-short" };
	}
	if (end > opts.now.getTime() + effectiveCapHours(opts.capHours) * 3_600_000) return { ok: false, reason: "over-cap" };
	return { ok: true, endsAt: new Date(end) };
}

/** The preset lengths an organization with `capHours` is offered. */
export function presetsWithin(capHours: number): number[] {
	const cap = effectiveCapHours(capHours);
	return EXCEPTION_PRESET_HOURS.filter((h) => h <= cap);
}

/**
 * The preset lengths a renewal of an exception ending at `from` is offered: those whose new end stays
 * within the organization's limit measured from `now` (the rule `resolveExceptionEnd` applies).
 */
export function renewalPresetsWithin(capHours: number, from: Date, now: Date): number[] {
	const limit = now.getTime() + effectiveCapHours(capHours) * 3_600_000;
	return EXCEPTION_PRESET_HOURS.filter((h) => from.getTime() + h * 3_600_000 <= limit);
}
