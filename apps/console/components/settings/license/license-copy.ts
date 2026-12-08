// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Every sentence of the License page, the Check a license sheet, the license notice bar and the
// self-managed upsell (EDN-E4, #6939), from the 24 artboards the maintainer signed off on
// 2026-12-06. One place, so a copy change is one diff.
//
// Two rules the sign-off fixed, stated so nobody "improves" them away:
//   · every refusal is ONE sentence, {@link LICENSE.unusable}, whatever the cause. The cause goes to
//     the instance log only. No sentence here names what about a license was wrong;
//   · "license", the US spelling, everywhere in the UI (Q10).

import { formatDate } from "@repo/format";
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
export function licenseDay(iso: string): string {
	return formatDate(iso, "date", "UTC");
}

/** "1 day" / "18 days". */
function days(n: number): string {
	return `${n} ${n === 1 ? "day" : "days"}`;
}

/** Milliseconds in a day. */
const DAY_MS = 86_400_000;

/** Whole days from `now` to `iso`, rounded up for a future instant; negative for a past one. */
export function daysUntil(iso: string, now: Date): number {
	const diff = Date.parse(iso) - now.getTime();
	return diff >= 0 ? Math.ceil(diff / DAY_MS) : -Math.ceil(-diff / DAY_MS);
}

/** "in 360 days" / "4 days ago" / "today", counted in whole days as the artboards do. */
function dayDistance(iso: string, now: Date): string {
	const n = daysUntil(iso, now);
	if (n === 0) return "today";
	return n > 0 ? `in ${days(n)}` : `${days(-n)} ago`;
}

/** "1 Dec 2027 · in 360 days": the date and how far it is from `now`. */
export function dateWithDistance(iso: string, now: Date): string {
	return `${licenseDay(iso)} · ${dayDistance(iso, now)}`;
}

/** What each capability is called on screen, in the order `instanceCapabilities()` lists them. */
export const CAPABILITY_LABELS: Record<InstanceCapability, string> = {
	organizations: "Organizations",
	teams: "Teams",
	customRoles: "Custom roles",
	sso: "Single sign-on",
	activityExport: "Activity export",
	alerting: "Alerting",
	advancedAlerting: "Advanced alerting",
	byoRunners: "Your own runners",
	managedPools: "Managed pools",
	agentPolicy: "Agent policy",
	enforcedSso: "Enforced SSO",
	requireSecondFactor: "Second factor",
	sessionPolicy: "Session policy",
	groupMapping: "Group mapping",
	scim: "SCIM",
	auditStream: "Audit streaming",
};

/** Whether a name is a capability this build knows. */
export function isCapability(name: string): name is InstanceCapability {
	return Object.prototype.hasOwnProperty.call(CAPABILITY_LABELS, name);
}

/** "16 features" / "1 feature". */
export function featureCount(n: number): string {
	return `${n} ${n === 1 ? "feature" : "features"}`;
}

/** "the same as now" / "+3 features" / "−2 features" (B2). */
export function featureDelta(delta: number): string {
	if (delta === 0) return "the same as now";
	return `${delta > 0 ? "+" : "−"}${featureCount(Math.abs(delta))}`;
}

