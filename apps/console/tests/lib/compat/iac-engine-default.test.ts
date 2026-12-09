// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's default engine version is the engine the runner applies (#9054).
//
// The console hard-coded "1.11.4" as the default in five places, and that engine never ran: the
// runner applies the OpenTofu the compat matrix's engine catalog names as its default (and records
// as the `tofu` coupling). These tests hold the default to the catalog and the coupling, the matrix
// to the Go const the runner reads, and every console source file to the one helper, so a literal
// cannot creep back in as a default.
//
// Test fixtures that pass an engine version as INPUT data are not defaults and are not scanned: the
// scan covers the console's source directories and skips `tests/`.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { MATRIX } from "@/lib/compat";
import { DEFAULT_IAC_VERSION, defaultTofuVersion } from "@/lib/compat/iac-engine";
import { createProjectBody } from "@/lib/validations/cli-request-bodies";

/** The console app root. */
const CONSOLE_ROOT = resolve(__dirname, "../../..");
/** The repository root. */
const REPO_ROOT = resolve(CONSOLE_ROOT, "../..");

/** The console source directories a default could be written in. `tests/` is deliberately absent. */
const SOURCE_DIRS = ["app", "components", "e2e", "hooks", "lib", "types", "emails", "scripts"];
/** Directory names never descended into. */
const SKIP_DIRS = new Set(["node_modules", ".next", "generated", "coverage"]);
/** Source file extensions read. */
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|mjs)$/;

/**
 * A line that sets an engine version from a literal: a field or constant named for the IaC version
 * (`iac_version`, `iacVersion`, `DEFAULT_IAC_VERSION`, `tofu_version`, `TOFU_VERSION`; any case,
 * any prefix) followed, on the same line, by a quoted dotted version. `.default("1.9.0")` next to the name is caught by the same shape.
 */
const HARDCODED_ENGINE_DEFAULT =
	/(?:iac|tofu)_?version\b[^\n]*?["'`]v?\d+\.\d+(?:\.\d+)?["'`]/i;

/** List every source file under `dir`, recursively. */
function walk(dir: string, out: string[] = []): string[] {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (SKIP_DIRS.has(name)) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (SOURCE_EXT.test(name)) out.push(path);
	}
	return out;
}

/** Every `file:line` in the console sources that hard-codes an engine version. */
function hardcodedDefaults(): { files: string[]; hits: string[] } {
	const files = SOURCE_DIRS.flatMap((d) => walk(join(CONSOLE_ROOT, d)));
	const hits: string[] = [];
	for (const file of files) {
		readFileSync(file, "utf8")
			.split("\n")
			.forEach((line, i) => {
				if (HARDCODED_ENGINE_DEFAULT.test(line)) hits.push(`${relative(CONSOLE_ROOT, file)}:${i + 1}: ${line.trim()}`);
			});
	}
	return { files: files.map((f) => relative(CONSOLE_ROOT, f)), hits };
}

describe("the console's default engine version", () => {
	it("is the engine catalog's default", () => {
		const opentofu = MATRIX.engines.find((e) => e.id === "opentofu");
		expect(opentofu?.default).toBeTruthy();
		expect(DEFAULT_IAC_VERSION).toBe(opentofu?.default);
	});

	it("is the compat matrix's tofu coupling", () => {
		const tofu = MATRIX.static_couplings.find((c) => c.id === "tofu");
		expect(tofu?.value).toBeTruthy();
		expect(DEFAULT_IAC_VERSION).toBe(tofu?.value);
	});

	it("is the OpenTofu the runner applies (the Go const)", () => {
		const goSrc = readFileSync(join(REPO_ROOT, "packages/core/tofu/tofu.go"), "utf8");
		const m = goSrc.match(/^const DefaultIaCVersion = "([^"]+)"/m);
		expect(m?.[1]).toBeTruthy();
		expect(DEFAULT_IAC_VERSION).toBe(m?.[1]);
	});

	it("is what a CLI project create stores when the caller pins nothing", () => {
		const body = createProjectBody.parse({ project_name: "p", region: "eu-central-1" });
		expect(body.iac_version).toBe(DEFAULT_IAC_VERSION);
	});

	it("refuses a matrix with no opentofu catalog instead of storing an empty version", () => {
		const opentofu = MATRIX.engines.find((e) => e.id === "opentofu");
		if (!opentofu) throw new Error("the shipped matrix has no opentofu catalog");
		expect(() => defaultTofuVersion({ engines: [] })).toThrow(/opentofu/);
		expect(() => defaultTofuVersion({ engines: [{ ...opentofu, default: "" }] })).toThrow(/opentofu/);
		expect(() => defaultTofuVersion({ engines: [{ ...opentofu, id: "terraform" }] })).toThrow(/opentofu/);
	});
});

describe("no console source file hard-codes an engine default", () => {
	it("the matcher recognises the shapes it guards against (positive control)", () => {
		const caught = [
			`iac_version: "1.11.4",`,
			`const DEFAULT_IAC_VERSION = "1.11.4";`,
			`iac_version: z.string().min(1).default("1.9.0"),`,
			`iacVersion: '1.8.0'`,
			`tofu_version: "1.8.3",`,
		];
		const passed = [
			`iac_version: DEFAULT_IAC_VERSION,`,
			`iac_version: z.string().min(1).default(DEFAULT_IAC_VERSION),`,
			`k8s_version: "1.31",`,
		];
		expect(caught.filter((line) => !HARDCODED_ENGINE_DEFAULT.test(line))).toEqual([]);
		expect(passed.filter((line) => HARDCODED_ENGINE_DEFAULT.test(line))).toEqual([]);
	});

	it("scans the files that used to carry the literal", () => {
		const { files } = hardcodedDefaults();
		for (const f of [
			"lib/validations/cli-request-bodies.ts",
			"components/create-project/templates.ts",
			"components/design-project/canvas/graph/node-registry.ts",
			"components/design-project/source-project.ts",
			"lib/scanner/to-project.ts",
			"e2e/helpers/seed.ts",
		]) {
			expect(files).toContain(f);
		}
	});

	it("finds none", () => {
		expect(hardcodedDefaults().hits).toEqual([]);
	});
});
