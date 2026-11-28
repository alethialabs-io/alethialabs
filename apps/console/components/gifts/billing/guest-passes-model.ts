// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The guest-pass section's rows and words (#8004, gift-design SPEC §3.1). Pure, so the rows a
// month's allowance and passes make can be tested without a page.

import { formatDate } from "@repo/format";
import type { GuestPassAllowance, IssuePassResult, RevokePassResult, SenderPassView } from "@/lib/gifts/guest-passes";
import { GUEST_PASSES_PER_MONTH } from "@/lib/gifts/constants";
import type { EmailPassResult } from "@/app/server/actions/guest-pass-email";

/** A date in the section: day, month and year, pinned to UTC so server and browser agree. */
export function passDay(iso: string): string {
	return formatDate(iso, "date", "UTC");
}

/** The first day of the month after `month` (`YYYY-MM`), as the footer says it. */
export function nextMonthStart(month: string): string {
	const [y, m] = month.split("-").map(Number);
	if (!y || !m) return "the 1st of next month";
	return passDay(new Date(Date.UTC(y, m, 1)).toISOString());
}

/** One row of the section: a pass given this month, or one still to give. */
export type PassRow =
	| { kind: "unused"; id: string; n: number; passId: null; detail: null }
	| { kind: "sent" | "redeemed" | "expired"; id: string; n: number; passId: string; detail: string };

/**
 * This month's rows: every pass given from this month's allowance and not cancelled, oldest first,
 * then one row for each pass still to give. While a payment is due the allowance reads as none, so
 * the plan's own allowance is used to draw the rows that are paused.
 */
export function passRows(allowance: GuestPassAllowance, passes: readonly SenderPassView[], pastDue: boolean): PassRow[] {
	const given = passes
		.filter((p) => p.allowanceMonth === allowance.month && p.state !== "revoked")
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	const rows: PassRow[] = given.map((p, i) => {
		const n = i + 1;
		if (p.state === "redeemed") {
			return { kind: "redeemed", id: p.id, n, passId: p.id, detail: `redeemed ${passDay(p.redeemedAt ?? p.createdAt)}` };
		}
		if (p.state === "expired") return { kind: "expired", id: p.id, n, passId: p.id, detail: `expired ${passDay(p.expiresAt)}` };
		return { kind: "sent", id: p.id, n, passId: p.id, detail: `sent ${passDay(p.createdAt)} · works until ${passDay(p.expiresAt)}` };
	});
	const total = pastDue && !allowance.eligible ? (GUEST_PASSES_PER_MONTH[allowance.plan] ?? 0) : allowance.allowance;
	for (let i = rows.length; i < total; i++) rows.push({ kind: "unused", id: `unused-${i}`, n: i + 1, passId: null, detail: null });
	return rows;
}

/** Every reason a guest-pass write can be refused. */
type PassRefusal =
	| Extract<IssuePassResult, { ok: false }>["reason"]
	| Extract<RevokePassResult, { ok: false }>["reason"]
	| Extract<EmailPassResult, { ok: false }>["reason"];

/** The sentence for a refused guest-pass write. */
export function refusalSentence(reason: PassRefusal): string {
	switch (reason) {
		case "not_paying":
			return "Guest passes come with a paid plan, and this organization isn't paying for one right now.";
		case "allowance_used":
			return "You've given every pass this month.";
		case "rate_limited":
			return "That's a lot of passes in the last hour. Try again later.";
		case "send_failed":
			return "Couldn't send the email. The pass wasn't used up. Try again.";
		case "invalid_input":
			return "Check the email address and try again.";
		case "not_found":
			return "That pass isn't there any more.";
		case "already_redeemed":
			return "That pass was already redeemed, so it can't be cancelled.";
		case "already_revoked":
			return "That pass was already cancelled.";
		case "expired":
			return "That pass has expired, so there's nothing to cancel.";
	}
}

/** Every sentence the section says. */
export const PASSES = {
	title: "Guest passes",
	description:
		"Give someone new 14 days of Pro. Pro gets 3 passes a month; Enterprise gets 10. Passes you don't use are gone at the end of the month.",
	colPass: "Pass",
	colStatus: "Status",
	colDetail: "Details",
	colActions: "Actions",
	passLabel: (n: number) => `PASS ${n}`,
	unused: "Unused",
	sent: "Sent",
	redeemed: "Redeemed",
	expired: "Expired",
	copyLink: "Copy link",
	emailIt: "Email it",
	cancel: "Cancel",
	/**
	 * The row's Cancel button's accessible name: the visible "Cancel" plus the pass it cancels, so a
	 * screen reader on a table of passes hears which one, and it cannot be read as the plan's "Cancel plan".
	 */
	cancelRowLabel: (n: number) => `Cancel pass ${n}`,
	copied: (until: string) => `Link copied. It works for one new person until ${until}.`,
	manualTitle: "Copy this guest pass link",
	manualBody: (until: string) =>
		`Your browser didn't let Alethia copy it. The link works for one new person until ${until}, and this is the only time it is shown.`,
	newPasses: (month: string) => `New passes on ${nextMonthStart(month)}.`,
	allGiven: (month: string) => `You've given every pass this month. New passes on ${nextMonthStart(month)}.`,
	paused: "Guest passes are paused while a payment is due.",
	emptyTitle: "Guest passes come with Pro and Enterprise",
	emptyBody: "Paying organizations can give 14 days of Pro to people who are new to Alethia.",
	upgrade: "Upgrade to Pro",
	loadFailed: "Couldn't load this organization's guest passes. Reload the page to try again.",
	failed: "Couldn't reach Alethia. Nothing changed. Try again.",
	emailTitle: "Email a guest pass",
	emailBody: "They get 14 days of Pro if they're new to Alethia.",
	emailLabel: "Email address",
	emailInvalid: "Enter an email address, like ana@example.com.",
	noteLabel: "Note",
	notePlaceholder: "Optional — a line from you",
	noteTooLong: "Keep the note under 500 characters.",
	emailCancel: "Cancel",
	emailSend: "Send pass",
	emailSent: (email: string) => `Guest pass sent to ${email}.`,
	cancelTitle: "Cancel this pass?",
	cancelBody: "The link stops working and the pass is free to give again.",
	cancelConfirm: "Cancel pass",
	cancelPending: "Cancelling…",
	cancelled: "Pass cancelled.",
} as const;
