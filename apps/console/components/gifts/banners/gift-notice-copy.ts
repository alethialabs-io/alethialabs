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
	/**
	 * Why "Keep Pro" cannot be pressed yet. Checkout refuses an organization whose Pro is held by a
	 * gift (app/server/actions/checkout.ts), so keeping it before the end has no server path yet;
	 * after the end, "Restore Pro" is the ordinary upgrade.
	 */
	keepUnavailable: (date: string) =>
		`Adding a payment method before the gift ends isn't available yet. On ${date}, Restore Pro is one step from billing, and nothing is deleted in between.`,
	endedTitle: (org: string) => `${org} is on Hobby now.`,
	endedBody: "Nothing was deleted; some things are read-only.",
	restorePro: "Restore Pro",
	whatsReadOnly: "What's read-only",
	readOnlyItems: [
		"Members other than the owner can view everything but can't change anything.",
		"Alert policies and other Pro settings are kept, view-only, and come back when you restore Pro.",
		"Your own runners finish the jobs already running and take no new ones beyond Hobby's limits.",
	],
	dismiss: "Dismiss",
	readOnlyTitle: "Read-only on Hobby",
	readOnlyMember: (org: string) => `You can view ${org}, but changes are paused until an owner restores Pro.`,
} as const;
