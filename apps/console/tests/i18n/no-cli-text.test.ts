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
// It reads three places. The message catalogues, where only the `cli` namespace may match. The
// source under `components/`, where a command hard-coded into a page is the same defect; there each
// file that still shows one is a row in COMPONENT_EXCEPTIONS with its reason and its exact count, so
// a NEW one fails, and a removed one fails until its row goes too. And the source under `lib/`, kept
// the same way in LIB_EXCEPTIONS, because a sentence built there can reach a page as well: the
// cluster drawer's copyable kubeconfig row and the gitops-bump refusal both did.
//
// In `lib/` only the command form (`alethia <verb>`) is read. An `ALETHIA_*` name there is the code
// reading its own configuration (`process.env.ALETHIA_…`, 200-odd lines), which no person is told to
// type; reading it would bury the one sentence that matters under rows that never change.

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

/** The command form alone, for `lib/` (see the header: an `ALETHIA_*` name there is configuration). */
const CLI_COMMAND = /\balethia [a-z]/;

const COMPONENTS = join(__dirname, "../../components");
const LIB = join(__dirname, "../../lib");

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

/**
 * Files under `lib/` whose text names a command, each with where that text goes and how many lines.
 * Most is answered to the CLI, an agent or a developer, who do type commands; the rows marked
 * "console" are the ones a page shows, and each names what replaces it.
 */
const LIB_EXCEPTIONS: Readonly<Record<string, { lines: number; reason: string }>> = {
	"clusters/kubeconfig-access.ts": {
		lines: 2,
		reason: "Console: the cluster drawer's copyable kubeconfig row, which `alethia cluster get` prints too. The Clusters redesign replaces it.",
	},
	"addons/gitops-bump/service.ts": {
		lines: 1,
		reason: "Console, CLI and MCP: the refusal's \"(alethia login)\". Waits on the agent-surface decision.",
	},
	"seed/catalog.ts": {
		lines: 2,
		reason: "The demo data's job logs, which echo the command the runner ran, as a real log does.",
	},
	"evidence/export-bundle.ts": {
		lines: 1,
		reason: "The README inside an exported evidence bundle, read by an auditor offline, outside the console.",
	},
	"auth/cli-device-code.ts": {
		lines: 1,
		reason: "A refusal answered to the CLI during its own device sign-in.",
	},
	"cli/version.ts": { lines: 1, reason: "The update hint answered to an outdated CLI." },
	"openapi/document.ts": { lines: 2, reason: "The API reference, for developers: how a device-login token is obtained." },
	"openapi/operations.ts": { lines: 1, reason: "The API reference: which CLI command reads this operation." },
	"ai/agent-discovery/documents.ts": { lines: 1, reason: "Instructions published for coding agents, which run the CLI." },
	"ai/mcp/surface.ts": { lines: 2, reason: "MCP tool descriptions, read by an agent: the CLI command each tool matches." },
	"ai/mcp/identity/audit-stream.ts": { lines: 1, reason: "An MCP tool description: the CLI command it matches." },
	"ai/mcp/identity/scim.ts": { lines: 1, reason: "An MCP tool description: the CLI command it matches." },
	"git/pr-loop/summary.ts": {
		lines: 1,
		reason: "A comment on the developer's pull request on GitHub, where the CLI is the tool at hand.",
	},
};

/** Every .ts/.tsx file under `dir`, recursively, as paths relative to `root`. */
function sources(dir: string, root: string = dir): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path, root);
		return /\.tsx?$/.test(entry.name) ? [relative(root, path)] : [];
	});
}

/** A line that is a comment (`//`, `/*` or a JSDoc ` * `), which no person sees on a page. */
function isComment(line: string): boolean {
	return /^\s*(\/\/|\/\*|\*)/.test(line);
}

/** How many non-comment lines of each file under `root` match `pattern`, for the files with any. */
function matchesUnder(root: string, pattern: RegExp): Record<string, number> {
	const out: Record<string, number> = {};
	for (const file of sources(root)) {
		const lines = readFileSync(join(root, file), "utf8")
			.split("\n")
			.filter((line) => !isComment(line) && pattern.test(line));
		if (lines.length > 0) out[file] = lines.length;
	}
	return out;
}

/** An exceptions table as `file → lines`, the shape {@link matchesUnder} answers in. */
function counts(table: Readonly<Record<string, { lines: number }>>): Record<string, number> {
	return Object.fromEntries(Object.entries(table).map(([file, row]) => [file, row.lines]));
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
		expect(matchesUnder(COMPONENTS, CLI_TEXT)).toEqual(counts(COMPONENT_EXCEPTIONS));
	});

	it("lib/: only the recorded files name a command, each exactly as often as recorded", () => {
		expect(matchesUnder(LIB, CLI_COMMAND)).toEqual(counts(LIB_EXCEPTIONS));
	});

	it("lib/'s matcher reads a command and leaves configuration names alone", () => {
		expect(CLI_COMMAND.test("Sign in as yourself (alethia login).")).toBe(true);
		expect(CLI_COMMAND.test("process.env.ALETHIA_STORAGE_BUCKET")).toBe(false);
	});
});
