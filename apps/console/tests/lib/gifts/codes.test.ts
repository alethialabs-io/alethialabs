// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The one-time codes (lib/gifts/codes.ts): shape, the typed-back normaliser, the keyed hash, and the
// once-per-person key.

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { normaliseTrialEmail } from "@/lib/billing/trial/ceilings";
import { codeHash, generateCode, normalisePersonEmail, parseCode, personKey, personKeys } from "@/lib/gifts/codes";

const SECRET = "test-secret-at-least-32-characters-long";

describe("generateCode / parseCode", () => {
	it("writes a prefix and four groups of five Crockford characters", () => {
		const code = generateCode("gift");
		expect(code).toMatch(/^GIFT(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
		expect(generateCode("pass")).toMatch(/^PASS-/);
	});

	it("never repeats across many draws", () => {
		const seen = new Set(Array.from({ length: 500 }, () => generateCode("gift")));
		expect(seen.size).toBe(500);
	});

	it("reads back what a person types: case, spaces, hyphens and look-alikes", () => {
		const code = generateCode("pass");
		const parsed = parseCode(code);
		expect(parsed?.kind).toBe("pass");
		const typed = ` ${code.toLowerCase().replace(/-/g, " ")} `;
		expect(parseCode(typed)).toEqual(parsed);
		expect(parseCode("GIFT-0000O-1111I-LLLL0-00000")).toEqual({ kind: "gift", body: "00000111111111000000" });
	});

	it("refuses an unknown prefix, a short body and a letter outside the alphabet", () => {
		expect(parseCode("COUP-00000-00000-00000-00000")).toBeNull();
		expect(parseCode("GIFT-00000-00000")).toBeNull();
		expect(parseCode("GIFT-0000U-00000-00000-00000")).toBeNull();
		expect(parseCode("")).toBeNull();
	});
});

describe("codeHash", () => {
	it("is stable for one code, differs by kind, and depends on the secret", () => {
		const body = "ABCDEFGHJKMNPQRSTVWX";
		const gift = codeHash({ kind: "gift", body }, SECRET);
		expect(codeHash({ kind: "gift", body }, SECRET)).toBe(gift);
		expect(codeHash({ kind: "pass", body }, SECRET)).not.toBe(gift);
		expect(codeHash({ kind: "gift", body }, `${SECRET}x`)).not.toBe(gift);
		expect(gift).not.toContain(body);
	});
});

describe("personKey", () => {
	it("is one key per person: case and +suffix do not make a new one", () => {
		const key = personKey("Ana@Example.com", SECRET);
		expect(key).toHaveLength(32);
		expect(personKey("ana+again@example.com", SECRET)).toBe(key);
		expect(personKey("bob@example.com", SECRET)).not.toBe(key);
	});

	it("is null for something that is not an address", () => {
		expect(personKey("not-an-address", SECRET)).toBeNull();
		expect(personKey(null, SECRET)).toBeNull();
	});

	it("is one key for every spelling Gmail delivers to one mailbox (#8084)", () => {
		const key = personKey("ana.bell@gmail.com", SECRET);
		for (const spelling of ["anabell@gmail.com", "A.N.A.Bell@Gmail.com", "ana.bell+promo@googlemail.com", "anabell@googlemail.com"]) {
			expect(personKey(spelling, SECRET)).toBe(key);
		}
		expect(personKey("ana.bel@gmail.com", SECRET)).not.toBe(key);
	});

	it("keeps dots for every other domain", () => {
		expect(personKey("ana.bell@example.com", SECRET)).not.toBe(personKey("anabell@example.com", SECRET));
		// A domain that merely ends in gmail.com is not Gmail.
		expect(personKey("ana.bell@notgmail.com", SECRET)).not.toBe(personKey("anabell@notgmail.com", SECRET));
	});
});

describe("normalisePersonEmail", () => {
	it("is the trial normalisation, plus Gmail's dots and domain", () => {
		expect(normalisePersonEmail(" Ana.Bell+x@GoogleMail.com ")).toBe("anabell@gmail.com");
		expect(normalisePersonEmail("ana.bell@example.com")).toBe("ana.bell@example.com");
		expect(normalisePersonEmail("ana.bell@example.com")).toBe(normaliseTrialEmail("ana.bell@example.com"));
	});

	it("is null for a Gmail local part of dots only, and for what is not an address", () => {
		expect(normalisePersonEmail("...@gmail.com")).toBeNull();
		expect(normalisePersonEmail("not-an-address")).toBeNull();
		expect(normalisePersonEmail(undefined)).toBeNull();
	});
});

describe("personKeys", () => {
	it("is only the current key when the older normalisation gives the same address", () => {
		expect(personKeys("ana@example.com", SECRET)).toEqual({
			current: personKey("ana@example.com", SECRET),
			all: [personKey("ana@example.com", SECRET)],
		});
		expect(personKeys("anabell@gmail.com", SECRET)?.all).toHaveLength(1);
	});

	it("adds the key a redemption before #8084 was recorded under, for a Gmail spelling that changed", () => {
		const keys = personKeys("Ana.Bell@googlemail.com", SECRET);
		expect(keys?.current).toBe(personKey("anabell@gmail.com", SECRET));
		// The pre-#8084 key: the old normaliser (lower-cased, +suffix dropped), same purpose prefix.
		const legacy = createHmac("sha256", SECRET).update("guest-pass-person|ana.bell@googlemail.com").digest("hex").slice(0, 32);
		expect(keys?.all).toEqual([keys?.current, legacy]);
	});

	it("is null exactly when personKey is", () => {
		expect(personKeys("not-an-address", SECRET)).toBeNull();
		expect(personKeys("...@gmail.com", SECRET)).toBeNull();
	});
});
