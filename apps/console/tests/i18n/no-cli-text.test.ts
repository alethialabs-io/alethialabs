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
// It reads two places. The message catalogues, where only the `cli` namespace may match. And the
// source under `components/`, where a command hard-coded into a page is the same defect; there each
// file that still shows one is a row in COMPONENT_EXCEPTIONS with its reason and its exact count, so
// a NEW one fails, and a removed one fails until its row goes too.
//
// Two exceptions are not in `components/` and are not read here, because `lib/` is mostly text the
// CLI and the API answer with: the cluster drawer's copyable `alethia cluster kubeconfig` row
// (`lib/clusters/kubeconfig-access.ts`, which `alethia cluster get` prints from too; the Clusters
// redesign replaces it) and the gitops-bump refusal's "(alethia login)"
// (`lib/addons/gitops-bump/service.ts`, also returned to the CLI and MCP; waits on the agent-surface
// decision).

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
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

const COMPONENTS = join(__dirname, "../../components");

/**
 * Files under `components/` that still show a command, each with why and how many lines. The count
 * is exact in both directions: a new line fails, and so does a fixed one whose row was not lowered.
 */
const COMPONENT_EXCEPTIONS: Readonly<Record<string, { lines: number; reason: string }>> = {
	"onboarding/setup-steps.ts": {
		lines: 9,
		reason: "The setup guide: each step offers the CLI command beside the console action, by design.",
	},
	"runners/add-runner-dialog.tsx": {
		lines: 3,
		reason: "The one-time runner credentials, shown as the start snippet. The Runners redesign replaces it.",
	},
	"connectors/connect-flows.tsx": {
		lines: 1,
		reason: "An agent connects from its own side with `alethia agent setup`. Waits on the onboarding/agent-surface decision.",
	},
	"settings/license/license-copy.ts": {
		lines: 1,
		reason: "A self-hosted license is installed in the instance's environment as ALETHIA_LICENSE_KEY; the page hands that line to the operator.",
	},
	"connectors/github-app-setup.tsx": {
		lines: 1,
		reason: "Self-hosted GitHub App setup names ALETHIA_INSTANCE_ADMINS for the operator (signed off as drawn, G8).",
	},
};

/** Every .ts/.tsx file under a directory, recursively, as paths relative to `components/`. */
function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.tsx?$/.test(entry.name) ? [relative(COMPONENTS, path)] : [];
	});
}

/** A line that is a comment (`//`, `/*` or a JSDoc ` * `), which no person sees on a page. */
function isComment(line: string): boolean {
	return /^\s*(\/\/|\/\*|\*)/.test(line);
}

/** How many non-comment lines of each `components/` file match, for the files with any. */
function componentMatches(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const file of sources(COMPONENTS)) {
		const lines = readFileSync(join(COMPONENTS, file), "utf8")
			.split("\n")
			.filter((line) => !isComment(line) && CLI_TEXT.test(line));
		if (lines.length > 0) out[file] = lines.length;
	}
	return out;
}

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

	it("components/: only the recorded files show a command, each exactly as often as recorded", () => {
		const expected = Object.fromEntries(Object.entries(COMPONENT_EXCEPTIONS).map(([file, row]) => [file, row.lines]));
		expect(componentMatches()).toEqual(expected);
	});
});
