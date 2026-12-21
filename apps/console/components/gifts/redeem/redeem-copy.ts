// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the redeem flow for gift links and guest passes (#8003), verbatim from the signed-off
// design (gift-design SPEC.md §2 and §3, with the final rulings of 2026-11-28). The sentences live in
// the `gifts.redeem` message catalogue (en and bg); `redeemCopy` assembles them into the screens, in
// one place so a test can hold every refusal to a screen and a copy change is one diff per language.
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

import { type DateLocale, formatDate } from "@repo/format";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { dateLocaleFor } from "@/i18n/locales";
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

/** The first word of a person's name, for "Ana can give it to someone else". */
export function firstName(name: string | null): string | null {
	const first = name?.trim().split(/\s+/)[0];
	return first ? first : null;
}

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

/** What happened, on the done screen (SPEC §2.2 step 3 and §3.2). */
export type DoneInput =
	| { link: "gift"; applied: "granted"; org: string; endsAt: string; replacedPass: boolean }
	| { link: "gift"; applied: "extended"; org: string; startsAt: string; endsAt: string }
	| { link: "gift"; applied: "renewal_deferred"; org: string; endsAt: string; termMonths: number }
	| { link: "pass"; applied: "granted" | "extended" | "renewal_deferred"; org: string; endsAt: string };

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
export const CONTACT_EMAIL = LEGAL_ENTITY.supportEmail;

/** The `gifts.redeem` translator the copy is built from. */
export type RedeemT = ReturnType<typeof useTranslations<"gifts.redeem">>;

