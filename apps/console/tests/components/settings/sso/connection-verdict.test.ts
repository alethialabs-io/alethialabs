// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT A CONNECTION TEST MAY CLAIM, per provider type, in English and Bulgarian.
//
// The enterprise port's SAML test reads the stored certificate and sign-on URL and makes no network
// call, so a made-up provider "passes" it. A real-data look (2027-01-01) found the modal saying
// "Alethia reached the provider… Passed" for exactly that. These pin the rule: "reached" only for an
// OIDC provider whose discovery document was fetched; a SAML result speaks of the stored details and
// says Alethia did not contact the provider; no badge is a bare "Passed".

import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import type { SsoTestResult } from "@/app/server/actions/sso";
import {
	checkDetail,
	connectionVerdict,
	type ConnectionVerdict,
	verdictBadge,
} from "@/components/settings/sso/connection-verdict";
import { LOCALES } from "@/i18n/locales";
import { MESSAGES } from "@/i18n/messages";

/** A result made of checks `[id, ok]`. */
function result(...checks: Array<[string, boolean]>): SsoTestResult {
	return {
		ok: checks.every(([, ok]) => ok),
		checks: checks.map(([id, ok]) => ({ id, label: id, ok, detail: "" })),
	};
}

const SAML_OK = result(["cert", true], ["entrypoint", true]);
const SAML_BAD = result(["cert", false], ["entrypoint", true]);
const OIDC_OK = result(["discovery", true], ["authorization_endpoint", true], ["token_endpoint", true], ["jwks_uri", true], ["issuer", true]);
const OIDC_MISMATCH = result(["discovery", true], ["authorization_endpoint", true], ["token_endpoint", true], ["jwks_uri", true], ["issuer", false]);
const OIDC_UNREACHED = result(["discovery", false]);
const INCOMPLETE = result(["config", false]);

describe("connectionVerdict", () => {
	it("SAML: the stored details, never reached", () => {
		expect(connectionVerdict("saml", SAML_OK)).toBe("samlWellFormed");
		expect(connectionVerdict("saml", SAML_BAD)).toBe("samlProblem");
	});

	it("OIDC: reached only when the discovery document was fetched", () => {
		expect(connectionVerdict("oidc", OIDC_OK)).toBe("oidcReached");
		expect(connectionVerdict("oidc", OIDC_MISMATCH)).toBe("oidcReachedProblem");
		expect(connectionVerdict("oidc", OIDC_UNREACHED)).toBe("oidcNotReached");
	});

	it("a provider with no stored configuration is incomplete, whatever its type", () => {
		expect(connectionVerdict("unknown", INCOMPLETE)).toBe("incomplete");
		expect(connectionVerdict("saml", INCOMPLETE)).toBe("incomplete");
	});

	it("only an OIDC fetch earns the Reached badge; nothing earns a bare Passed", () => {
		expect(verdictBadge("samlWellFormed")).toEqual({ badge: "wellFormed", ok: true });
		expect(verdictBadge("oidcReached")).toEqual({ badge: "reached", ok: true });
		expect(verdictBadge("oidcNotReached")).toEqual({ badge: "notReached", ok: false });
		expect(verdictBadge("oidcReachedProblem").badge).toBe("problem");
		expect(verdictBadge("samlProblem").badge).toBe("problem");
	});
});

describe("checkDetail reads the port's fixed phrases and leaves data alone", () => {
	it("maps each phrase, and passes a URL or status through", () => {
		expect(checkDetail("valid until 2027-01-31")).toEqual({ key: "certValidUntil", date: "2027-01-31" });
		expect(checkDetail("EXPIRED on 2026-05-01")).toEqual({ key: "certExpired", date: "2026-05-01" });
		expect(checkDetail("could not be parsed")).toEqual({ key: "certUnreadable" });
		expect(checkDetail("must be an https:// URL")).toEqual({ key: "notHttps" });
		expect(checkDetail("missing from the discovery document")).toEqual({ key: "missingFromDocument" });
		expect(checkDetail("https://idp.example.com/saml/sso")).toEqual({ key: null, raw: "https://idp.example.com/saml/sso" });
	});
});

/** What each locale must and must not say about a SAML test (no network call). */
const SAML_WORDING: Record<(typeof LOCALES)[number], { reached: RegExp; notContacted: RegExp }> = {
	en: { reached: /\breached\b/i, notContacted: /did not contact the provider/ },
	bg: { reached: /достигна/i, notContacted: /не се е свързала с доставчика/ },
};

describe.each(LOCALES)("%s: the words say only what was checked", (locale) => {
	const t = createTranslator({
		locale,
		messages: MESSAGES[locale],
		namespace: "access.sso.test",
		onError: (error) => {
			throw error;
		},
	});
	const wording = SAML_WORDING[locale];

	it("a SAML result never says reached, and says the provider was not contacted", () => {
		for (const v of ["samlWellFormed", "samlProblem"] as const satisfies readonly ConnectionVerdict[]) {
			expect(t(`verdict.${v}`)).not.toMatch(wording.reached);
		}
		expect(t("intro.saml")).not.toMatch(wording.reached);
		expect(t("badge.wellFormed")).not.toMatch(wording.reached);
		expect(t("proof.saml")).toMatch(wording.notContacted);
	});

	it("an OIDC result says reached only in the verdicts that fetched the document", () => {
		expect(t("verdict.oidcReached")).toMatch(wording.reached);
		expect(t("verdict.oidcReachedProblem")).toMatch(wording.reached);
	});

	it("every verdict and badge has its message", () => {
		for (const v of ["samlWellFormed", "samlProblem", "oidcReached", "oidcReachedProblem", "oidcNotReached", "incomplete"] as const) {
			expect(t(`verdict.${v}`).length).toBeGreaterThan(0);
		}
		for (const b of ["wellFormed", "problem", "reached", "notReached"] as const) {
			expect(t(`badge.${b}`)).not.toMatch(/^(Passed|Успешна)$/);
		}
	});
});
