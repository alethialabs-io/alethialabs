// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT A CONNECTION TEST MAY CLAIM. The enterprise port's test (`ee/src/sso-ports/connection-test.ts`)
// does two different things, and the words on the page have to follow what it actually did:
//
//  - SAML: it reads the STORED details and makes no network call. It parses the signing certificate
//    and compares its end date, and it checks that the IdP sign-on URL is https. A made-up provider
//    passes. So the result is "the stored details are well-formed", and the modal says plainly that
//    Alethia did not contact the provider.
//  - OIDC: it fetches the issuer's discovery document through the console's outbound guard. That is
//    a real round trip, so "reached" is true, but only when the `discovery` check succeeded.
//
// Sign-in itself is never exercised by either test, so both results end by saying how to prove it.
// This module adds no outbound call; it only names what the port reports.

import type { SsoProviderType, SsoTestResult } from "@/app/server/actions/sso";

/** The one sentence a test result may say, keyed by what was actually checked. */
export type ConnectionVerdict =
	| "samlWellFormed"
	| "samlProblem"
	| "oidcReached"
	| "oidcReachedProblem"
	| "oidcNotReached"
	| "incomplete";

/** The badge a verdict carries: never a bare "Passed". */
export type ConnectionBadge = "wellFormed" | "problem" | "reached" | "notReached";

/**
 * The verdict for one provider's result. "Reached" is claimed only for OIDC and only when the
 * discovery document was fetched; a SAML result is about the stored details alone.
 */
export function connectionVerdict(type: SsoProviderType, result: SsoTestResult): ConnectionVerdict {
	if (result.checks.some((c) => c.id === "config")) return "incomplete";
	if (type === "saml") return result.ok ? "samlWellFormed" : "samlProblem";
	const discovery = result.checks.find((c) => c.id === "discovery");
	if (!discovery?.ok) return "oidcNotReached";
	return result.ok ? "oidcReached" : "oidcReachedProblem";
}

/** The badge of a verdict and whether it is the good tier. */
export function verdictBadge(verdict: ConnectionVerdict): { badge: ConnectionBadge; ok: boolean } {
	switch (verdict) {
		case "samlWellFormed":
			return { badge: "wellFormed", ok: true };
		case "oidcReached":
			return { badge: "reached", ok: true };
		case "oidcNotReached":
			return { badge: "notReached", ok: false };
		default:
			return { badge: "problem", ok: false };
	}
}

/** The check ids the port reports, each with a translated label. */
export const CHECK_IDS = [
	"cert",
	"entrypoint",
	"discovery",
	"authorization_endpoint",
	"token_endpoint",
	"jwks_uri",
	"issuer",
	"config",
] as const;

/** A check id the console has a label for. */
export type KnownCheckId = (typeof CHECK_IDS)[number];

/** Whether `id` is one of {@link CHECK_IDS}. */
export function isKnownCheck(id: string): id is KnownCheckId {
	return CHECK_IDS.some((known) => known === id);
}

/**
 * A check detail the port writes in English, as a translatable message when it is one of the port's
 * fixed phrases; anything else (a URL, an HTTP status, a network error) is data and is shown as is.
 */
export type CheckDetail =
	| { key: "certValidUntil" | "certExpired"; date: string }
	| { key: "certUnreadable" | "notHttps" | "missingFromDocument" }
	| { key: null; raw: string };

/** Reads one of the port's fixed detail phrases; the raw text when it is not one. */
export function checkDetail(detail: string): CheckDetail {
	const valid = /^valid until (\d{4}-\d{2}-\d{2})$/.exec(detail);
	if (valid?.[1]) return { key: "certValidUntil", date: valid[1] };
	const expired = /^EXPIRED on (\d{4}-\d{2}-\d{2})$/.exec(detail);
	if (expired?.[1]) return { key: "certExpired", date: expired[1] };
	if (detail === "could not be parsed") return { key: "certUnreadable" };
	if (detail === "must be an https:// URL") return { key: "notHttps" };
	if (detail === "missing from the discovery document") return { key: "missingFromDocument" };
	return { key: null, raw: detail };
}
