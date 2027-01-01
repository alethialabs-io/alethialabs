// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The guest-pass section's rows and words (#8004, gift-design SPEC §3.1; reshaped by the
// org-settings design of 2026-12-31, billing Δ10). Pure, so the rows a month's allowance and
// passes make can be tested without a page.

import { formatDate } from "@repo/format";
import type { GuestPassAllowance, IssuePassResult, RevokePassResult, SenderPassView } from "@/lib/gifts/guest-passes";
import { CODE_TTL_DAYS, DAY_MS, GUEST_PASS_DAYS } from "@/lib/gifts/constants";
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

/** One row of the section: a pass given this month (Δ10 — the passes still to give are a count, not rows). */
export interface GivenPassRow {
	kind: "sent" | "redeemed" | "expired";
	id: string;
	/** The pass's id, which Cancel pass sends. */
	passId: string;
	/** The day it was given. */
	given: string;
	/** One detail: until when the link works, until when Pro runs, or when the link expired. */
	detail: string;
}

/**
 * This month's given passes (org-settings design 2026-12-31, billing Δ10): every pass given from
 * this month's allowance and not cancelled, oldest first. The passes still to give are said once, in
 * {@link passesLeftLine}, not drawn as rows of "Unused".
 *
 * The recipient is not a column: the server does not keep it for the sender.
 */
export function givenPassRows(allowance: GuestPassAllowance, passes: readonly SenderPassView[]): GivenPassRow[] {
	return passes
		.filter((p) => p.allowanceMonth === allowance.month && p.state !== "revoked")
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.map((p): GivenPassRow => {
			const given = passDay(p.createdAt);
			if (p.state === "redeemed") {
				const redeemed = Date.parse(p.redeemedAt ?? p.createdAt);
				const proUntil = new Date(redeemed + GUEST_PASS_DAYS * DAY_MS).toISOString();
				return { kind: "redeemed", id: p.id, passId: p.id, given, detail: PASSES.proUntil(passDay(proUntil)) };
			}
			if (p.state === "expired") {
				return { kind: "expired", id: p.id, passId: p.id, given, detail: PASSES.expiredOn(passDay(p.expiresAt)) };
			}
			return { kind: "sent", id: p.id, passId: p.id, given, detail: PASSES.worksUntil(passDay(p.expiresAt)) };
		});
}

/**
 * The section's one line (Δ10): how many passes are left this month and when new ones come. While a
 * payment is due the allowance reads as none, so the line says the passes are paused instead.
 */
export function passesLeftLine(allowance: GuestPassAllowance, pastDue: boolean): string {
	if (pastDue && !allowance.eligible) return PASSES.paused;
	return PASSES.left(allowance.remaining, allowance.allowance, nextMonthStart(allowance.month));
}

/** The day a pass given at `now` stops working, as the Give a pass dialog says it (the server's `passExpiry`). */
export function linkWorksUntil(now: Date): string {
	return passDay(new Date(now.getTime() + CODE_TTL_DAYS * DAY_MS).toISOString());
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
	left: (remaining: number, allowance: number, next: string) =>
		`${remaining} of ${allowance} ${allowance === 1 ? "pass" : "passes"} left this month. New passes on ${next}. Each gives someone new 14 days of Pro.`,
	colGiven: "Given",
	colStatus: "Status",
	colDetail: "Details",
	colActions: "Actions",
	sent: "Sent",
	redeemed: "Redeemed",
	expired: "Expired",
	worksUntil: (day: string) => `The link works until ${day}`,
	proUntil: (day: string) => `Pro until ${day}`,
	expiredOn: (day: string) => `The link expired on ${day}`,
	give: "Give a pass",
	allGivenReason: "You've given every pass this month.",
	rowMenu: (given: string) => `Actions for the pass given ${given}`,
	cancel: "Cancel pass",
	paused: "Guest passes are paused while a payment is due.",
	noneTitle: "No passes given this month",
	noneBody: "A pass gives someone who is new to Alethia 14 days of Pro.",
	loadFailed: "Couldn't load this organization's guest passes. Reload the page to try again.",
	failed: "Couldn't reach Alethia. Nothing changed. Try again.",
	giveTitle: "Give a guest pass",
	giveBody: (until: string) => `One person who is new to Alethia gets 14 days of Pro. The link works until ${until}.`,
	viaLegend: "How to give it",
	emailIt: "Email it",
	emailItDetail: "Alethia sends the link. It is never shown here.",
	copyLink: "Copy a link",
	copyLinkDetail: "The link is shown once, to paste where you like.",
	emailLabel: "Email address",
	emailInvalid: "Enter an email address, like ana@example.com.",
	noteLabel: "Note",
	notePlaceholder: "Optional — a line from you",
	noteTooLong: "Keep the note under 500 characters.",
	giveCancel: "Cancel",
	emailSend: "Send pass",
	createLink: "Create the link",
	done: "Done",
	emailSent: (email: string) => `Guest pass sent to ${email}.`,
	linkShown: (until: string) => `This is the only time the link is shown. It works for one new person until ${until}.`,
	copied: (until: string) => `Link copied. It works for one new person until ${until}.`,
	cancelTitle: "Cancel this pass?",
	cancelBody: "The link stops working and the pass is free to give again.",
	cancelConfirm: "Cancel pass",
	cancelPending: "Cancelling…",
} as const;
