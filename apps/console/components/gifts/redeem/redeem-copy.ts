// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the redeem flow for gift links and guest passes (#8003), verbatim from the signed-off
// design (gift-design SPEC.md §2 and §3, with the final rulings of 2026-11-28), in one place so a test
// can hold every refusal to a screen and a copy change is one diff.
//
// EVERY REASON THE SERVER CAN ANSWER HAS A SCREEN. `REDEEM_SCREEN_REASONS` is the closed list of
// what `redeemPlanCode` returns as `reason` (lib/gifts/redeem.ts `RedeemRefusal`, the caller
// refusals in app/server/actions/gifts.ts, and `invalid_input`); the compile-time check under it
// fails the build when the server grows a reason this list does not name, and `refusalScreen` is an
// exhaustive switch, so a named reason without copy does not compile either. The test in
// tests/components/gifts/redeem/ renders every one.
//
// Where the design had no screen for a reason (the server's own guards: rate limits, the staff
// member's own gift, a pass from the person's own organization, an unverified email, a plan with
// no end date, a billing change mid-redemption, a non-browser caller), the copy follows the same
// voice: second person, sentence case, what happened, whether the code was used up, what to do.

import { formatDate } from "@repo/format";
import { LEGAL_ENTITY } from "@repo/legal/entity";
import type { RedeemCallerRefusal } from "@/app/server/actions/gifts";
import type { RedeemRefusal } from "@/lib/gifts/redeem";

/** Which kind of link the screen is for. */
export type LinkKind = "gift" | "pass";

/** Every reason a redemption can be refused, as the screens know it. */
export type RedeemScreenReason = RedeemRefusal | RedeemCallerRefusal | "invalid_input";

/** The closed list of refusal reasons, in the order the server checks them. */
export const REDEEM_SCREEN_REASONS = [
	"not_signed_in_browser",
	"personal_scope",
	"invalid_input",
	"not_owner_or_admin",
	"rate_limited",
	"invalid_code",
	"already_redeemed",
	"revoked",
	"expired",
	"self_gift",
	"own_org_pass",
	"email_unverified",
	"person_has_paid",
	"person_already_redeemed",
	"org_on_enterprise",
	"org_pays_for_pro",
	"org_has_gift",
	"open_ended_plan",
	"billing_conflict",
] as const satisfies readonly RedeemScreenReason[];

/** A reason the server can answer that the list above does not name. `never` while complete. */
type UnlistedReason = Exclude<RedeemScreenReason, (typeof REDEEM_SCREEN_REASONS)[number]>;

/** Fails to compile when `UnlistedReason` is not `never`. */
const LIST_IS_COMPLETE: [UnlistedReason] extends [never] ? true : UnlistedReason = true;
void LIST_IS_COMPLETE;

/** Dates on these screens: day, month and year, pinned to UTC so server and browser agree. */
export function day(iso: string): string {
	return formatDate(iso, "date", "UTC");
}

/** A gift's length in words: "1 month", "3 months". */
export function monthsPhrase(months: number): string {
	return months === 1 ? "1 month" : `${months} months`;
}

/** A gift's length as a sentence opener: "Three months". */
function monthsOpener(months: number): string {
	const words: Record<number, string> = { 1: "One month", 3: "Three months", 12: "Twelve months" };
	return words[months] ?? `${months} months`;
}

/** The first word of a person's name, for "Ana can give it to someone else". */
export function firstName(name: string | null): string | null {
	const first = name?.trim().split(/\s+/)[0];
	return first ? first : null;
}

/** The eyebrow over each screen. */
export const EYEBROW = {
	gift: "Gift",
	pass: "Guest pass",
	redeem: "Redeem",
	giftApplied: "Gift applied",
	passApplied: "Guest pass applied",
} as const;

/** The landing, signed out (SPEC §2.2 step 1 and §3.2). */
export const LANDING = {
	giftTitle: (months: number) => `You've been given ${monthsPhrase(months)} of Pro`,
	giftLede: "From Alethia Labs. No card needed, and nothing to cancel.",
	passTitle: (sender: string | null, days: number) =>
		sender ? `${sender} sent you ${days} days of Pro` : `You've been sent ${days} days of Pro`,
	passLede: (orgName: string) => `From the ${orgName} organization on Alethia. No card needed.`,
	plan: "Plan",
	length: "Length",
	redeemBy: "Redeem by",
	create: "Create an account to redeem",
	signIn: "I already have an account",
	giftFine: "The gift applies to one organization. You'll choose it after you sign in.",
	passFine: "Guest passes are for people whose organizations have never had a paid plan. One per person.",
} as const;

