"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The natural-language Activity feed. Rows arrive newest-first (already filtered + paginated
// server-side); this groups them by month and renders each as an actor avatar + a humanized
// line — the actor and the action target are bold, the connective is plain. No card chrome:
// a dense, hairline-divided list (grayscale, mono meta). Paging is not this component's: the
// caller passes the shared `ListFooter` (sentinel + "Load more" + the failed-page retry) as
// `footer`, so the feed pages exactly as every other keyset list does (LST-10, #7492).

import { ScrollText } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { dateLocaleFor } from "@/i18n/locales";
import { type ReactNode, useMemo } from "react";
import type { ActivityRow } from "@/app/server/actions/activity";
import { useHydrated } from "@repo/ui/use-hydrated";
import { userInitials } from "@/lib/user-display";
import { type DateLocale, formatDate, formatRelative } from "@repo/format";
import { EmptyState } from "@repo/ui/empty";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { type ActivityContext, describeEvent } from "./humanize-event";

/**
 * Group rows into month buckets, preserving the incoming (newest-first) order. `timeZone` is "UTC"
 * until hydration is over: the route prefetches the first page, so these rows are SERVER-rendered,
 * and a month named in the server's zone and again in the browser's is text React refuses to
 * hydrate (#418). The browser's own zone takes over a commit later.
 */
function byMonth(
	rows: ActivityRow[],
	timeZone: string | undefined,
	locale: DateLocale,
): { month: string; rows: ActivityRow[] }[] {
	const out: { month: string; rows: ActivityRow[] }[] = [];
	for (const row of rows) {
		const month = formatDate(row.ts, "month", timeZone, locale);
		const last = out[out.length - 1];
		if (last && last.month === month) last.rows.push(row);
		else out.push({ month, rows: [row] });
	}
	return out;
}

/** The widest relative time a row prints, so its slot has that width before the clock is read. */
const RELATIVE_SIZER = "about 11 months ago";

/**
 * The month-grouped feed. With no rows it renders `empty` — the caller knows WHY there are none (a
 * new organization, a quiet window, a filter that matches nothing) and this component does not — or
 * the filtered sentence when the caller gives no reason.
 */
export function ActivityFeed({
	rows,
	ctx,
	empty,
	footer,
}: {
	rows: ActivityRow[];
	ctx: ActivityContext;
	/** What to render when there are no rows (R6 E-27). */
	empty?: ReactNode;
	/**
	 * Rendered under the rows: the caller's `ListFooter` — the next page's sentinel and "Load more",
	 * or, when a later page failed, its retry line with the loaded rows kept (R6 E-26).
	 */
	footer?: ReactNode;
}) {
	const t = useTranslations("settings.activity");
	const dateLocale = dateLocaleFor(useLocale());
	const hydrated = useHydrated();
	const groups = useMemo(
		() => byMonth(rows, hydrated ? undefined : "UTC", dateLocale),
		[rows, hydrated, dateLocale],
	);

	if (rows.length === 0) {
		if (empty !== undefined) return <>{empty}</>;
		return (
			// The copy is unchanged on purpose. `components/alerts/activity-panel.tsx` says the
			// same sentence for the same condition and `docs/qa/flow-catalog.md` pins it as a QA
			// probe — rewording one of two agreeing pages is the defect §6 is about, arriving
			// from the other direction.
			<EmptyState
				className="bg-surface-sunken"
				icon={<ScrollText />}
				title={t("noMatchTitle")}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			{groups.map((g) => (
				<section key={g.month}>
					{/* The month bucket IS a heading — it names the group of rows under it, and the
					    tag is what lands in the accessibility tree whatever the type scale says. It
					    sat one rung under the feed's own `Activity` heading before and still does;
					    what changes is that the rung's size now comes from one place instead of
					    from this file. */}
					<SectionHeading className="mb-1" level={3} title={g.month} />
					<ul>
						{g.rows.map((row) => {
							const e = describeEvent(row, ctx);
							return (
								// The list-item marker (#7673, components/data-table.tsx): the feed is
								// sized by its rendered events, not by a count it no longer shows.
								<li key={row.id} data-list-item="" className="flex items-center gap-2 py-1">
									{row.actorImage ? (
										// eslint-disable-next-line @next/next/no-img-element
										<img
											src={row.actorImage}
											alt=""
											className="size-6 shrink-0 rounded-full border border-border object-cover"
										/>
									) : (
										<span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-surface-muted font-mono text-ui-3xs text-text-secondary">
											{userInitials({
												name: row.actorName,
												email: row.actorEmail,
												username: row.actorUsername,
											})}
										</span>
									)}
									<div className="flex min-w-0 flex-1 flex-col">
										<span
											className={cn(
												"min-w-0 truncate text-ui-md",
												e.denied ? "text-text-secondary" : "text-text-primary",
											)}
										>
											{e.denied && (
												// The shared status device (R6 F-24), not a local pill.
												<StatusBadge
													status="denied"
													tier="failed"
													label={t("denied")}
													className="mr-1.5 align-middle"
												/>
											)}
											<strong className="font-semibold text-text-primary">
												{e.actor}
											</strong>{" "}
											{e.lead}
											{e.target && (
												<>
													{" "}
													<strong className="font-semibold text-text-primary">
														{e.target}
													</strong>
												</>
											)}
										</span>
										{/* Why it was denied is said on the row, to every reader (R6 E-24): it
										    used to live in a `title`, which only a mouse hover ever showed. */}
										{e.denied && e.detail && (
											<span className="text-ui-sm text-text-tertiary">{e.detail}</span>
										)}
										{/* What a release handed over and why (#6927): the record is the
										    audit, so it is on the row, not behind a hover. */}
										{e.record && (
											<span className="text-ui-sm whitespace-normal break-words text-text-tertiary">{e.record}</span>
										)}
									</div>
									{/* "3 hours ago" reads the clock, and the title the browser's zone: both
									    wait for hydration (#418), in a slot that already has the text's
									    width, so the row does not reflow when they land. */}
									<time
										dateTime={row.ts}
										title={hydrated ? formatDate(row.ts, "datetime", undefined, dateLocale) : undefined}
										className="inline-grid shrink-0 whitespace-nowrap font-mono text-ui-xs text-text-tertiary"
									>
										<span aria-hidden className="invisible col-start-1 row-start-1">
											{RELATIVE_SIZER}
										</span>
										<span className="col-start-1 row-start-1 text-right">
											{hydrated ? formatRelative(row.ts, undefined, dateLocale) : null}
										</span>
									</time>
								</li>
							);
						})}
					</ul>
				</section>
			))}

			{footer}
		</div>
	);
}
