"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The license notice bar (#6939, artboards A2–A4 and C4): drawn in the Enterprise notice's slot,
// with its two weights and its 7-day per-browser dismissal (components/enterprise/enterprise-notice-bar.tsx).
// What to show is decided on the server (lib/license/notice.ts) for license holders only (Q4).

import { X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { Bar, BarLink, recordDismissal, subscribeNever, wasDismissed } from "@/components/enterprise/enterprise-notice-bar";
import type { LicenseNotice } from "@/lib/license/notice";
import { globalHref } from "@/lib/routing";
import { Button } from "@repo/ui/button";
import { useLicenseCopy } from "./license-copy";

/** The storage key a dismissal is kept under: one per end date, so a renewal's notice shows again. */
function dismissKey(notice: LicenseNotice): string | null {
	return notice.kind === "expiring" && !notice.strong ? `alethia:license-notice:expiring:${notice.endsAt}` : null;
}

/** The license notice for this instance, or nothing. */
export function LicenseNoticeBar({ notice, orgSlug }: { notice: LicenseNotice; orgSlug: string }) {
	const LICENSE = useLicenseCopy();
	const [dismissedNow, setDismissedNow] = useState(false);
	const key = dismissKey(notice);
	// Read after hydration: the server cannot see this browser's storage, so both render the bar.
	const dismissedBefore = useSyncExternalStore(subscribeNever, () => (key ? wasDismissed(key) : false), () => false);
	if (dismissedNow || dismissedBefore) return null;

	const strong = notice.kind === "grace" || (notice.kind === "expiring" && notice.strong);
	const view = (
		<BarLink href={globalHref(orgSlug, "settings/license")} ink={strong}>
			{LICENSE.viewLicense}
		</BarLink>
	);
	const title =
		notice.kind === "expiring"
			? LICENSE.noticeExpiring(notice.daysLeft)
			: notice.kind === "grace"
				? LICENSE.noticeGrace(notice.daysLeft)
				: LICENSE.noticeExpired(LICENSE.day(notice.graceEndedAt));
	return (
		<Bar
			ink={strong}
			title={title}
			actions={
				<>
					{view}
					{key ? (
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={LICENSE.dismiss}
							onClick={() => {
								recordDismissal(key);
								setDismissedNow(true);
							}}
						>
							<X aria-hidden />
						</Button>
					) : null}
				</>
			}
		>
			{null}
		</Bar>
	);
}