/** The typed-code page (SPEC §2.1). Codes are `GIFT-…` or `PASS-…` and four groups of five. */
export const TYPED = {
	title: "Enter your code",
	lede: "Gift codes and guest passes both work here.",
	label: "Code",
	placeholder: "GIFT-7K3QD-M9XDA-P2RWT-8HTNB",
	submit: "Continue",
	wrongShape: "Codes start with GIFT or PASS, then 20 letters and numbers, like GIFT-7K3QD-M9XDA-P2RWT-8HTNB.",
} as const;

/** The choose-an-organization step (SPEC §2.2 step 2 and §3.2). */
export const CHOOSE = {
	title: "Where should Pro go?",
	giftLede: "Choose one organization. The gift applies as soon as you confirm.",
	passLede: "Choose one of your organizations, or create one.",
	noOrgsLede: "You're only in your personal organization, which stays on Hobby. Create an organization for Pro.",
	legend: "Organization",
	signedInAs: "Signed in as",
	switchAccount: "Not you? Switch account",
	applyGift: (org: string) => `Apply Pro to ${org}`,
	applyPass: (org: string) => `Start 14 days of Pro in ${org}`,
	applying: "Applying…",
	createRow: "Create a new organization",
	createName: "Organization name",
	createSlug: "URL",
	createNote: "You'll be its owner. Pro starts as soon as you create it.",
	createApply: (org: string) => `Create ${org} with Pro`,
	createFallbackName: "your organization",
	giftNote: "You won't be asked for a card. When the gift ends you can keep Pro or move to Hobby.",
	creditNote: (date: string) => `You won't be charged until ${date}.`,
	passNote: "You won't be asked for a card.",
	failedTitle: (kind: LinkKind) => (kind === "gift" ? "Couldn't apply the gift" : "Couldn't apply the guest pass"),
	failedBody: "Nothing changed. Try again.",
	tryAgain: "Try again",
	goToAlethia: "Go to Alethia",
	signOutFailed: "Couldn't sign you out. You are still signed in. Try again.",
} as const;

/** The plan each organization is on, as its badge reads. */
export const PLAN_LABEL = {
	hobby: "Hobby",
	pro: "Pro",
	pro_trial: "Pro · trial",
	pro_gift: "Pro · gift",
	pro_guest_pass: "Pro · guest pass",
	enterprise: "Enterprise",
} as const;

/** The sentence beside one organization in the chooser. */
export type OutcomeInput =
	| { kind: "granted"; endsAt: string; replacesPass: boolean }
	| { kind: "extended"; startsAt: string; endsAt: string; after: "gift" | "guest_pass" | "pro" }
	| { kind: "renewal_deferred"; startsAt: string; endsAt: string }
	| {
			kind: "blocked";
			reason: "org_on_enterprise" | "org_pays_for_pro" | "org_has_gift" | "open_ended_plan" | "not_owner_or_admin";
			until: string | null;
	  };

/**
 * Why a gift or pass cannot go to an org that already pays for Pro (#8018): the renewal deferral that
 * would turn it into credit is not built yet, so the person is pointed elsewhere, or at us.
 */
export function paysForProSentence(link: LinkKind, org: string): string {
	return link === "gift"
		? `${org} already pays for Pro. Use this gift on another organization, or ask us to apply it as credit.`
		: `${org} already pays for Pro, so a guest pass can't go here.`;
}

