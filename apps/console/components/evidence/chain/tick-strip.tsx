"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The drift tick strip (SPEC §2, S7): one tick per drift check, oldest first. A matched check is a
// quiet tick; one that found changes is a solid, taller one. The strip is a picture with one full
// sentence for a screen reader ("11 drift checks, oldest first: 6 matched, 5 found changes"), and
// each tick names its day and result on hover.

import { formatRecentDate } from "@repo/format";
import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import type { EvidenceDriftCheck } from "@/lib/queries/evidence-history";

/**
 * Draws `checks` (oldest first) as ticks, with the sentence that says them. `summary={false}` leaves
 * the visible count out, for a step whose own sentence already says it (the screen-reader sentence stays).
 */
export function TickStrip({
	checks,
	className,
	summary = true,
}: {
	checks: readonly EvidenceDriftCheck[];
	className?: string;
	summary?: boolean;
}) {
	const t = useTranslations("evidence.ticks");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	if (checks.length === 0) return null;
	const matched = checks.filter((c) => c.inSync).length;
	const changed = checks.length - matched;
	return (
		<div className={cn("flex items-center gap-3", className)}>
			<div
				role="img"
				aria-label={t("sentence", { count: checks.length, matched, changed })}
				className="flex h-4 items-end gap-[3px]"
			>
				{checks.map((c) => (
					<span
						key={c.jobId}
						title={
							c.inSync
								? t("tickMatched", { when: formatRecentDate(c.at, "datetime", undefined, zone, locale) })
								: t("tickChanged", { when: formatRecentDate(c.at, "datetime", undefined, zone, locale), count: c.drifted })
						}
						className={cn("w-[3px] rounded-[1px]", c.inSync ? "h-2.5 bg-border-strong" : "h-4 bg-destructive")}
					/>
				))}
			</div>
			{summary ? <span className="text-ui-sm text-text-secondary" aria-hidden>
				{/* What the strip tells a person: how many times the environment was checked since the apply
				    in force, and how many of those found it changed — not a running counter. */}
				{changed === 0
					? t("summaryMatched", { count: matched })
					: matched === 0
						? t("summaryAllChanged", { count: changed })
						: t("summaryChanged", { changed, count: checks.length })}
			</span> : null}
		</div>
	);
}
