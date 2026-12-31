// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { SectionHeading } from "@repo/ui/section-heading";
import { useTranslations } from "next-intl";
import { ActivityFeedSkeleton } from "@/components/settings/activity/activity-skeleton";
import { AuditStreamSkeleton } from "@/components/settings/audit-stream/audit-stream-skeleton";

/**
 * Instant skeleton for the settings/activity route, in the page's own shape (#6129, B2): the
 * Streaming section's heading and two row placeholders (#8655), then the real "Events" heading the
 * page draws between the two halves (2026-12-31 design, Δ6 — the page used to grow by that line
 * when it loaded), then the filter bar (search, Member, Project, the one range control, Event type,
 * and Export on the right) and the day-grouped rows — not a table, which this page never draws.
 */
export default function ActivityLoading() {
	const t = useTranslations("settings.page");
	return (
		<>
			<div className="mb-8">
				<AuditStreamSkeleton />
			</div>
			<SectionHeading title={t("events")} className="mb-3" />
			<ActivityFeedSkeleton facets={3} />
		</>
	);
}
