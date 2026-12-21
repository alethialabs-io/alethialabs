// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the redeem pages hand the client (#8003): a link's summary, the person's organizations with
// what redeeming does in each, and where every action on a refusal screen goes. Pure and
// client-safe: the reads behind it are lib/gifts/preview.ts and lib/gifts/choices.ts, server only.

import type { ChoiceOutcome, ChoicePlan } from "@/lib/gifts/choices";
import type { RedeemResult } from "@/lib/gifts/redeem";
import { globalHref, orgHref } from "@/lib/routing";
import {
	CONTACT_EMAIL,
	type DoneInput,
	firstName,
	type LinkKind,
	type RedeemScreenReason,
	type RefusalAction,
	type RefusalContext,
} from "./redeem-copy";

/** A link, as the landing and the chooser show it. Never carries who redeemed it. */
export interface LinkSummary {
	kind: LinkKind;
	/** The code as the person has it, carried back to sign-in and to the redeem call. */
	code: string;
	termDays: number;
	/** A gift's term in months; null for a guest pass (whose term is in days). */
	termMonths: number | null;
	expiresAt: string;
	/** A guest pass's sender; null for a gift (always from Alethia Labs). */
	sender: { name: string | null; orgName: string } | null;
}

/** One organization the person can choose, or see disabled with its reason. */
export interface ChoiceView {
	orgId: string;
	name: string;
	slug: string | null;
	plan: ChoicePlan;
	outcome: ChoiceOutcome;
}

/** What a redeem page shows. */
export type RedeemView =
	| { step: "refused"; reason: RedeemScreenReason; ctx: RefusalContext; code: string }
	| { step: "landing"; link: LinkSummary }
	| { step: "choose"; link: LinkSummary; email: string; choices: ChoiceView[] };

/** The address a link lives at: `/gift/{code}` or `/pass/{code}`. */
export function linkPath(kind: LinkKind, code: string): string {
	return `/${kind}/${encodeURIComponent(code)}`;
}

/** The sign-in or sign-up page that comes straight back to this link. */
export function authHref(page: "login" | "signup", kind: LinkKind, code: string): string {
	return `/${page}?next=${encodeURIComponent(linkPath(kind, code))}`;
}

/** Where a refusal action that leaves the page goes; null for the ones that stay (retry, choose again). */
export function actionHref(action: RefusalAction, kind: LinkKind, code: string): string | null {
	switch (action.to) {
		case "dashboard":
			return "/dashboard";
		case "redeem":
			return "/redeem";
		case "support":
			return `mailto:${CONTACT_EMAIL}`;
		case "sign_in":
			return authHref("login", kind, code);
		case "pricing":
			return "/pricing";
		case "org":
			return action.slug ? orgHref(action.slug) : "/dashboard";
		case "choose_again":
		case "retry":
			return null;
	}
}

/** An organization's home, or the dashboard when it has no slug. */
export function orgHome(slug: string | null): string {
	return slug ? orgHref(slug) : "/dashboard";
}

/** An organization's billing page, or the dashboard when it has no slug. */
export function orgBilling(slug: string | null): string {
	return slug ? globalHref(slug, "settings/billing") : "/dashboard";
}

/** An organization's members page, or the dashboard when it has no slug. */
export function orgMembers(slug: string | null): string {
	return slug ? globalHref(slug, "settings/members") : "/dashboard";
}

/** The choices a person can take, first. The default choice is the first of them. */
export function defaultChoice(choices: readonly ChoiceView[]): ChoiceView | undefined {
	return choices.find((c) => c.outcome.kind !== "blocked");
}

/**
 * The context a refusal screen reads, for a refusal answered after choosing `choice`. The chooser
 * always offers "Create a new organization" (#8020), so going back to it is always somewhere to go
 * unless `canCreate` is false.
 */
export function refusalContextFor(
	link: LinkSummary,
	choices: readonly ChoiceView[],
	choice: ChoiceView | undefined,
	canCreate = true,
): RefusalContext {
	const choosable = choices.filter((c) => c.outcome.kind !== "blocked" && c.orgId !== choice?.orgId);
	return {
		kind: link.kind,
		expiresAt: link.expiresAt,
		sender: firstName(link.sender?.name ?? null),
		org: choice ? { name: choice.name, slug: choice.slug } : null,
		until: choice?.outcome.kind === "blocked" ? choice.outcome.until : null,
		canChooseAgain: choosable.length > 0 || canCreate,
	};
}

/** The done screen's input for a successful redemption into `choice`. */
export function doneInputFor(link: LinkSummary, choice: ChoiceView, result: Extract<RedeemResult, { ok: true }>): DoneInput {
	if (result.source === "guest_pass") {
		return { link: "pass", applied: result.applied, org: choice.name, endsAt: result.endsAt };
	}
	switch (result.applied) {
		case "granted":
			return {
				link: "gift",
				applied: "granted",
				org: choice.name,
				endsAt: result.endsAt,
				replacedPass: choice.outcome.kind === "granted" && choice.outcome.replacesPass,
			};
		case "extended":
			return { link: "gift", applied: "extended", org: choice.name, startsAt: result.startsAt, endsAt: result.endsAt };
		case "renewal_deferred":
			return {
				link: "gift",
				applied: "renewal_deferred",
				org: choice.name,
				endsAt: result.endsAt,
				termMonths: link.termMonths ?? Math.max(1, Math.round(link.termDays / 30)),
			};
	}
}

/** The chooser's value for its "Create a new organization" row (#8020). Organization ids are uuids. */
export const NEW_ORG = "new";

/** A day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The chooser row for an organization the person just created from it (#8020): a Hobby org they own,
 * where the code applies from now for its term — what `decideCredit` decides for an org with no plan.
 */
export function newOrgChoice(org: { id: string; name: string; slug: string | null }, link: LinkSummary, now: Date): ChoiceView {
	return {
		orgId: org.id,
		name: org.name,
		slug: org.slug,
		plan: "hobby",
		outcome: {
			kind: "granted",
			startsAt: now.toISOString(),
			endsAt: new Date(now.getTime() + link.termDays * DAY_MS).toISOString(),
			replacesPass: false,
		},
	};
}

/** Why creating an organization from the chooser failed, as the form shows it. */
export type CreateOrgFailure = "slug_reserved" | "slug_taken" | "failed";

/**
 * Reads an organization-create error the way the create-a-team sheet does: the reserved-slug hook's
 * own code first (its sentence mentions "slug"), then a unique-slug collision, else a failure.
 */
export function createOrgFailure(error: { code?: string; message?: string } | null, reservedCode: string): CreateOrgFailure {
	if (error?.code === reservedCode) return "slug_reserved";
	if (/slug|unique|exist|taken/i.test(error?.message ?? "")) return "slug_taken";
	return "failed";
}
