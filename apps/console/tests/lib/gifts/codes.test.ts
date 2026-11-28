// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The one-time codes (lib/gifts/codes.ts): shape, the typed-back normaliser, the keyed hash, and the
// once-per-person key.

import { describe, expect, it } from "vitest";
import { codeHash, generateCode, parseCode, personKey } from "@/lib/gifts/codes";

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
});