/** Every screen of the redeem flow, in the interface language, with its dates in that language too. */
export function redeemCopy(t: RedeemT, locale: DateLocale) {
	/** Dates on these screens: day, month and year, pinned to UTC so server and browser agree. */
	const day = (iso: string) => formatDate(iso, "date", "UTC", locale);
	/** A gift's length in words: "1 month", "3 months". */
	const monthsPhrase = (months: number) => t("months", { count: months });

	const EYEBROW = {
		gift: t("eyebrow.gift"),
		pass: t("eyebrow.pass"),
		redeem: t("eyebrow.redeem"),
		giftApplied: t("eyebrow.giftApplied"),
		passApplied: t("eyebrow.passApplied"),
	};

	/** The landing, signed out (SPEC §2.2 step 1 and §3.2). */
	const LANDING = {
		giftTitle: (months: number) => t("landing.giftTitle", { months: monthsPhrase(months) }),
		giftLede: t("landing.giftLede"),
		passTitle: (sender: string | null, days: number) =>
			sender ? t("landing.passTitleFrom", { sender, days }) : t("landing.passTitle", { days }),
		passLede: (orgName: string) => t("landing.passLede", { org: orgName }),
		plan: t("landing.plan"),
		length: t("landing.length"),
		redeemBy: t("landing.redeemBy"),
		includesLabel: t("landing.includesLabel"),
		create: t("landing.create"),
		signIn: t("landing.signIn"),
		giftFine: t("landing.giftFine"),
		passFine: t("landing.passFine"),
	};

	/** The typed-code page (SPEC §2.1). Codes are `GIFT-…` or `PASS-…` and four groups of five. */
	const TYPED = {
		title: t("typed.title"),
		lede: t("typed.lede"),
		label: t("typed.label"),
		placeholder: "GIFT-7K3QD-M9XDA-P2RWT-8HTNB",
		submit: t("typed.submit"),
		wrongShape: t("typed.wrongShape"),
	};

	/** The choose-an-organization step (SPEC §2.2 step 2 and §3.2). */
	const CHOOSE = {
		title: t("choose.title"),
		giftLede: t("choose.giftLede"),
		passLede: t("choose.passLede"),
		noOrgsLede: t("choose.noOrgsLede"),
		legend: t("choose.legend"),
		signedInAs: t("choose.signedInAs"),
		switchAccount: t("choose.switchAccount"),
		applyGift: (org: string) => t("choose.applyGift", { org }),
		applyPass: (org: string) => t("choose.applyPass", { org }),
		applying: t("choose.applying"),
		createRow: t("choose.createRow"),
		createName: t("choose.createName"),
		createSlug: t("choose.createSlug"),
		createNote: t("choose.createNote"),
		createApply: (org: string) => t("choose.createApply", { org }),
		createFallbackName: t("choose.createFallbackName"),
		giftNote: t("choose.giftNote"),
		creditNote: (date: string) => t("choose.creditNote", { date }),
		passNote: t("choose.passNote"),
		failedTitle: (kind: LinkKind) => (kind === "gift" ? t("choose.failedGift") : t("choose.failedPass")),
		failedBody: t("choose.failedBody"),
		tryAgain: t("choose.tryAgain"),
		goToAlethia: t("choose.goToAlethia"),
		signOutFailed: t("choose.signOutFailed"),
	};

	/** The plan each organization is on, as its badge reads. */
	const PLAN_LABEL = {
		hobby: t("plan.hobby"),
		pro: t("plan.pro"),
		pro_trial: t("plan.pro_trial"),
		pro_gift: t("plan.pro_gift"),
		pro_guest_pass: t("plan.pro_guest_pass"),
		enterprise: t("plan.enterprise"),
	};

	/**
	 * Why a gift or pass cannot go to an org that already pays for Pro (#8018): the renewal deferral
	 * that would turn it into credit is not built yet, so the person is pointed elsewhere, or at us.
	 */
	const paysForProSentence = (link: LinkKind, org: string) =>
		link === "gift" ? t("outcome.paysForProGift", { org }) : t("outcome.paysForProPass", { org });

	/** What redeeming would do to `org`, in the chooser's words. */
	const outcomeSentence = (link: LinkKind, org: string, outcome: OutcomeInput): string => {
		switch (outcome.kind) {
			case "granted":
				return outcome.replacesPass
					? t("outcome.grantedReplaces", { end: day(outcome.endsAt) })
					: t("outcome.granted", { end: day(outcome.endsAt) });
			case "extended": {
				const dates = { start: day(outcome.startsAt), end: day(outcome.endsAt) };
				return outcome.after === "gift"
					? t("outcome.extendedGift", dates)
					: outcome.after === "guest_pass"
						? t("outcome.extendedPass", dates)
						: t("outcome.extendedPro", dates);
			}
			case "renewal_deferred":
				return t("outcome.renewalDeferred", { start: day(outcome.startsAt), end: day(outcome.endsAt) });
			case "blocked":
				switch (outcome.reason) {
					case "org_on_enterprise":
						return t("outcome.enterprise", { org });
					case "org_pays_for_pro":
						return paysForProSentence(link, org);
					case "org_has_gift":
						return outcome.until
							? t("outcome.hasGiftUntil", { org, until: day(outcome.until) })
							: t("outcome.hasGift", { org });
					case "open_ended_plan":
						return link === "gift" ? t("outcome.openEndedGift", { org }) : t("outcome.openEndedPass", { org });
					case "not_owner_or_admin":
						return t("outcome.notOwner", { org });
				}
		}
	};

	/** The done screen's buttons. */
	const DONE = {
		goTo: (org: string) => t("done.goTo", { org }),
		seeBilling: t("done.seeBilling"),
		inviteTeammates: t("done.inviteTeammates"),
	};

	/** The done screen's heading and lede. */
	const doneCopy = (input: DoneInput): { eyebrow: string; title: string; lede: string } => {
		if (input.link === "pass") {
			return {
				eyebrow: EYEBROW.passApplied,
				title: t("done.onProUntil", { org: input.org, end: day(input.endsAt) }),
				lede: t("done.passLede"),
			};
		}
		switch (input.applied) {
			case "granted":
				return {
					eyebrow: EYEBROW.giftApplied,
					title: t("done.onProUntil", { org: input.org, end: day(input.endsAt) }),
					lede: input.replacedPass ? t("done.grantedReplacedLede") : t("done.grantedLede"),
				};
			case "extended":
				return {
					eyebrow: EYEBROW.giftApplied,
					title: t("done.extendedTitle", { org: input.org }),
					lede: t("done.extendedLede", { start: day(input.startsAt), end: day(input.endsAt) }),
				};
			case "renewal_deferred":
				return {
					eyebrow: EYEBROW.giftApplied,
					title: t("done.deferredTitle", { org: input.org, end: day(input.endsAt) }),
					lede: t("done.deferredLede", {
						opener: t("monthsOpener", { count: input.termMonths }),
						end: day(input.endsAt),
					}),
				};
		}
	};

	/** The contact card and "Contact support". */
	const CONTACT = {
		label: t("contact.label"),
		name: "Alethia Labs",
		email: CONTACT_EMAIL,
		emailLabel: t("contact.emailLabel"),
		supportLabel: t("contact.supportLabel"),
	};

	/** "Ana" when the pass names its sender, else a phrase that reads in the same place. */
	const giver = (ctx: RefusalContext) => ctx.sender ?? t("refusal.giver");
	/** The "it hasn't been used up" clause, per link. */
	const notUsedUp = (ctx: RefusalContext) =>
		ctx.kind === "gift"
			? t("refusal.notUsedUpGift")
			: t("refusal.notUsedUpPass", { who: ctx.sender ?? t("refusal.giverStart") });
	/** A refusal's "go back to the chooser" action, when there is somewhere to go back to. */
	const chooseAgain = (ctx: RefusalContext): RefusalAction[] =>
		ctx.canChooseAgain ? [{ label: t("refusal.chooseAnother"), to: "choose_again" }] : [];

	/** The screen for a refusal `reason`, in the context the person reached it. */
	const refusalScreen = (reason: RedeemScreenReason, ctx: RefusalContext): RefusalScreen => {
		const gift = ctx.kind === "gift";
		const org = ctx.org?.name ?? t("refusal.thisOrg");
		const goToOrg: RefusalAction = { label: DONE.goTo(org), to: "org", slug: ctx.org?.slug ?? null };
		const toAlethia: RefusalAction = { label: CHOOSE.goToAlethia, to: "dashboard" };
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
					gift ? t("refusal.invalidGift") : t("refusal.invalidPass"),
					t("refusal.invalidBody"),
					[{ label: t("refusal.enterCode"), to: "redeem" }],
				);
			case "expired": {
				const date = ctx.expiresAt ? day(ctx.expiresAt) : null;
				return gift
					? screen(
							date ? t("refusal.expiredGiftOn", { date }) : t("refusal.expiredGift"),
							t("refusal.expiredGiftBody"),
							[toAlethia],
						)
					: screen(
							date ? t("refusal.expiredPassOn", { date }) : t("refusal.expiredPass"),
							t("refusal.expiredPassBody", { giver: giver(ctx) }),
							[toAlethia],
						);
			}
			case "already_redeemed":
				if (ctx.mine) {
					return screen(
						gift ? t("refusal.mineGift") : t("refusal.minePass"),
						t("refusal.mineBody", { org: ctx.mine.orgName, end: day(ctx.mine.endsAt) }),
						[{ label: DONE.goTo(ctx.mine.orgName), to: "org", slug: ctx.mine.orgSlug }],
					);
				}
				return gift
					? screen(t("refusal.usedGift"), t("refusal.usedGiftBody"), [{ label: CONTACT.supportLabel, to: "support" }])
					: screen(t("refusal.usedPass"), t("refusal.usedPassBody", { giver: giver(ctx) }), [toAlethia]);
			case "revoked":
				return gift
					? screen(t("refusal.withdrawnGift"), t("refusal.withdrawnGiftBody"), [
							{ label: CONTACT.supportLabel, to: "support" },
						])
					: screen(
							t("refusal.cancelledPass"),
							t("refusal.cancelledPassBody", { who: ctx.sender ?? t("refusal.giverStart") }),
							[toAlethia],
						);
			case "org_on_enterprise":
				return screen(
					t("refusal.enterpriseTitle", { org }),
					gift
						? t("refusal.enterpriseBodyGift", { notUsedUp: notUsedUp(ctx) })
						: t("refusal.enterpriseBodyPass", { notUsedUp: notUsedUp(ctx) }),
					[{ label: CONTACT.emailLabel, to: "support" }, goToOrg, ...chooseAgain(ctx)],
					{ contact: true },
				);
			case "person_has_paid":
				return screen(
					t("refusal.hasPaidTitle"),
					t("refusal.hasPaidBody", { notUsedUp: notUsedUp(ctx) }),
					[toAlethia, { label: t("refusal.seePlans"), to: "pricing" }],
					{ note: t("refusal.hasPaidNote") },
				);
			case "person_already_redeemed":
				return screen(
					t("refusal.alreadyUsedPassTitle"),
					t("refusal.alreadyUsedPassBody", { who: ctx.sender ?? t("refusal.giver") }),
					[toAlethia, { label: t("refusal.seePlans"), to: "pricing" }],
				);
			case "own_org_pass":
				return screen(t("refusal.ownOrgTitle"), t("refusal.ownOrgBody", { notUsedUp: notUsedUp(ctx) }), [toAlethia]);
			case "email_unverified":
				return screen(t("refusal.unverifiedTitle"), t("refusal.unverifiedBody"), [toAlethia]);
			case "self_gift":
				return screen(t("refusal.selfGiftTitle"), t("refusal.selfGiftBody"), [toAlethia]);
			case "org_pays_for_pro":
				return screen(
					t("refusal.paysTitle", { org }),
					gift ? t("refusal.paysGiftBody") : t("refusal.paysPassBody", { notUsedUp: notUsedUp(ctx) }),
					[
						...chooseAgain(ctx),
						...(gift ? [{ label: t("refusal.askCredit"), to: "support" as const }] : []),
						goToOrg,
					],
				);
			case "org_has_gift":
				return screen(
					t("refusal.hasGiftTitle", { org }),
					ctx.until
						? t("refusal.hasGiftBodyUntil", { org, until: day(ctx.until), notUsedUp: notUsedUp(ctx) })
						: t("refusal.hasGiftBody", { org, notUsedUp: notUsedUp(ctx) }),
					[...chooseAgain(ctx), goToOrg],
				);
			case "open_ended_plan":
				return screen(
					t("refusal.openEndedTitle", { org }),
					gift
						? t("refusal.openEndedBodyGift", { notUsedUp: notUsedUp(ctx) })
						: t("refusal.openEndedBodyPass", { notUsedUp: notUsedUp(ctx) }),
					[...chooseAgain(ctx), goToOrg],
				);
			case "billing_conflict":
				return screen(
					t("refusal.conflictTitle", { org }),
					gift ? t("refusal.conflictBodyGift") : t("refusal.conflictBodyPass"),
					[{ label: CHOOSE.tryAgain, to: "retry" }],
				);
			case "rate_limited":
				return screen(t("refusal.rateTitle"), t("refusal.rateBody"), [toAlethia]);
			case "not_owner_or_admin":
				return screen(t("refusal.roleTitle", { org }), t("refusal.roleBody", { org }), [...chooseAgain(ctx), toAlethia]);
			case "personal_scope":
				return screen(
					t("refusal.personalTitle"),
					t("refusal.personalBody"),
					ctx.canChooseAgain ? chooseAgain(ctx) : [toAlethia],
				);
			case "not_signed_in_browser":
				return screen(t("refusal.signInTitle"), t("refusal.signInBody"), [{ label: t("refusal.signIn"), to: "sign_in" }]);
		}
	};

	return {
		day,
		monthsPhrase,
		/** A guest pass's length in words: "14 days". */
		daysPhrase: (days: number) => t("days", { count: days }),
		EYEBROW,
		LANDING,
		TYPED,
		CHOOSE,
		PLAN_LABEL,
		paysForProSentence,
		outcomeSentence,
		doneCopy,
		DONE,
		CONTACT,
		refusalScreen,
	};
}

/** The redeem flow's copy object. */
export type RedeemCopy = ReturnType<typeof redeemCopy>;

/** The redeem flow's copy in the viewer's language — what every redeem screen reads. */
export function useRedeemCopy(): RedeemCopy {
	const t = useTranslations("gifts.redeem");
	const locale = dateLocaleFor(useLocale());
	return useMemo(() => redeemCopy(t, locale), [t, locale]);
}
