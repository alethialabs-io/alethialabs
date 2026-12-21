// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Every sentence of the License page, the Check a license sheet, the license notice bar and the
// self-managed upsell (EDN-E4, #6939), from the 24 artboards the maintainer signed off on
// 2026-12-06. The sentences live in the `settings.license` message catalogue (en and bg); this
// module turns them into the one object the License surfaces read, so a copy change is still one
// diff per language.
//
// Two rules the sign-off fixed, stated so nobody "improves" them away:
//   · every refusal is ONE sentence, {@link LICENSE.unusable}, whatever the cause. The cause goes to
//     the instance log only. No sentence here names what about a license was wrong;
//   · "license", the US spelling, everywhere in the UI (Q10).

import { type DateLocale, formatDate } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { dateLocaleFor } from "@/i18n/locales";
import type { InstanceCapability } from "@/types/edition.types";

/** Where a self-managed instance writes to Alethia Labs' sales team (Q7): a mailto, never a form. */
export const SALES_EMAIL = "sales@alethialabs.io";

/** Where a self-managed instance writes to Alethia Labs' support (A5, A6). */
export const SUPPORT_EMAIL = "support@alethialabs.io";

/** The environment variable a license is installed in. */
export const LICENSE_ENV = "ALETHIA_LICENSE_KEY";

/** This instance's docs pages the License page links to. Relative: served by this instance. */
export const LICENSE_DOCS = {
	howLicensingWorks: "/docs/self-host/manage-the-license",
	howToSwitch: "/docs/self-host/enterprise-setup",
} as const;

/** A license date: day, month and year, pinned to UTC so server and browser agree. */
export function licenseDay(iso: string, locale?: DateLocale): string {
	return formatDate(iso, "date", "UTC", locale);
}

/** Milliseconds in a day. */
const DAY_MS = 86_400_000;

/** Whole days from `now` to `iso`, rounded up for a future instant; negative for a past one. */
export function daysUntil(iso: string, now: Date): number {
	const diff = Date.parse(iso) - now.getTime();
	return diff >= 0 ? Math.ceil(diff / DAY_MS) : -Math.ceil(-diff / DAY_MS);
}

/** Every capability a license can unlock. A record, so a new capability fails to compile until it is listed. */
const KNOWN_CAPABILITIES: Record<InstanceCapability, true> = {
	organizations: true,
	teams: true,
	customRoles: true,
	sso: true,
	activityExport: true,
	alerting: true,
	advancedAlerting: true,
	byoRunners: true,
	managedPools: true,
	agentPolicy: true,
	enforcedSso: true,
	requireSecondFactor: true,
	sessionPolicy: true,
	groupMapping: true,
	scim: true,
	auditStream: true,
};

/** Whether a string the server sent names a capability this console knows. */
export function isCapability(name: string): name is InstanceCapability {
	return Object.prototype.hasOwnProperty.call(KNOWN_CAPABILITIES, name);
}

/** The `settings.license` translator the copy is built from. */
export type LicenseT = ReturnType<typeof useTranslations<"settings.license">>;

