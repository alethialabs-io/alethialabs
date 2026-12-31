// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the shell's gift notice (#8004), verbatim from the signed-off design (gift-design
// SPEC §4). They live in the `gifts.notice` message catalogue (en and bg); `useNoticeCopy` reads
// them in the viewer's language.

import { type DateLocale, formatDate } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { dateLocaleFor } from "@/i18n/locales";

/** A date on a banner: day, month and year, pinned to UTC so server and browser agree. */
export function noticeDay(iso: string, locale?: DateLocale): string {
	return formatDate(iso, "date", "UTC", locale);
}

/** The `gifts.notice` translator the copy is built from. */
export type NoticeT = ReturnType<typeof useTranslations<"gifts.notice">>;

/** Every sentence the notice says, in the interface language, with its dates in that language too. */
export function noticeCopy(t: NoticeT, locale: DateLocale) {
	return {
		day: (iso: string) => noticeDay(iso, locale),
		endsOn: (date: string) => t("endsOn", { date }),
		endsOnBody: (org: string) => t("endsOnBody", { org }),
		endsTomorrow: t("endsTomorrow"),
		endsTomorrowBody: (org: string) => t("endsTomorrowBody", { org }),
		keepPro: t("keepPro"),
		askOwner: t("askOwner"),
		endedTitle: (org: string) => t("endedTitle", { org }),
		endedBody: t("endedBody"),
		restorePro: t("restorePro"),
		whatsReadOnly: t("whatsReadOnly"),
		readOnlyItems: [t("readOnlyItems.members"), t("readOnlyItems.alerts"), t("readOnlyItems.runners")],
		dismiss: t("dismiss"),
		readOnlyTitle: t("readOnlyTitle"),
		readOnlyMember: (org: string) => t("readOnlyMember", { org }),
		readOnlyRunners: t("readOnlyRunners"),
		readOnlyRunnersWindDown: (date: string) => t("readOnlyRunnersWindDown", { date }),
		readOnlyAlerts: t("readOnlyAlerts"),
		readOnlyMembers: (org: string) => t("readOnlyMembers", { org }),
		accessFull: t("accessFull"),
		accessViewOnly: t("accessViewOnly"),
	};
}

/** The notice's copy object. */
export type NoticeCopy = ReturnType<typeof noticeCopy>;

/** The notice's copy in the viewer's language. */
export function useNoticeCopy(): NoticeCopy {
	const t = useTranslations("gifts.notice");
	const locale = dateLocaleFor(useLocale());
	return useMemo(() => noticeCopy(t, locale), [t, locale]);
}

/**
 * The same sentences as fixed English constants, for the surfaces outside the organization-settings
 * area that still read them directly (runners, alerts, the manage gate). Each is byte-identical to
 * the `gifts.notice` English message; drop this once those surfaces read `useNoticeCopy`.
 */
export const NOTICE = {
	endsOn: (date: string) => `Pro ends on ${date}`,
	endsOnBody: (org: string) => `then ${org} moves to Hobby.`,
	endsTomorrow: "Pro ends tomorrow",
	endsTomorrowBody: (org: string) => `${org} moves to Hobby and anything over Hobby's limits becomes read-only.`,
	keepPro: "Keep Pro",
	askOwner: "Ask an owner to keep Pro",
	endedTitle: (org: string) => `${org} is on Hobby now.`,
	endedBody: "Nothing was deleted; some things are read-only.",
	restorePro: "Restore Pro",
	whatsReadOnly: "What's read-only",
	readOnlyItems: [
		"Members other than the owner can view everything but can't change anything.",
		"Alert policies and other Pro settings are kept, view-only, and come back when you restore Pro.",
		"Your own runners still plan and tear down, unless Alethia pauses them during a security incident. New deploys on them follow Hobby's limits.",
	],
	dismiss: "Dismiss",
	readOnlyTitle: "Read-only on Hobby",
	readOnlyMember: (org: string) => `You can view ${org}, but changes are paused until an owner restores Pro.`,
	// The owner's per-page strips (#8089, prototype e-ro-runners, e-ro-owner, e-ro-members).
	// What the claim path allows (programmables.sql, lapsed_claim_verdict, #8143): teardown and plans
	// always; new deploys at Hobby's limits for the wind-down window, then paused on the org's own runners.
	// The one exception, a staff incident switch-off of bring-your-own runners, holds teardown too; these
	// strips are on the runners page, which shows the incident notice instead while one is in force.
	readOnlyRunners: "Your runners still plan and tear down. New deploys are paused until you restore Pro.",
	readOnlyRunnersWindDown: (date: string) =>
		`Your runners still plan and tear down, and take new deploys within Hobby's limits until ${date}. After that, new deploys are paused until you restore Pro.`,
	readOnlyAlerts: "Alert policies are part of Pro. Your settings are kept and come back when you restore Pro.",
	readOnlyMembers: (org: string) =>
		`Hobby is for one person. Members other than you can view ${org} but can't change anything until you restore Pro.`,
	accessFull: "Full access",
	accessViewOnly: "View only",
} as const;
