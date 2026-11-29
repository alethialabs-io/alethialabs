// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the shell's gift notice (#8004), verbatim from the signed-off design (gift-design
// SPEC §4), in one place so a copy change is one diff.

import { formatDate } from "@repo/format";

/** A date on a banner: day, month and year, pinned to UTC so server and browser agree. */
export function noticeDay(iso: string): string {
	return formatDate(iso, "date", "UTC");
}

/** Every sentence the notice says. */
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
		"Your own runners still plan and tear down. New deploys on them follow Hobby's limits.",
	],
	dismiss: "Dismiss",
	readOnlyTitle: "Read-only on Hobby",
	readOnlyMember: (org: string) => `You can view ${org}, but changes are paused until an owner restores Pro.`,
	// The owner's per-page strips (#8089, prototype e-ro-runners, e-ro-owner, e-ro-members).
	// What the claim path allows (programmables.sql, lapsed_claim_verdict, #8143): teardown and plans
	// always; new deploys at Hobby's limits for the wind-down window, then paused on the org's own runners.
	readOnlyRunners: "Your runners still plan and tear down. New deploys are paused until you restore Pro.",
	readOnlyRunnersWindDown: (date: string) =>
		`Your runners still plan and tear down, and take new deploys within Hobby's limits until ${date}. After that, new deploys are paused until you restore Pro.`,
	readOnlyAlerts: "Alert policies are part of Pro. Your settings are kept and come back when you restore Pro.",
	readOnlyMembers: (org: string) =>
		`Hobby is for one person. Members other than you can view ${org} but can't change anything until you restore Pro.`,
	accessFull: "Full access",
	accessViewOnly: "View only",
} as const;