/** Every sentence the License surfaces say, in the interface language, with its dates in that language too. */
export function licenseCopy(t: LicenseT, locale: DateLocale) {
	const day = (iso: string) => licenseDay(iso, locale);
	const featureCount = (n: number) => t("featureCount", { count: n });
	return {
		day,
		/** "12 Jan 2027 · in 18 days" — the date and how far it is from now. */
		dateWithDistance: (iso: string, now: Date) => {
			const n = daysUntil(iso, now);
			const distance = n === 0 ? t("today") : n > 0 ? t("inDays", { count: n }) : t("daysAgo", { count: -n });
			return `${day(iso)} · ${distance}`;
		},
		capability: (c: InstanceCapability) => t(`capabilities.${c}`),
		featureCount,
		/** "the same as now" / "+3 features" / "−2 features" (B2). */
		featureDelta: (delta: number) =>
			delta === 0 ? t("sameAsNow") : `${delta > 0 ? "+" : "−"}${featureCount(Math.abs(delta))}`,

		description: t("description"),
		buildEnterprise: t("buildEnterprise"),
		buildCommunity: t("buildCommunity"),
		check: t("check"),

		statusHeading: t("statusHeading"),
		status: t("status"),
		licensedTo: t("licensedTo"),
		tier: t("tier"),
		expires: t("expires"),
		ended: t("ended"),
		gracePeriod: t("gracePeriod"),
		graceEnds: t("graceEnds"),
		unlocks: t("unlocks"),
		wasUnlocking: t("wasUnlocking"),
		graceAfterEnd: (n: number) => t("graceAfterEnd", { count: n }),
		graceUntil: (date: string) => t("graceUntil", { date }),
		noEnd: t("noEnd"),
		graceEndedOn: (date: string) => t("graceEndedOn", { date }),
		unlocksNothingInvalid: t("unlocksNothingInvalid"),
		unlocksNothingUnknown: t("unlocksNothingUnknown"),
		unlocksNothingExpired: t("unlocksNothingExpired"),

		badge: {
			active: t("badge.active"),
			expiring: t("badge.expiring"),
			grace: t("badge.grace"),
			expired: t("badge.expired"),
			invalid: t("badge.invalid"),
			unknown: t("badge.unknown"),
			none: t("badge.none"),
		},

		expiringCallout: (date: string) => t("expiringCallout", { date }),
		graceCallout: (ended: string, until: string) => t("graceCallout", { ended, until }),
		expiredCallout: t("expiredCallout"),
		invalidCallout: t("invalidCallout"),
		unknownCallout: t("unknownCallout"),
		emailSales: t("emailTo", { email: SALES_EMAIL }),
		emailSupport: t("emailTo", { email: SUPPORT_EMAIL }),
		contactSupport: t("contactSupport"),

		noneTitle: t("noneTitle"),
		noneBody: t("noneBody"),

		communityTitle: t("communityTitle"),
		communityBody: t("communityBody"),
		howToSwitch: t("howToSwitch"),

		installHeading: t("installHeading"),
		installStep1: t("installStep1"),
		installStep2: t("installStep2"),
		installStep3: t("installStep3"),
		sendsNothing: t("sendsNothing"),
		howLicensingWorks: t("howLicensingWorks"),

		askOrgOwner: (org: string) => t("askOrgOwner", { org }),
		askInstanceAdmin: (emails: string) => t("askInstanceAdmin", { emails }),
		askNobody: t("askNobody"),

		endsHeading: t("endsHeading"),
		endsBody1: (n: number) => t("endsBody1", { count: n }),
		endsBody2: t("endsBody2"),

		readFailedTitle: t("readFailedTitle"),
		readFailedBody: t("readFailedBody"),

		sheetTitle: t("sheetTitle"),
		sheetDescription: t("sheetDescription"),
		field: t("field"),
		placeholder: t("placeholder"),
		fieldHint: t("fieldHint"),
		required: t("required"),
		cancel: t("cancel"),
		submit: t("submit"),
		checking: t("checking"),
		checkAnother: t("checkAnother"),
		done: t("done"),
		tryAgain: t("tryAgain"),
		valid: t("valid"),
		replaces: t("replaces"),
		replacesLicenseEnding: (date: string) => t("replacesLicenseEnding", { date }),
		replacesLicenseNoEnd: t("replacesLicenseNoEnd"),
		installIt: t("installIt"),
		installItBody: t("installItBody"),
		composeHint: t("composeHint"),
		notALicense: t("notALicense"),
		unusable: t("unusable"),
		alreadyExpired: t("alreadyExpired"),
		alreadyExpiredBody: t("alreadyExpiredBody"),
		alreadyInstalled: t("alreadyInstalled"),
		alreadyInstalledBody: t("alreadyInstalledBody"),
		checkFailed: t("checkFailed"),

		noticeExpiring: (n: number) => t("noticeExpiring", { count: n }),
		noticeGrace: (n: number) => t("noticeGrace", { count: n }),
		noticeExpired: (date: string) => t("noticeExpired", { date }),
		viewLicense: t("viewLicense"),
		dismiss: t("dismiss"),
	};
}

/** The License surfaces' copy object. */
export type LicenseCopy = ReturnType<typeof licenseCopy>;

/** The License surfaces' copy in the viewer's language — what every License component reads. */
export function useLicenseCopy(): LicenseCopy {
	const t = useTranslations("settings.license");
	const locale = dateLocaleFor(useLocale());
	return useMemo(() => licenseCopy(t, locale), [t, locale]);
}

/**
 * The sentences the self-managed upsell (components/settings/upgrade/) borrows. That surface is
 * translated by its own lane; until it reads `settings.license`, these stay English constants.
 */
export const LICENSE = {
	viewLicense: "View license",
	requiresLicense: "Requires an Enterprise license.",
	notInLicense: "Not included in this instance's license.",
} as const;
