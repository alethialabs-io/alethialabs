// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which account addresses are subscribed to release emails by default. Every address put on the list
// is mailed when a release ships, and a bounce counts against the SES account's reputation, whose
// production access took months to get. So an address that cannot or should not receive mail is
// never added by default: a temporary inbox, a reserved or documentation domain, a test alias, or
// something that is not an address at all. A person at such an address can still turn the switch on
// by hand; this only governs the DEFAULT.

import { emailDomain, isDisposableEmail } from "@/lib/auth/signup-guard/disposable-domains";

/** Why an address is not subscribed by default. */
export type SkipReason = "malformed" | "disposable" | "reserved-domain" | "test-alias";

/**
 * Top-level domains reserved for testing and documentation (RFC 2606, RFC 6761) and the internal ones
 * the e2e suites and fixtures use. Mail to them cannot be delivered.
 */
export const RESERVED_TLDS: ReadonlySet<string> = new Set(["test", "example", "invalid", "localhost", "local", "internal"]);

/**
 * Whole domains that are placeholders, not inboxes: the RFC 2606 documentation domains, and the
 * placeholder the console's own fixtures use.
 */
export const RESERVED_DOMAINS: ReadonlySet<string> = new Set(["example.com", "example.net", "example.org", "company.com"]);

/** Sub-address tags that mark a test account (`name+e2e@…`). */
export const TEST_TAG = /\+(e2e|test|qa|ci|staging|smoke|load|bot)([._-]|\d|$)/i;

/** Why `email` must not be subscribed by default, or null when it may be. */
export function releaseEmailSkipReason(email: string): SkipReason | null {
	const trimmed = email.trim();
	const at = trimmed.lastIndexOf("@");
	if (at <= 0 || /\s/.test(trimmed)) return "malformed";
	const domain = emailDomain(trimmed);
	if (!domain || !domain.includes(".")) return "malformed";
	if (isDisposableEmail(trimmed)) return "disposable";
	const tld = domain.slice(domain.lastIndexOf(".") + 1);
	if (RESERVED_TLDS.has(tld)) return "reserved-domain";
	for (const reserved of RESERVED_DOMAINS) {
		if (domain === reserved || domain.endsWith(`.${reserved}`)) return "reserved-domain";
	}
	if (TEST_TAG.test(trimmed.slice(0, at))) return "test-alias";
	return null;
}