/** Every sentence the License surfaces say. */
export const LICENSE = {
	// The toolbar (A1).
	description: "The Enterprise license for this instance. It applies to every organization on it.",
	buildEnterprise: "Self-managed · Enterprise build",
	buildCommunity: "Self-managed · Community build",
	check: "Check a license…",

	// The status card (A1–A6).
	statusHeading: "Status",
	status: "Status",
	licensedTo: "Licensed to",
	tier: "Tier",
	expires: "Expires",
	ended: "Ended",
	gracePeriod: "Grace period",
	graceEnds: "Grace ends",
	unlocks: "Unlocks",
	wasUnlocking: "Was unlocking",
	graceAfterEnd: (n: number) => `${days(n)} after the end date`,
	graceUntil: (date: string) => `Until ${date} if it is not replaced`,
	noEnd: "No end date",
	graceEndedOn: (date: string) => `grace ended ${date}`,
	unlocksNothingInvalid: "Nothing. Enterprise features are off.",
	unlocksNothingUnknown: "Nothing until the status can be read.",
	unlocksNothingExpired: "Nothing until a new license is installed.",

	// The state badges.
	badge: {
		active: "Active",
		expiring: "Expires soon",
		grace: "Ended · grace period",
		expired: "Expired",
		invalid: "Not valid",
		unknown: "Unknown",
		none: "No license",
	},

	// The callouts above the card.
	expiringCallout: (date: string) => `This license ends on ${date}. Ask Alethia Labs for a renewal, then install it below.`,
	graceCallout: (ended: string, until: string) =>
		`The license ended on ${ended}. Everything keeps working until ${until}. After that, Enterprise settings become read-only until a new license is installed.`,
	expiredCallout:
		"The license has expired. Teams, roles, access grants and SSO still work, but can't be changed. Install a new license to change them again.",
	invalidCallout:
		"The installed license can't be used on this instance. Enterprise features are off. Ask Alethia Labs for a new license, then install it below.",
	unknownCallout:
		"Alethia couldn't read the license status for this instance, so Enterprise features are off. Restart the console. If this stays, the console log has the details.",
	emailSales: `Email ${SALES_EMAIL}`,
	emailSupport: `Email ${SUPPORT_EMAIL}`,
	contactSupport: "Contact support",

	// No license, Enterprise build (A7).
	noneTitle: "No license installed",
	noneBody:
		"This instance runs the Enterprise build. Install a license to turn on teams, custom roles, single sign-on and the other Enterprise features for every organization here.",

	// Community build (A8).
	communityTitle: "This is the Community build",
	communityBody: "Enterprise features need the Enterprise image and a license. Your data stays where it is when you switch.",
	howToSwitch: "How to switch",

	// Install or replace (A1).
	installHeading: "Install or replace",
	installStep1: "Check the license here first. Nothing is saved.",
	installStep2: "Set it in the instance environment:",
	installStep3: "Restart the console. This page shows the new license once it is running.",
	sendsNothing: "Checking a license sends nothing to Alethia Labs.",
	howLicensingWorks: "How licensing works",

	// Who to ask (A11).
	askOrgOwner: (org: string) => `Only someone who runs this instance can install a license. Ask an owner of ${org}.`,
	askInstanceAdmin: (emails: string) =>
		`Only someone who runs this instance can install a license. Ask an instance admin: ${emails}.`,
	askNobody:
		"Only an instance admin can install a license, and this instance names none. Whoever runs it sets ALETHIA_INSTANCE_ADMINS to the admins' emails.",

	// When a license ends.
	endsHeading: "When a license ends",
	endsBody1: (n: number) => `Nothing is deleted. For ${days(n)} after the end date everything keeps working.`,
	endsBody2:
		"After that, teams, roles, access grants and SSO keep working as they are, but they can't be changed until a new license is installed. Owners can always sign in with an email code.",

	// The page read failed (E2).
	readFailedTitle: "Couldn't load the license",
	readFailedBody: "Something went wrong reading the license status. Enterprise features are not affected by this page.",

	// Check a license (B1–B3).
	sheetTitle: "Check a license",
	sheetDescription: "Paste the license you received. It is checked on this instance and not saved.",
	field: "License",
	placeholder: "Paste the license text",
	fieldHint: "It is one long line of text.",
	required: "Paste the license text.",
	cancel: "Cancel",
	submit: "Check",
	checking: "Checking…",
	checkAnother: "Check another",
	done: "Done",
	tryAgain: "Try again",
	valid: "Valid for this instance",
	replaces: "Replaces",
	replacesLicenseEnding: (date: string) => `The license ending ${date}`,
	replacesLicenseNoEnd: "The license installed now",
	installIt: "Install it",
	installItBody: "Set this in the instance environment, then restart the console.",
	composeHint: "Docker Compose: in .env beside the compose file, then docker compose up -d.",
	notALicense: "This isn't a license. Paste the whole text you received.",
	unusable: "This license can't be used on this instance. Ask Alethia Labs for a new one.",
	alreadyExpired: "Already expired",
	alreadyExpiredBody: "Installing it would not turn anything on. Use the renewal you were sent.",
	alreadyInstalled: "Already installed",
	alreadyInstalledBody: "This is the license the instance is running now. Nothing to do.",
	checkFailed: "Couldn't check the license. Try again.",

	// The notice bar (A2–A4, C4): license holders only (Q4).
	noticeExpiring: (n: number) => `The Enterprise license for this instance ends in ${days(n)}.`,
	noticeGrace: (n: number) => `The Enterprise license ended. Enterprise settings become read-only in ${days(n)}.`,
	noticeExpired: (date: string) => `The Enterprise license expired on ${date}. Enterprise settings are read-only.`,
	viewLicense: "View license",
	dismiss: "Dismiss",

	// The upsell on a self-managed instance (C2, C3, C5, C6).
	requiresLicense: "Requires an Enterprise license.",
	notInLicense: "Not included in this instance's license.",
} as const;
