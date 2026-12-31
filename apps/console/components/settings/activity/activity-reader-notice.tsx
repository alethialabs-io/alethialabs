"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one sentence a reader of the Activity log sees in place of the Streaming section and the
// Export button she cannot use (2026-12-31 design, Δ4): "You can read the activity log. Dana Okoye
// and Rafael Costa can export it and manage streaming." The page renders it only for a viewer who
// can neither export nor manage streaming, on a plan that has both. The names are the member list's
// owners and admins (`activityStewards`, which says exactly what that list can and cannot see); the
// list is prefetched with the feed, so the sentence paints with the page.

import { Notice } from "@repo/ui/notice";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { dateLocaleFor } from "@/i18n/locales";
import { useMembersQuery } from "@/lib/query/use-activity-query";
import { activityStewards } from "./activity-stewards";

/** The reader's notice: what she can do, and whom to ask for the rest. */
export function ActivityReaderNotice() {
	const t = useTranslations("settings.activity");
	const locale = dateLocaleFor(useLocale());
	const { data: members = [] } = useMembersQuery();
	const { names, more } = activityStewards(members);
	const strong = (chunks: ReactNode) => <strong className="font-semibold text-text-primary">{chunks}</strong>;

	return (
		<Notice className="mb-8">
			{names.length === 0
				? t.rich("readerNoticeAsk", { strong })
				: t.rich("readerNotice", {
						strong,
						count: names.length + more,
						names: new Intl.ListFormat(locale, { type: "conjunction" }).format(
							more > 0 ? [...names, t("readerNoticeMore", { count: more })] : names,
						),
					})}
		</Notice>
	);
}
