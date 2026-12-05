// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the Enforcement section, its confirmations and the step-up screen are built from
// (EDN-E5-UI, #8650). Pure: no React, no server imports, so each sentence is unit-testable and the
// confirmation, the approval sheet and the section cannot word one thing two ways.

import type { SsoLockoutByReason } from "@/lib/rpc/procedures/sso-enforcement";
import { OWNER_BYPASS_RESOURCE } from "@/lib/validations/sso-enforcement";

/** The element id of the provider pane's domain-verification card ("Verify the domain" scrolls to it). */
export const DOMAIN_VERIFICATION_ANCHOR = "sso-domain-verification";

/** The element id of the Enforcement section ("Go to Enforcement" in the removal dialog scrolls to it). */
export const ENFORCEMENT_ANCHOR = "sso-enforcement";

/** "a", "a and b", "a, b and c" — with `word` ("and" / "or") before the last. */
export function joinPhrase(items: readonly string[], word: "and" | "or"): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} ${word} ${items[items.length - 1]}`;
}

/** "1 member", "3 members". */
export function membersPhrase(count: number): string {
	return `${count} ${count === 1 ? "member" : "members"}`;
}

/** How the organization's verified providers are named in a sentence: the one id, or a generic name. */
export function providerLabelOf(verifiedProviderIds: readonly string[]): string {
	return verifiedProviderIds.length === 1 ? (verifiedProviderIds[0] ?? "your identity provider") : "your identity provider";
}

/**
 * The lock-out count split by reason, for the summary line above a capped list: "61 never signed in
 * through okta", "12 outside acme.com". A reason nobody falls under is left out.
 */
export function lockoutSplit(byReason: SsoLockoutByReason, providerLabel: string, domains: readonly string[]): string[] {
	const parts: string[] = [];
	if (byReason.no_sso_identity > 0) parts.push(`${byReason.no_sso_identity} never signed in through ${providerLabel}`);
	if (byReason.outside_verified_domains > 0) {
		const where = domains.length === 1 ? `outside ${domains[0]}` : "outside the verified domains";
		parts.push(`${byReason.outside_verified_domains} ${where}`);
	}
	return parts;
}

/** The Activity page, filtered to owners' email-code entries (#8650 Q8). */
export function ownerEntriesActivityHref(orgSlug: string): string {
	const query = new URLSearchParams({ eventTokens: `type:${OWNER_BYPASS_RESOURCE}` });
	return `/${orgSlug}/~/settings/activity?${query.toString()}`;
}

/** The turn-on confirmation's description: what switch-on does at once (spec Q8, F1). */
export function turnOnDescription(orgName: string, providerLabel: string): string {
	return (
		`Members who did not sign in through ${providerLabel} will be asked to on their next request, and their ` +
		`CLI logins stop working in ${orgName} until they sign in through it and run alethia login again. ` +
		"Owners keep their email-code entry."
	);
}

/** The turn-off confirmation's description. */
export function turnOffDescription(orgName: string): string {
	return `Members can again enter ${orgName} however they signed in. Every owner is alerted, and the change is recorded in Activity.`;
}

/** "Turned on by Ana Petrova on 5 Dec 2026." — or without the name once that account is gone. */
export function turnedOnBy(author: { name: string | null; email: string } | null, on: string): string {
	return author ? `Turned on by ${author.name ?? author.email} on ${on}.` : `Turned on on ${on}.`;
}
