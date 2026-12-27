"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CircleAlert } from "lucide-react";
import { formatDate } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { dateLocaleFor } from "@/i18n/locales";
import { cn } from "@repo/ui/utils";

/**
 * A failed REFRESH behind content already on screen: the content stays, under one polite line with
 * a retry (R6 C-35). Live updates make every change a refetch, so this is the common failure, and
 * replacing good rows with a full error for it would be worse than the failure.
 *
 * One component for every list region that has one: `DataTable` (with the `data-table-stale` slot),
 * the runners grid, the projects grid, the activity log and the evidence posture, so a grid, a
 * grouped table and a table tell it the same way (SPEC §2 row 24, #10094: it replaced four wordings).
 * Given `updatedAt`, it says WHEN the data on screen is from, because "earlier" does not say whether
 * that is a minute or a day. Built from a ghost `Button` and a named ink tier, so it adds no colour of its own.
 * Polite (`role="status"`): nothing the viewer had has gone away.
 */
export function StaleRefreshNotice({
	onRetry,
	updatedAt,
	retrying,
	slot,
	className,
}: {
	/** Re-runs the failed read. */
	onRetry: () => void;
	/** When the data on screen was answered, in epoch ms; 0 or absent when unknown. */
	updatedAt?: number;
	/** True while the retry runs: the button says so instead of staying pressable. */
	retrying?: boolean;
	/** The `data-slot` that names the region's notice, for specs and styles. */
	slot: string;
	className?: string;
}) {
	const t = useTranslations("shell.list");
	const dateLocale = dateLocaleFor(useLocale());
	return (
		<div
			data-slot={slot}
			role="status"
			className={cn(
				"flex flex-wrap items-center justify-between gap-2 text-ui-sm text-text-secondary",
				className,
			)}
		>
			<span className="flex items-center gap-2">
				<CircleAlert className="size-3.5 shrink-0" aria-hidden />
				{updatedAt
					? t("staleRefreshAt", { time: formatDate(updatedAt, "time", undefined, dateLocale) })
					: t("staleRefresh")}
			</span>
			<Button variant="ghost" size="xs" pending={retrying} onClick={onRetry}>
				{t("tryAgain")}
			</Button>
		</div>
	);
}
