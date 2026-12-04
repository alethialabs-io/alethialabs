// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SECURITY_PAGE } from "./pages/security-text";

/*
 * The security.txt this package ships verbatim (static/.well-known/security.txt), served by the
 * site at /.well-known/security.txt. RFC 9116 makes two fields required (Contact, Expires) and says
 * Expires should be less than a year ahead, so a stale file is a defect. This test is the reminder:
 * it fails 30 days before the file expires, and then the fix is a new Expires date.
 */

const FILE = join(__dirname, "..", "static", ".well-known", "security.txt");
const DAY_MS = 24 * 60 * 60 * 1000;

/** The file's fields, in order, as name/value pairs; comments and blank lines are skipped. */
function fields(text: string): { name: string; value: string }[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))
		.map((line) => {
			const at = line.indexOf(": ");
			return { name: line.slice(0, at), value: line.slice(at + 2) };
		});
}

describe("security.txt (RFC 9116)", () => {
	const text = readFileSync(FILE, "utf8");
	const all = fields(text);
	const one = (name: string): string => {
		const found = all.filter((f) => f.name === name);
		expect(found, `${name} appears exactly once`).toHaveLength(1);
		return found[0]?.value ?? "";
	};

	it("names only fields RFC 9116 defines", () => {
		const known = ["Acknowledgments", "Canonical", "Contact", "Encryption", "Expires", "Hiring", "Policy", "Preferred-Languages"];
		for (const f of all) expect(known).toContain(f.name);
	});

	it("gives the same contact the security page gives", () => {
		const contact = one("Contact");
		expect(contact).toBe("mailto:security@alethialabs.io");
		const pageAddress = SECURITY_PAGE.cards
			.flatMap((card) => card.body)
			.find((run) => typeof run !== "string" && run.href.startsWith("mailto:"));
		expect(pageAddress && typeof pageAddress !== "string" ? pageAddress.href : null).toBe(contact);
	});

	it("expires in the future, less than a year ahead, and not within 30 days", () => {
		const expires = one("Expires");
		expect(expires).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
		const left = Date.parse(expires) - Date.now();
		expect(left, "Expires is less than 30 days away: set a new date, at most a year ahead").toBeGreaterThan(30 * DAY_MS);
		expect(left, "RFC 9116 asks for Expires less than a year ahead").toBeLessThan(365 * DAY_MS);
	});

	it("is served from the canonical HTTPS address and points at the disclosure policy", () => {
		expect(one("Canonical")).toBe("https://alethialabs.io/.well-known/security.txt");
		expect(one("Policy")).toBe("https://alethialabs.io/security");
		expect(one("Preferred-Languages")).toBe("en, bg");
	});
});
