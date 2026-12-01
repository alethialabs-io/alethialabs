// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the console's Enterprise screens (#8255), from the artboards the founder signed off on
// 2026-11-30 (a1–a6 billing, b1–b2 the Talk to sales sheet, d the notices), in one place so a copy
// change is one diff. The artboards' names, prices, seat counts and invoice numbers were placeholders:
// every fact here is passed in from the plan catalogue or the org's activation.

import { formatDate, formatMoney } from "@repo/format";
import { planMeta, type CatalogPlanId } from "@repo/plan-catalog";
import { PILOT_MAX_DAYS, PILOT_MIN_DAYS } from "@/lib/enterprise-plan/constants";

/** A contract or pilot date: day, month and year, pinned to UTC so server and browser agree. */
export function enterpriseDay(iso: string): string {
	return formatDate(iso, "date", "UTC");
}

/** "1 day" / "18 days". */
export function dayCount(n: number): string {
	return `${n} ${n === 1 ? "day" : "days"}`;
}

/** The plan's name as the catalogue spells it ("Pro", "Hobby"). */
export function planName(plan: CatalogPlanId): string {
	return planMeta(plan).name;
}

/** What Enterprise adds, as chips: the catalogue's highlights without the "Everything in Pro" line. */
export function enterpriseChips(): string[] {
	return planMeta("enterprise").highlights.filter((h) => !h.startsWith("Everything in"));
}

/** A Pro credit's amount, or null when no paid period was mirrored to price it. */
export function creditAmount(amountMinor: number | null, currency: string | null): string | null {
	return amountMinor !== null && currency ? formatMoney(amountMinor, currency) : null;
}

