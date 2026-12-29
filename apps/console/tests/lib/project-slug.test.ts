// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { pickFreeSlug } from "@/lib/routing";
import {
	normalizeProjectName,
	projectNameProblem,
	projectSlug,
	projectSlugOrEmpty,
} from "@/lib/utils/slugify";

describe("projectSlugOrEmpty", () => {
	it.each([
		["Плащания", "plashtaniya"],
		["Shop Плащания", "shop-plashtaniya"],
		["Щъркел API 2", "shtarkel-api-2"],
		["Ψηφιακή Πύλη", "psifiaki-pyli"],
		["Straße", "strasse"],
		["ẞtraße", "sstrasse"],
		["Ærø Łódź Đakovo", "aero-lodz-dakovo"],
		["Қазақстан", "qazaqstan"],
		["\uFB01le", "file"],
		["½", "1-2"],
		["José's API", "joses-api"],
		["Acme Cloud", "acme-cloud"],
	])("%s → %s", (input, want) => {
		expect(projectSlugOrEmpty(input)).toBe(want);
	});

	it("gives an NFD-encoded name the same address as its NFC form", () => {
		for (const name of ["Май", "Ёлка", "Київ", "Й"]) {
			expect(projectSlugOrEmpty(name.normalize("NFD"))).toBe(projectSlugOrEmpty(name.normalize("NFC")));
		}
		expect(projectSlugOrEmpty("\u041c\u0430\u0438\u0306")).toBe("may");
	});

	it("is empty for a script it cannot transliterate, and projectSlug then takes the fallback", () => {
		for (const name of ["支付", "東京", "مرحبا", "שלום", "नमस्ते", "ქართული"]) expect(projectSlugOrEmpty(name)).toBe("");
		expect(projectSlug("支付")).toBe("project");
	});

	it("caps at 63", () => {
		expect(projectSlugOrEmpty("щ".repeat(30)).length).toBeLessThanOrEqual(63);
	});
});

describe("normalizeProjectName", () => {
	it("stores NFC, trimmed", () => {
		expect(normalizeProjectName("  \u041c\u0430\u0438\u0306 ")).toBe("Май");
	});
});

describe("projectNameProblem", () => {
	it.each([
		["Плащания", null],
		["Acme", null],
		["1", null],
		["Ψ", null],
		["", "empty"],
		["   ", "empty"],
		["\u3164", "invisible"],
		["\u0000a", "invisible"],
		["a\u202Eb", "invisible"],
		["ab\u200B", "invisible"],
		["a\u2028b", "invisible"],
		["支付", "no-address"],
		["@#$%", "no-address"],
		["🚀", "no-address"],
	])("%j → %s", (input, want) => {
		expect(projectNameProblem(input)).toBe(want);
	});
});

describe("pickFreeSlug", () => {
	it("keeps a suffixed slug within 63 characters", () => {
		const base = "a".repeat(63);
		const next = pickFreeSlug(base, [base]);
		expect(next).toBe(`${"a".repeat(61)}-2`);
		expect(next.length).toBeLessThanOrEqual(63);
	});

	it("does not leave a dash before the suffix when the cut lands on one", () => {
		const base = `${"a".repeat(60)}-bc`;
		expect(pickFreeSlug(base, [base])).toBe(`${"a".repeat(60)}-2`);
	});
});