/** What redeeming would do to `org`, in the chooser's words. */
export function outcomeSentence(link: LinkKind, org: string, outcome: OutcomeInput): string {
	const what = link === "gift" ? "this gift" : "this pass";
	switch (outcome.kind) {
		case "granted":
			return outcome.replacesPass
				? `Replaces the guest pass from today. Pro runs until ${day(outcome.endsAt)}.`
				: `Pro starts now and runs until ${day(outcome.endsAt)}.`;
		case "extended": {
			const on = outcome.after === "gift" ? "a gift" : outcome.after === "guest_pass" ? "a guest pass" : "Pro";
			return `Already on ${on} until ${day(outcome.startsAt)}. This one starts then and runs until ${day(outcome.endsAt)}.`;
		}
		case "renewal_deferred":
			return `Stays on Pro. Your next renewal moves from ${day(outcome.startsAt)} to ${day(outcome.endsAt)}.`;
		case "blocked":
			switch (outcome.reason) {
				case "org_on_enterprise":
					return `${org} is on Enterprise, which already includes Pro. For anything about its plan, ask your Alethia contact.`;
				case "org_pays_for_pro":
					return paysForProSentence(link, org);
				case "org_has_gift":
					return outcome.until
						? `${org} is on a gift until ${day(outcome.until)}, so a guest pass can't go here.`
						: `${org} is on a gift, so a guest pass can't go here.`;
				case "open_ended_plan":
					return `${org} already has Pro with no end date, so ${what} has nothing to add there.`;
				case "not_owner_or_admin":
					return `Your role in ${org} can't change billing. Ask an owner to redeem it.`;
			}
	}
}

/** What happened, on the done screen (SPEC §2.2 step 3 and §3.2). */
export type DoneInput =
	| { link: "gift"; applied: "granted"; org: string; endsAt: string; replacedPass: boolean }
	| { link: "gift"; applied: "extended"; org: string; startsAt: string; endsAt: string }
	| { link: "gift"; applied: "renewal_deferred"; org: string; endsAt: string; termMonths: number }
	| { link: "pass"; applied: "granted" | "extended" | "renewal_deferred"; org: string; endsAt: string };

/** The done screen's heading and lede. */
export function doneCopy(input: DoneInput): { eyebrow: string; title: string; lede: string } {
	if (input.link === "pass") {
		return {
			eyebrow: EYEBROW.passApplied,
			title: `${input.org} is on Pro until ${day(input.endsAt)}`,
			lede: "Invite your team and try everything in Pro. We'll email you before it ends — keeping Pro is one click.",
		};
	}
	switch (input.applied) {
		case "granted":
			return {
				eyebrow: EYEBROW.giftApplied,
				title: `${input.org} is on Pro until ${day(input.endsAt)}`,
				lede: input.replacedPass
					? "The gift replaced the guest pass from today. We'll email you 7 days and 1 day before it ends."
					: "Everything in Pro is on. We'll email you 7 days and 1 day before it ends.",
			};
		case "extended":
			return {
				eyebrow: EYEBROW.giftApplied,
				title: `${input.org}'s gift is queued`,
				lede: `Pro continues until ${day(input.startsAt)}, then this gift runs until ${day(input.endsAt)}. Nothing else changes.`,
			};
		case "renewal_deferred":
			return {
				eyebrow: EYEBROW.giftApplied,
				title: `${input.org}'s next renewal is now ${day(input.endsAt)}`,
				lede: `${monthsOpener(input.termMonths)} of Pro, as credit. Nothing changes today, and you won't be charged until ${day(input.endsAt)}.`,
			};
	}
}

/** The done screen's buttons. */
export const DONE = {
	goTo: (org: string) => `Go to ${org}`,
	seeBilling: "See billing",
	inviteTeammates: "Invite teammates",
} as const;

/** Where an action on a refusal screen goes. */
export type RefusalAction =
	| { label: string; to: "dashboard" | "redeem" | "support" | "sign_in" | "pricing" }
	| { label: string; to: "org"; slug: string | null }
	| { label: string; to: "choose_again" | "retry" };

/** A refusal screen: heading, sentence, an optional second line, the contact card, and actions. */
export interface RefusalScreen {
	title: string;
	body: string;
	note: string | null;
	/** The "Your Alethia contact" card (Enterprise refusals). */
	contact: boolean;
	actions: RefusalAction[];
}

