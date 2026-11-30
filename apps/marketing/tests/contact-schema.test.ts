// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
	DEFAULT_COUNTRY,
	visitorCountry,
	contactLeadSchema,
	normalizeWebsite,
	parseContactTopic,
	type ContactLeadInput,
} from "../lib/validations/contact.schema";

/** A submission that passes for every topic once the topic's own fields are added. */
function lead(overrides: Partial<ContactLeadInput>): Partial<ContactLeadInput> {
	return {
		topic: "other",
		email: "jordan@acme.com",
		name: "Jordan Rivera",
		country: "BG",
		consent: true,
		...overrides,
	};
}

/** The paths of every issue a parse reported, for asserting which field failed. */
function failedPaths(input: Partial<ContactLeadInput>): string[] {
	const result = contactLeadSchema.safeParse(input);
	return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
}

describe("parseContactTopic", () => {
	it("accepts each known topic", () => {
		expect(parseContactTopic("demo")).toBe("demo");
		expect(parseContactTopic("services")).toBe("services");
		expect(parseContactTopic("other")).toBe("other");
	});

	it("falls back on a missing, unknown or differently cased value", () => {
		expect(parseContactTopic(undefined)).toBe("demo");
		expect(parseContactTopic("sales")).toBe("demo");
		expect(parseContactTopic("Services")).toBe("demo");
		expect(parseContactTopic("nope", "services")).toBe("services");
		// Enterprise has its own form (/contact/sales), so it is no longer a topic here.
		expect(parseContactTopic("enterprise")).toBe("demo");
	});

	it("reads the first value of a repeated parameter", () => {
		expect(parseContactTopic(["services", "demo"])).toBe("services");
	});
});

describe("contactLeadSchema topic rules", () => {
	it("asks nothing extra for 'Something else'", () => {
		expect(failedPaths(lead({ topic: "other" }))).toEqual([]);
	});

	it("requires a company size, but no product interest, for a services project", () => {
		expect(failedPaths(lead({ topic: "services" }))).toEqual(["companySize"]);
		expect(failedPaths(lead({ topic: "services", companySize: "11–50" }))).toEqual([]);
	});

	it("requires both company size and product interest for a demo", () => {
		expect(failedPaths(lead({ topic: "demo" })).sort()).toEqual(["companySize", "interest"]);
		expect(
			failedPaths(lead({ topic: "demo", companySize: "51–200", interest: "Enterprise governance" })),
		).toEqual([]);
	});

	it("refuses an unknown topic", () => {
		const result = contactLeadSchema.safeParse({ ...lead({}), topic: "sales" });
		expect(result.success).toBe(false);
	});
});

describe("visitorCountry", () => {
	it("uses a real ISO alpha-2 code from cf-ipcountry, upper-cased", () => {
		expect(visitorCountry("de")).toBe("DE");
		expect(visitorCountry(" IT ")).toBe("IT");
	});

	it("falls back to the default for missing, unknown, Tor and malformed values", () => {
		for (const header of [null, "", "XX", "T1", "DEU", "1A", "d"]) {
			expect(visitorCountry(header)).toBe(DEFAULT_COUNTRY);
		}
	});
});

describe("normalizeWebsite", () => {
	it("adds https to an address typed without a scheme", () => {
		expect(normalizeWebsite("acme.com")).toBe("https://acme.com/");
		expect(normalizeWebsite("  www.acme.com/eu ")).toBe("https://www.acme.com/eu");
	});

	it("keeps an address that already has http or https", () => {
		expect(normalizeWebsite("http://acme.com")).toBe("http://acme.com/");
		expect(normalizeWebsite("https://acme.com/x")).toBe("https://acme.com/x");
	});

	it("refuses what is not a public web address", () => {
		expect(normalizeWebsite("")).toBeUndefined();
		expect(normalizeWebsite("acme")).toBeUndefined();
		expect(normalizeWebsite("ftp://acme.com")).toBeUndefined();
		expect(normalizeWebsite("javascript:alert(1)")).toBeUndefined();
	});
});

describe("contactLeadSchema website", () => {
	it("accepts an address without a scheme, and an empty one", () => {
		expect(failedPaths(lead({ website: "acme.com" }))).toEqual([]);
		expect(failedPaths(lead({ website: "" }))).toEqual([]);
	});

	it("names the website field when the address is not usable", () => {
		expect(failedPaths(lead({ website: "not a site" }))).toEqual(["website"]);
	});
});
