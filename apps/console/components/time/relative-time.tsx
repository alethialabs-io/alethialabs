"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// HOW LONG AGO, SAID ONE WAY (#10220). "3 min ago" reads the clock, and the server's clock is not
// the browser's. A component that prints it during the server render, or during the render that
// hydrates that HTML, can disagree with itself across a rung of the ladder ("just now" →
// "1 min ago"). React then reports #418 and throws the page's server HTML away. That is the flake
// the release gate's org sweep hit on /connectors. Once the fix there landed, the same call was still
// written bare in about forty other files.
//
// This module is the ONLY place in the console that calls `formatRelative` while rendering
// (tests/unit/relative-time-guard.test.ts enumerates the calls and holds that). It offers two shapes:
//
//   - `<RelativeTime at={…} />` for a time that stands on its own (a table cell, a meta line). Until
//     hydration it prints nothing, inside a slot an invisible "59 min ago" holds open, so
//     the line does not move when the text arrives. `<time dateTime>` carries the instant throughout.
//   - `useRelativeTime()` for a time INSIDE a sentence ("Requested {when} by you"). A sentence cannot
//     have a hole in it, so until hydration it prints the DATE (`27 Dec 2026`), rendered in UTC by
//     `formatDate`, which reads no clock. That text is the same on the server and in the browser,
//     so the two renders agree. A commit later it is "2 h ago".
//     A component mounted after hydration (a dialog, a popover, a soft navigation) never sees
//     the date at all, because `useHydrated()` is already true on its first render.
//
// Not in @repo/ui: that package does not depend on @repo/format, and adding the dependency re-resolves
// the lockfile (which once broke the console's type-check from an unrelated file). The hydration
// primitive it needs, `useHydrated`, IS @repo/ui's, and is reused here.

import { type DateLocale, formatDate, formatRelative } from "@repo/format";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { useFormatLocale } from "@/components/i18n/primitive-words";

/** What a relative time can be read from. */
export type Instant = string | number | Date | null | undefined;

/**
 * The widest relative text in normal use: the slot's width before hydration. `formatRelative`'s
 * ladder is short (`59 min ago`, `yesterday`, `21 Dec`); the sizer used to be date-fns' "less than
 * a minute ago", which held a 150px slot open in columns the mockups size for "24 min".
 */
const RELATIVE_SIZER = "59 min ago";

/**
 * The text for `at`: relative to the browser's clock once hydrated, else the UTC date (the same on
 * the server and in the browser). Exported for the rare caller with neither a component nor a hook:
 * pass `useHydrated()` and the format locale in.
 */
export function relativeText(at: Instant, hydrated: boolean, locale: DateLocale): string {
	return hydrated ? formatRelative(at, undefined, locale) : formatDate(at, "date", "UTC", locale);
}

/** `(at) => "2 h ago"` for a sentence; the UTC date until hydration (see the module note). */
export function useRelativeTime(): (at: Instant) => string {
	const hydrated = useHydrated();
	const locale = useFormatLocale();
	return (at) => relativeText(at, hydrated, locale);
}

/**
 * The zone an absolute time is printed in: UTC until hydration, then the browser's own. A client
 * component is rendered on the server too, in the SERVER's zone, so `formatDate(at, "datetime")` with
 * no zone printed 10:00 there and 11:00 in a browser in Rome, a hydration mismatch (React #418) that
 * the dev overlay counts as an issue. Pass it as `formatDate`'s third argument.
 */
export function useDisplayZone(): string | undefined {
	return useHydrated() ? undefined : "UTC";
}

/** Parses `at`, or null when it is not a time (a malformed string, Postgres `infinity`). */
function instantOf(at: Instant): Date | null {
	if (at === null || at === undefined) return null;
	const d = at instanceof Date ? at : new Date(at);
	return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * "3 min ago" on its own: nothing until hydration, in a slot already as wide as the text will be,
 * then the relative time. An unreadable instant prints the em dash `formatRelative` answers with.
 */
export function RelativeTime({ at, className }: { at: Instant; className?: string }) {
	const hydrated = useHydrated();
	const locale = useFormatLocale();
	const instant = instantOf(at);
	if (!instant) return <span className={className}>{formatRelative(null)}</span>;
	return (
		<time dateTime={instant.toISOString()} className={cn("inline-grid whitespace-nowrap", className)}>
			<span aria-hidden className="invisible col-start-1 row-start-1">
				{RELATIVE_SIZER}
			</span>
			<span className="col-start-1 row-start-1">{hydrated ? formatRelative(instant, undefined, locale) : null}</span>
		</time>
	);
}