/** What a refusal screen may name. Everything is optional: a screen reads without it. */
export interface RefusalContext {
	kind: LinkKind;
	/** The link's redeem-by instant. */
	expiresAt?: string | null;
	/** The sender of a guest pass, by first name. */
	sender?: string | null;
	/** The organization the person chose, for the refusals about one organization. */
	org?: { name: string; slug: string | null } | null;
	/** When the person redeemed this very code: where it went and until when. */
	mine?: { orgName: string; orgSlug: string | null; endsAt: string } | null;
	/** The end of the gift that holds the chosen org (`org_has_gift`). */
	until?: string | null;
	/** Whether the person has another organization to choose. */
	canChooseAgain?: boolean;
}

/** The address the contact card and "Contact support" use. */
export const CONTACT = {
	label: "Your Alethia contact",
	name: "Alethia Labs",
	email: LEGAL_ENTITY.supportEmail,
	emailLabel: "Email your Alethia contact",
	supportLabel: "Contact support",
} as const;

/** "Ana" when the pass names its sender, else a phrase that reads in the same place. */
function giver(ctx: RefusalContext): string {
	return ctx.sender ?? "the person who sent it";
}

/** The "it hasn't been used up" clause, per link. */
function notUsedUp(ctx: RefusalContext): string {
	if (ctx.kind === "gift") {
		return "It hasn't been used up — you can give the link to someone else, or use it for another organization.";
	}
	const who = ctx.sender ?? "The person who sent it";
	return `It hasn't been used up — ${who} can give it to someone else.`;
}

/** A refusal's "go back to the chooser" action, when there is somewhere to go back to. */
function chooseAgain(ctx: RefusalContext): RefusalAction[] {
	return ctx.canChooseAgain ? [{ label: "Choose another organization", to: "choose_again" }] : [];
}

