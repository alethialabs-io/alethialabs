// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A console page does not tell a person to type a CLI command (founder ruling, feedback system
// #10094). A console sentence says what happens in plain words, and a docs link carries the command
// for the person who wants it. That covers both an `alethia <verb>` line and an `ALETHIA_*` setting
// name, which is a command for whoever runs the instance.
//
// Only the CLI hand-off is allowed: the `cli` namespace is the page `alethia login` opens, and it
// has to quote the command that brought the person there. Any other match is a sentence to rewrite,
// not a row to add here.
//
// This reads the message catalogues only. A command hard-coded in a component is not seen here;
// `components/runners/add-runner-dialog.tsx` (the runner's one-time credentials) and
// `components/connectors/connect-flows.tsx` (an agent's setup command) are hand-off surfaces that
// show one on purpose.

import { describe, expect, it } from "vitest";
import { MESSAGES } from "@/i18n/messages";
import { LOCALES } from "@/i18n/locales";

type Tree = { readonly [key: string]: string | Tree };

/** Every leaf of a catalogue as `dotted.key → message`. */
function flatten(tree: Tree, prefix = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const [key, value] of Object.entries(tree)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (typeof value === "string") out.set(path, value);
		else for (const [k, v] of flatten(value, path)) out.set(k, v);
	}
	return out;
}

/** A CLI command (`alethia login`) or an instance setting name (`ALETHIA_TOKEN`). */
const CLI_TEXT = /\balethia [a-z]|\bALETHIA_[A-Z]/;

/** The namespaces that may quote a command: the CLI sign-in hand-off. */
const ALLOWED_NAMESPACES: ReadonlySet<string> = new Set(["cli"]);

describe("console messages carry no CLI command text", () => {
	it("the matcher sees a command and a setting name, and not the product name", () => {
		expect(CLI_TEXT.test("Run alethia login again.")).toBe(true);
		expect(CLI_TEXT.test("Set ALETHIA_TOKEN.")).toBe(true);
		expect(CLI_TEXT.test("Alethia stores a fingerprint.")).toBe(false);
		expect(CLI_TEXT.test("the Alethia CLI")).toBe(false);
	});

	for (const locale of LOCALES) {
		it(`${locale}: no message outside the CLI hand-off names a command`, () => {
			const found = [...flatten(MESSAGES[locale])]
				.filter(([key, message]) => !ALLOWED_NAMESPACES.has(key.split(".")[0] ?? "") && CLI_TEXT.test(message))
				.map(([key]) => key);
			expect(found).toEqual([]);
		});
	}
});
