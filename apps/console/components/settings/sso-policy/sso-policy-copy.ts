// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the Enforcement section, its confirmations and the step-up screen are built from
// (EDN-E5-UI, #8650). Pure: no React, no server imports, so each sentence is unit-testable and the
// confirmation, the approval sheet and the section cannot word one thing two ways.

import { createTranslator } from "next-intl";
import type { Locale } from "@/i18n/locales";
import bgSsoPolicyCopy from "@/i18n/messages/bg/sso-policy-copy.json";
import enSsoPolicyCopy from "@/i18n/messages/en/sso-policy-copy.json";
import type { SsoLockoutByReason } from "@/lib/rpc/procedures/sso-enforcement";
import { OWNER_BYPASS_RESOURCE } from "@/lib/validations/sso-enforcement";

/**
 * This helper's words, per language: only its own namespace file, not the catalogue index or the whole
 * `access` namespace. Organization pages (members, teams, activity, approvals) import these helpers,
 * so whatever they import rides in those routes' first-load JS (R10, `apps/console/perf-budgets.yaml`).
 */
const SSO_POLICY_COPY: Readonly<Record<Locale, { ssoPolicyCopy: typeof enSsoPolicyCopy }>> = {
	en: { ssoPolicyCopy: enSsoPolicyCopy },
	bg: { ssoPolicyCopy: bgSsoPolicyCopy },
};

/** The element id of the provider pane's domain-verification card ("Verify the domain" scrolls to it). */
export const DOMAIN_VERIFICATION_ANCHOR = "sso-domain-verification";

/** The element id of the Enforcement section ("Go to Enforcement" in the removal dialog scrolls to it). */
export const ENFORCEMENT_ANCHOR = "sso-enforcement";

/** This module's sentences in `locale` — pure, so a unit test and a client component word them alike. */
function copyIn(locale: Locale) {
	return createTranslator({ locale, messages: SSO_POLICY_COPY[locale], namespace: "ssoPolicyCopy" });
}

/** "a", "a and b", "a, b and c" — with `word` ("and" / "or") before the last, in `locale`. */
export function joinPhrase(items: readonly string[], word: "and" | "or", locale: Locale = "en"): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} ${copyIn(locale)(word)} ${items[items.length - 1]}`;
}

/** "1 member", "3 members". */
export function membersPhrase(count: number, locale: Locale = "en"): string {
	return copyIn(locale)("members", { count });
}

/** How the organization's verified providers are named in a sentence: the one id, or a generic name. */
export function providerLabelOf(verifiedProviderIds: readonly string[], locale: Locale = "en"): string {
	const generic = copyIn(locale)("yourIdp");
	return verifiedProviderIds.length === 1 ? (verifiedProviderIds[0] ?? generic) : generic;
}

/**
 * The lock-out count split by reason, for the summary line above a capped list: "61 never signed in
 * through okta", "12 outside acme.com". A reason nobody falls under is left out.
 */
export function lockoutSplit(
	byReason: SsoLockoutByReason,
	providerLabel: string,
	domains: readonly string[],
	locale: Locale = "en",
): string[] {
	const t = copyIn(locale);
	const parts: string[] = [];
	if (byReason.no_sso_identity > 0) {
		parts.push(t("neverSignedIn", { count: byReason.no_sso_identity, provider: providerLabel }));
	}
	if (byReason.outside_verified_domains > 0) {
		const count = byReason.outside_verified_domains;
		parts.push(
			domains.length === 1
				? t("outsideDomain", { count, domain: domains[0] ?? "" })
				: t("outsideDomains", { count }),
		);
	}
	return parts;
}

/** The Activity page, filtered to owners' email-code entries (#8650 Q8). */
export function ownerEntriesActivityHref(orgSlug: string): string {
	const query = new URLSearchParams({ eventTokens: `type:${OWNER_BYPASS_RESOURCE}` });
	return `/${orgSlug}/~/settings/activity?${query.toString()}`;
}

/** The turn-on confirmation's description: what switch-on does at once (spec Q8, F1). */
export function turnOnDescription(orgName: string, providerLabel: string, locale: Locale = "en"): string {
	return copyIn(locale)("turnOn", { provider: providerLabel, org: orgName });
}

/** The turn-off confirmation's description. */
export function turnOffDescription(orgName: string, locale: Locale = "en"): string {
	return copyIn(locale)("turnOff", { org: orgName });
}

/** "Turned on by Ana Petrova on 5 Dec 2026." — or without the name once that account is gone. */
export function turnedOnBy(
	author: { name: string | null; email: string } | null,
	on: string,
	locale: Locale = "en",
): string {
	const t = copyIn(locale);
	return author ? t("turnedOnBy", { name: author.name ?? author.email, date: on }) : t("turnedOn", { date: on });
}
