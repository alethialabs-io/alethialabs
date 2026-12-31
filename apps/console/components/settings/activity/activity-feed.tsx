"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The natural-language Activity feed. Rows arrive newest-first (already filtered + paginated
// server-side); this groups them by DAY ("Today · Thu 31 Dec", 2026-12-31 design Δ3) and renders
// each as an actor avatar + a humanized line + its clock time — the actor and the action target are
// bold, the connective is plain. No card chrome: a dense, hairline-divided list (grayscale, mono meta). Paging is not this component's: the
// caller passes the shared `ListFooter` (sentinel + "Load more" + the failed-page retry) as
// `footer`, so the feed pages exactly as every other keyset list does (LST-10, #7492).

import { ScrollText } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { dateLocaleFor } from "@/i18n/locales";
import { type ReactNode, useMemo } from "react";
import type { ActivityRow } from "@/app/server/actions/activity";
import { useHydrated } from "@repo/ui/use-hydrated";
import { userInitials } from "@/lib/user-display";
import { formatDate } from "@repo/format";
import { EmptyState } from "@repo/ui/empty";
import { Badge } from "@repo/ui/badge";
import { cn } from "@repo/ui/utils";
import { groupByDay } from "./activity-days";
import { type ActivityContext, describeEvent } from "./humanize-event";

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
	readAt,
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
	/**
	 * When the rows were read (epoch ms) — "today" until hydration, because the server and the
	 * hydrating browser both have it and agree on it, where each reading its own clock could straddle
	 * midnight and name a different day (#418). The browser's clock takes over a commit later.
	 */
	readAt?: number;
}) {
	const t = useTranslations("settings.activity");
	const dateLocale = dateLocaleFor(useLocale());
	const hydrated = useHydrated();
	// The days are read in UTC until hydration is over: the route prefetches the first page, so these
	// rows are SERVER-rendered, and a day named in the server's zone and again in the browser's is
	// text React refuses to hydrate (#418). The browser's own zone takes over a commit later.
	const timeZone = hydrated ? undefined : "UTC";
	const groups = useMemo(
		() =>
			groupByDay(rows, {
				now: hydrated || !readAt ? new Date() : new Date(readAt),
				timeZone,
				locale: dateLocale,
				words: { today: t("today"), yesterday: t("yesterday") },
			}),
		[rows, hydrated, readAt, timeZone, dateLocale, t],
	);

	if (rows.length === 0) {
		if (empty !== undefined) return <>{empty}</>;
		return (
			// The copy is unchanged on purpose: `docs/qa/flow-catalog.md` pins it as a QA probe.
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
				<section key={`${g.key}:${g.rows[0]?.id}`} aria-label={g.label}>
					{/* A LIST GROUP label, not a section heading: it names the run of rows under it,
					    small and muted above them (the approved mockup), the way the job list labels
					    its day groups. The `<section>` carries the name for assistive technology (a
					    named region), so this line is presentation and needs no heading tag. */}
					<p className="mb-1.5 text-ui-sm font-medium text-text-tertiary">{g.label}</p>
					<ul className="border-t border-border">
						{g.rows.map((row) => {
							const e = describeEvent(row, ctx);
							return (
								// The list-item marker (#7673, components/data-table.tsx): the feed is
								// sized by its rendered events, not by a count it no longer shows.
								<li
									key={row.id}
									data-list-item=""
									className="flex items-center gap-2 border-b border-border py-2"
								>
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
												// A neutral bordered tag, as the mockup draws it. Not `StatusBadge`'s
												// failed tier: the console colours that for a thing that is BROKEN
												// now (a failing destination, a failed job), and a denied event is a
												// past decision the system made correctly. Why is on the line below.
												<Badge
													variant="outline"
													className="mr-1.5 px-1 py-0 align-middle text-ui-2xs font-normal text-text-secondary"
												>
													{t("denied")}
												</Badge>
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
									{/* The clock time ("11:02"): the day is said once, in the heading over
									    it. Read in UTC until hydration and in the browser's zone after
									    (#418); the text keeps its five characters either way, so the row
									    does not reflow. The full date and time is the `title`, which reads
									    the browser's zone and so waits for hydration. */}
									<time
										dateTime={row.ts}
										title={hydrated ? formatDate(row.ts, "datetime", undefined, dateLocale) : undefined}
										className="shrink-0 whitespace-nowrap font-mono text-ui-xs text-text-tertiary"
									>
										{formatDate(row.ts, "clock", timeZone, dateLocale)}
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