/** Every sentence the Enterprise screens say. */
export const ENTERPRISE = {
	// a1, a2, a6: the sales card.
	sectionTitle: "Enterprise",
	leadTitle: "SSO, custom roles and a contract",
	leadBody:
		"Enterprise adds single sign-on, custom roles, audit log export and an SLA, on an annual contract with invoices. Tell us what you need and a person will reply by email. We can start with a free pilot.",
	repliesTo: (email: string) => `Replies go to ${email}, your account email.`,
	talkToSales: "Talk to sales",
	proHandover:
		"You don't need to cancel Pro. It ends automatically on the day your Enterprise contract starts, and the unused part of the month is credited on your first Enterprise invoice.",
	restoreTitle: "Restore Enterprise",
	restoreBody:
		"Sign a new contract and everything switches back on the same day. Your account lead from the last contract can pick it up again.",

	// a3: the pilot.
	pilotTitle: "Enterprise pilot",
	pilotBadge: "Pilot",
	pilotBody:
		"Every Enterprise feature is on for this organization while the pilot runs. It costs nothing. When you're ready, your account lead sends the contract.",
	pilotStarted: (date: string) => `Started ${date}`,
	pilotDayOf: (day: number, days: number) => `Day ${day} of ${days}`,
	pilotEnds: (date: string) => `Ends ${date}`,
	ifUnsigned: "If no contract is signed",
	ifUnsignedBody: (until: string, back: string) =>
		`Features stay on 7 more days, until ${until}, then turn off and you're back on ${back}. Nothing is deleted.`,
	yourPlan: (plan: string) => `Your ${plan} plan`,
	yourPlanBody: (paid: boolean) =>
		paid ? "Keeps renewing. It ends only when a contract starts." : "Stays as it is. A contract starts Enterprise on its own date.",
	accountLead: "Account lead",
	pilotFoot: "Need longer? Ask your account lead. Pilots can be extended.",
	contactLead: "Contact your account lead",

	// a4: Enterprise active.
	annualContract: "Annual contract",
	contractEnds: (date: string) => `Contract ends ${date}`,
	seats: (n: number) => `${n} ${n === 1 ? "seat" : "seats"}`,
	invoicedUnderContract: "invoiced under your contract",
	changeTerms: "To change seats or terms, talk to your account lead.",
	contractTitle: "Contract",
	term: "Term",
	termValue: (from: string, to: string) => `${from} – ${to}`,
	seatsLabel: "Seats",
	orderForm: "Order form",
	adminContact: "Your admin contact",
	renewal: "Renewal",
	renewalBody: "We email you 60, 30 and 7 days before the end.",
	proEnded: (date: string, amount: string | null) =>
		amount
			? `Pro ended on ${date}. Its unused time, ${amount}, is credited on your first Enterprise invoice.`
			: `Pro ended on ${date}. Its unused time is credited on your first Enterprise invoice.`,
	proEnding: "Your Pro plan ends when the contract's start is processed. Its unused time is credited on your first Enterprise invoice.",
	viewInvoices: "View invoices",

	// A contract signed, its start still ahead (not on the artboards; the same card's words).
	scheduledBadge: "Scheduled",
	scheduledBody: (from: string, to: string, seats: string) =>
		`Your Enterprise contract starts on ${from} and runs to ${to}, for ${seats}. Everything switches on that day.`,

	// a5: grace.
	graceAlertTitle: (date: string) => `Your Enterprise contract ended on ${date}`,
	graceAlertBody: (date: string) =>
		`Everything keeps working until ${date}. After that this organization moves to Hobby: owners keep working within Hobby's limits and everyone else becomes view-only. Nothing is deleted.`,
	renewWithLead: "Renew with your account lead",
	graceBadge: "Grace period",
	contractEnded: (date: string) => `Contract ended ${date}`,
	movesToHobby: (date: string) => `Moves to Hobby on ${date}`,
	leftInGrace: "left in grace",
	graceEnded: (date: string) => `Ended ${date}`,
	graceDayOf: (day: number, days: number) => `Day ${day} of ${days}`,
	graceHobby: (date: string) => `Hobby ${date}`,
	accountLeadNote: (email: string) => `Account lead: ${email}`,
	renewContract: "Renew contract",

	// a6: ended.
	endedAlertTitle: (date: string) => `Enterprise ended on ${date}`,
	endedAlertBody:
		"This organization is on Hobby now. Owners can keep working within Hobby's limits. Other members can view everything but not change it. Nothing was deleted, and SSO, custom roles and audit logs come back as they were if you restore Enterprise.",

	// b1, b2: the sheet.
	sheetTitle: "Talk to sales",
	sheetBody: "Tell us what you need. A person on our team replies by email.",
	sheetFor: "For",
	nameLabel: "Your name",
	companyLabel: "Company",
	sizeLabel: "Company size",
	sizePlaceholder: "Choose a size",
	needLabel: "What do you need?",
	needPlaceholder:
		"For example: SSO with Okta for 60 engineers, audit log export to our SIEM, and an annual invoice.",
	replyLine: (email: string) => `We'll reply to ${email}, your account email. You'll get a copy of this request there too.`,
	unverified: (email: string) =>
		`Verify ${email}, your account email, before you send this. We reply there, so it has to be yours.`,
	cancel: "Cancel",
	send: "Send request",
	sending: "Sending…",
	sentTitle: "Request sent",
	sentBody: (email: string) => `We'll reply to ${email}. A copy of your request is in your inbox now.`,
	sentSteps: (org: string | null) => [
		"Someone on our team reads it and replies by email.",
		`If it's a fit, we can turn on a free pilot for ${org ?? "your organization"}, ${PILOT_MIN_DAYS} to ${PILOT_MAX_DAYS} days.`,
		"When you sign, Enterprise starts on the contract date.",
	],
	done: "Done",
	loadFailed: "Couldn't open the form",
	loadFailedBody: "Something went wrong loading your account details.",
	refusal: {
		rate_limited: "You've sent several requests today. Try again tomorrow; we're already reading the ones you sent.",
		email_unverified: "Verify your account email first. We reply there, so it has to be yours.",
		no_account: "We couldn't find your account. Sign in again and retry.",
		not_hosted: "This deployment has no Alethia sales team to send to. Write to sales@alethialabs.io instead.",
		not_signed_in_browser: "Send this from a signed-in browser session.",
		invalid_input: "Check the highlighted fields.",
		failed: "Your request didn't send. Try again.",
	},

	// d: the notices.
	pilotNotice: (days: string) => `Enterprise pilot · ${days} left.`,
	pilotNoticeBody: (date: string, paidPlan: string | null) =>
		paidPlan
			? `Enterprise features are on until ${date}. Your ${paidPlan} billing continues as normal.`
			: `Enterprise features are on until ${date}.`,
	pilotEndsIn: (days: string) => `Enterprise pilot ends in ${days}.`,
	pilotEndsInBody: (date: string) => `On ${date} the pilot ends. Sign the contract to keep SSO, custom roles and audit logs.`,
	pilotEndedNotice: (date: string) => `Your pilot ended on ${date}.`,
	pilotEndedNoticeBody: (until: string, back: string) =>
		`Enterprise features stay on until ${until}, then turn off and you're back on ${back}. Nothing is deleted.`,
	contractEndsOn: (date: string) => `Your Enterprise contract ends on ${date}.`,
	contractEndsOnBody: (days: string) => `That's ${days} from now. Talk to your account lead to renew.`,
	contractEndsIn: (days: string, date: string) => `Your Enterprise contract ends in ${days}, on ${date}.`,
	contractEndsInBody: "After that you have 30 days of grace before this organization moves to Hobby.",
	contractGrace: "Enterprise contract ended.",
	contractGraceBody: (date: string) =>
		`Everything keeps working until ${date}, then this organization moves to Hobby. Nothing is deleted.`,
	renew: "Renew",
	askOwner: "Ask an owner to renew.",
	readOnlyNotice: "You can view, but not change, anything here.",
	readOnlyNoticeBody: (date: string) => `This organization moved to Hobby on ${date}. Ask an owner to restore Enterprise.`,
	dismiss: "Dismiss",
} as const;