/** The screen for a refusal `reason`, in the context the person reached it. */
export function refusalScreen(reason: RedeemScreenReason, ctx: RefusalContext): RefusalScreen {
	const gift = ctx.kind === "gift";
	const orgName = ctx.org?.name ?? "This organization";
	const screen = (title: string, body: string, actions: RefusalAction[], extra?: Partial<RefusalScreen>): RefusalScreen => ({
		title,
		body,
		note: null,
		contact: false,
		actions,
		...extra,
	});
	switch (reason) {
		case "invalid_code":
		case "invalid_input":
			return screen(
				gift ? "This gift link doesn't work" : "This guest pass link doesn't work",
				"Check that you copied the whole link, or type the code instead.",
				[{ label: "Enter a code", to: "redeem" }],
			);
		case "expired": {
			const when = ctx.expiresAt ? ` on ${day(ctx.expiresAt)}` : "";
			return gift
				? screen(`This gift expired${when}`, "Gifts have to be redeemed by a date. Ask the person who sent it for a new one.", [
						{ label: CHOOSE.goToAlethia, to: "dashboard" },
					])
				: screen(
						`This guest pass expired${when}`,
						`Guest passes last 30 days after they're sent. Ask ${giver(ctx)} for a new one.`,
						[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
					);
		}
		case "already_redeemed":
			if (ctx.mine) {
				return screen(
					gift ? "You already redeemed this gift" : "You already redeemed this pass",
					`${ctx.mine.orgName} has Pro until ${day(ctx.mine.endsAt)}.`,
					[{ label: DONE.goTo(ctx.mine.orgName), to: "org", slug: ctx.mine.orgSlug }],
				);
			}
			return gift
				? screen("This gift has already been used", "Each gift works once. If you think this is a mistake, contact support.", [
						{ label: CONTACT.supportLabel, to: "support" },
					])
				: screen(
						"This guest pass has already been used",
						`Each pass works for one person. Ask ${giver(ctx)} if there's another.`,
						[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
					);
		case "revoked":
			return gift
				? screen(
						"This gift was withdrawn",
						"Alethia Labs withdrew this gift before it was used. Contact support if you have questions.",
						[{ label: CONTACT.supportLabel, to: "support" }],
					)
				: screen(
						"This guest pass was cancelled",
						`${ctx.sender ?? "The person who sent it"} cancelled it before it was used. Ask them for a new one.`,
						[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
					);
		case "org_on_enterprise":
			return screen(
				`${orgName} is on Enterprise`,
				`Enterprise already includes everything in Pro, so this ${gift ? "gift" : "pass"} can't go there. ${notUsedUp(ctx)}`,
				[
					{ label: CONTACT.emailLabel, to: "support" },
					{ label: DONE.goTo(orgName), to: "org", slug: ctx.org?.slug ?? null },
					...chooseAgain(ctx),
				],
				{ contact: true },
			);
		case "person_has_paid":
			return screen(
				"This pass is for someone new to Alethia",
				`One of your organizations has had a paid plan, so this pass can't be used on your account. ${notUsedUp(ctx)}`,
				[
					{ label: CHOOSE.goToAlethia, to: "dashboard" },
					{ label: "See plans", to: "pricing" },
				],
				{ note: "Want Pro again? You can start it any time from billing." },
			);
		case "person_already_redeemed":
			return screen(
				"You've already used a guest pass",
				`Guest passes are one per person. This one hasn't been used up — ${ctx.sender ?? "the person who sent it"} can give it to someone else.`,
				[
					{ label: CHOOSE.goToAlethia, to: "dashboard" },
					{ label: "See plans", to: "pricing" },
				],
			);
		case "own_org_pass":
			return screen(
				"This pass is from your own organization",
				`Guest passes are for people outside the organization that sends them. ${notUsedUp(ctx)}`,
				[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
			);
		case "email_unverified":
			return screen(
				"Confirm your email address first",
				"Guest passes are one per person, and your email address is how Alethia tells. Confirm it, then open this link again. The pass hasn't been used up.",
				[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
			);
		case "self_gift":
			return screen(
				"You can't redeem a gift you created",
				"Send the link to the person it's for. It hasn't been used up.",
				[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
			);
		case "org_pays_for_pro":
			return screen(
				`${orgName} already pays for Pro`,
				gift
					? "Use this gift on another organization, or ask us to apply it as credit. It hasn't been used up."
					: `A guest pass can't go to an organization that pays for Pro. ${notUsedUp(ctx)}`,
				[
					...chooseAgain(ctx),
					...(gift ? [{ label: "Ask us to apply it as credit", to: "support" as const }] : []),
					{ label: DONE.goTo(orgName), to: "org", slug: ctx.org?.slug ?? null },
				],
			);
		case "org_has_gift":
			return screen(
				`${orgName} is on a gift`,
				`${ctx.until ? `${orgName} is on a gift until ${day(ctx.until)}` : `${orgName} is on a gift`}, so a guest pass can't go there. ${notUsedUp(ctx)}`,
				[...chooseAgain(ctx), { label: DONE.goTo(orgName), to: "org", slug: ctx.org?.slug ?? null }],
			);
		case "open_ended_plan":
			return screen(
				`${orgName} already has Pro with no end date`,
				`There's nothing for this ${gift ? "gift" : "pass"} to add there. ${notUsedUp(ctx)}`,
				[...chooseAgain(ctx), { label: DONE.goTo(orgName), to: "org", slug: ctx.org?.slug ?? null }],
			);
		case "billing_conflict":
			return screen(
				`${orgName}'s billing changed while you were redeeming`,
				`Nothing changed, and the ${gift ? "gift" : "pass"} hasn't been used up. Try again.`,
				[{ label: CHOOSE.tryAgain, to: "retry" }],
			);
		case "rate_limited":
			return screen(
				"Too many tries for now",
				"You've tried several codes in the last hour. Wait a while, then open the link again. Nothing has been used up.",
				[{ label: CHOOSE.goToAlethia, to: "dashboard" }],
			);
		case "not_owner_or_admin":
			return screen(
				`Your role in ${orgName} can't change billing`,
				`Ask an owner of ${orgName} to redeem it. It hasn't been used up.`,
				[...chooseAgain(ctx), { label: CHOOSE.goToAlethia, to: "dashboard" }],
			);
		case "personal_scope":
			return screen(
				"Choose an organization",
				"Your personal organization can't hold a plan. Choose one of your other organizations.",
				ctx.canChooseAgain ? chooseAgain(ctx) : [{ label: CHOOSE.goToAlethia, to: "dashboard" }],
			);
		case "not_signed_in_browser":
			return screen(
				"Sign in to redeem",
				"Codes are redeemed by a person signed in to Alethia in a browser. Sign in, then open the link again.",
				[{ label: "Sign in", to: "sign_in" }],
			);
	}
}
