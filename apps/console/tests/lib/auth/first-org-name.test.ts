// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The first organization's prefilled name (founder ruling 2026-12-29, F3): a company address names
// the company, anything else names the person. The onboarding form asks for it once, prefilled.

import { describe, expect, it } from "vitest";
import { companyLabel, firstOrgName, isPersonalMailDomain } from "@/lib/auth/first-org-name";

describe("firstOrgName", () => {
	it("names the company for a company address", () => {
		expect(firstOrgName({ email: "dana@acme.example", name: "Dana Okoye" })).toEqual({
			name: "Acme",
			slugSource: "acme",
			from: "company",
		});
		expect(firstOrgName({ email: "dana@mail.acme-labs.io", name: "Dana" }).name).toBe("Acme Labs");
		expect(firstOrgName({ email: "dana@acme.co.uk", name: "Dana" }).name).toBe("Acme");
	});

	it("names the person for a personal address", () => {
		expect(firstOrgName({ email: "dana.okoye@gmail.com", name: "Dana Okoye", username: "dokoye" })).toEqual({
			name: "Dana Okoye",
			slugSource: "dokoye",
			from: "person",
		});
		expect(firstOrgName({ email: "dana@yahoo.co.uk", name: "Dana Okoye" }).name).toBe("Dana Okoye");
	});

	it("falls back from a missing or address-shaped name to the username, then the local part", () => {
		expect(firstOrgName({ email: "dana@gmail.com", name: "dana@gmail.com", username: "dokoye" }).name).toBe("dokoye");
		expect(firstOrgName({ email: "dana@gmail.com", name: null }).name).toBe("dana");
	});

	it("names the person, not the company, when an invitation is waiting for the address", () => {
		expect(firstOrgName({ email: "mei@acme.example", name: "Mei Lin" }, true)).toMatchObject({ name: "Mei Lin", from: "person" });
	});

	it("never says \"'s Org\"", () => {
		expect(firstOrgName({ email: "x@gmail.com", name: "X" }).name).not.toContain("'s Org");
	});
});

describe("the domain rules", () => {
	it("knows the personal services, whatever their country suffix", () => {
		expect(isPersonalMailDomain("gmail.com")).toBe(true);
		expect(isPersonalMailDomain("hotmail.it")).toBe(true);
		expect(isPersonalMailDomain("abv.bg")).toBe(true);
		expect(isPersonalMailDomain("acme.example")).toBe(false);
	});

	it("takes the label before the public suffix", () => {
		expect(companyLabel("acme.io")).toBe("acme");
		expect(companyLabel("eu.mail.acme.com")).toBe("acme");
		expect(companyLabel("acme.com.au")).toBe("acme");
		expect(companyLabel("localhost")).toBeNull();
	});
});
