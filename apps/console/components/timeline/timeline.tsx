"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A STORY IN ORDER: an ordered list of events, each a round mark on a hairline, a sentence, its time,
// and optional detail under it (approvals final design 2026-12-26 §3, "Story"). Written for the full
// review's Conversation tab and shaped so Jobs and Evidence take it as is: it knows nothing about
// approvals, only marks, sentences and instants.
//
// Each time is a `<time dateTime>`, so assistive tech and copy-paste get the instant; the visible text is
// the shared formatter's: a clock time, with the day when it is not the story's. An `ink` mark is filled — kept for the events that decided something. A
// `fresh` event (one that just arrived, say a decision made while the page was open) is highlighted and
// announced through `role="status"` on its sentence.

import { formatDate, formatRecentDate } from "@repo/format";
import { cn } from "@repo/ui/utils";
import { useLocale } from "next-intl";
import type { ReactNode } from "react";
import { dateLocaleFor } from "@/i18n/locales";
import { useDisplayZone } from "@/components/time/relative-time";

/** One event of a {@link Timeline}. */
export interface TimelineEvent {
	/** Stable across renders, unique in the list. */
	key: string;
	/** The mark in the circle: an icon, or a small avatar. Decorative; the sentence carries the meaning. */
	mark: ReactNode;
	/** What happened, as one sentence. */
	title: ReactNode;
	/** When, as an ISO instant; null or absent when unknown. */
	at?: string | null;
	/** Detail under the sentence: a quoted note, a reason, a link. */
	detail?: ReactNode;
	/** A filled mark: an event that decided something. */
	ink?: boolean;
	/** Arrived while the page was open: highlighted and announced once. */
	fresh?: boolean;
}

/** The events in order, oldest first, as an ordered list labelled `label`. */
export function Timeline({ events, label, className }: { events: TimelineEvent[]; label: string; className?: string }) {
	const dateLocale = dateLocaleFor(useLocale());
	// UTC until hydration, then the reader's zone: a story rendered on the server must print the same
	// clock time the hydrating browser does (React #418).
	const zone = useDisplayZone();
	// The approved mockups print a story's times as a clock — "13:57", never "00:39:49" (fidelity audit
	// APR-11). An event on another day than the story's newest gets its day too ("21 Dec, 13:58"). The
	// day is read off the events, not the clock, so the server and the browser agree.
	const newest = [...events].reverse().find((e) => e.at)?.at ?? null;
	const storyDay = newest ? formatDate(newest, "date", zone, dateLocale) : null;
	/** The visible time of one event. */
	const timeOf = (at: string): string =>
		formatDate(at, "date", zone, dateLocale) === storyDay
			? formatDate(at, "clock", zone, dateLocale)
			: formatRecentDate(at, "datetime", undefined, zone, dateLocale);
	return (
		<ol aria-label={label} className={cn("m-0 list-none p-0", className)} data-slot="timeline">
			{events.map((e, i) => {
				const last = i === events.length - 1;
				return (
					<li
						key={e.key}
						data-event={e.key}
						data-fresh={e.fresh || undefined}
						className={cn("relative flex gap-3.5", !last && "pb-5")}
					>
						{!last ? <span aria-hidden className="absolute top-8 bottom-0 left-4 w-px bg-border" /> : null}
						<span
							aria-hidden
							className={cn(
								"flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full border [&_svg]:size-3.5",
								e.ink ? "border-foreground bg-foreground text-background" : "bg-surface text-text-secondary",
							)}
						>
							{e.mark}
						</span>
						<div className="min-w-0 flex-1">
							<p
								role={e.fresh ? "status" : undefined}
								className={cn(
									"pt-1.5 text-ui-md leading-normal text-text-secondary [&_b]:font-medium [&_b]:text-text-primary",
									e.fresh && "-mx-1.5 rounded-sm bg-muted px-1.5",
								)}
							>
								{e.title}
								{e.at ? (
									<time dateTime={e.at} className="ml-1 text-ui-sm text-text-tertiary">
										{timeOf(e.at)}
									</time>
								) : null}
							</p>
							{e.detail ? <div className="mt-2.5">{e.detail}</div> : null}
						</div>
					</li>
				);
			})}
		</ol>
	);
}
