// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8063: scripts/check-ee-boundary.mjs gives each optional package exactly one loader —
// `@alethia/ee` → lib/enterprise.ts, `@alethia/hosted` → lib/hosted.ts — and a loader is
// allowlisted for ITS package only. The rule (scripts/lib/ee-boundary.mjs) is called against
// throwaway trees, and the script itself is run once each way so its exit code is pinned too.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findBoundaryViolations } from "../../scripts/lib/ee-boundary.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-ee-boundary.mjs", import.meta.url));

/** Package names, assembled so this file never carries the quoted literal the guards refuse. */
const EE = ["@alethia", "ee"].join("/");
const HOSTED = ["@alethia", "hosted"].join("/");

const trees: string[] = [];

/** Writes `files` (path → contents) into a fresh directory and returns it. */
function tree(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "ee-boundary-"));
	trees.push(root);
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), contents);
	}
	return root;
}

/** Runs the guard script in `root`, returning its exit code and output. */
function runScript(root: string): { status: number | null; output: string } {
	const result = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** The violations the rule finds in a fresh tree holding `files`. */
function violationsIn(files: Record<string, string>): string[] {
	return findBoundaryViolations(tree(files));
}

afterEach(() => {
	for (const root of trees.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the ee boundary rule", () => {
	it("passes when each package is named only by its own loader", () => {
		expect(
			violationsIn({
				"lib/enterprise.ts": `const pkg = "${EE}";\n`,
				"lib/hosted.ts": `const pkg = "${HOSTED}";\n`,
				"lib/other.ts": `// mentions ${HOSTED} in prose only\nimport x from "@alethia/billing-api";\n`,
			}),
		).toEqual([]);
	});

	it("fails on the hosted package named anywhere else in core", () => {
		expect(violationsIn({ "app/page.tsx": `import h from "${HOSTED}";\n` })).toEqual([
			`app/page.tsx:1: names ${HOSTED} (only lib/hosted.ts may): import h from "${HOSTED}";`,
		]);
	});

	it("fails on a sub-path import of either package", () => {
		const found = violationsIn({
			"components/x.tsx": `import h from '${HOSTED}/dist';\nimport e from "${EE}/x";\n`,
		});
		expect(found).toHaveLength(2);
		expect(found.join("\n")).toContain(`components/x.tsx:1: names ${HOSTED}`);
		expect(found.join("\n")).toContain(`components/x.tsx:2: names ${EE}`);
	});

	it("does not let one loader name the other package", () => {
		const found = violationsIn({
			"lib/enterprise.ts": `const a = "${HOSTED}";\n`,
			"lib/hosted.ts": `const b = "${EE}";\n`,
		});
		expect(found.join("\n")).toContain(`lib/enterprise.ts:1: names ${HOSTED}`);
		expect(found.join("\n")).toContain(`lib/hosted.ts:1: names ${EE}`);
	});

	it("does not mistake a longer package name for either one", () => {
		expect(violationsIn({ "lib/x.ts": `import a from "${EE}-api";\nimport b from "${HOSTED}-api";\n` })).toEqual(
			[],
		);
	});

	it("scans only the core roots", () => {
		expect(violationsIn({ "tests/x.test.ts": `import h from "${HOSTED}";\n` })).toEqual([]);
	});
});

describe("check-ee-boundary.mjs", () => {
	it("exits 0 on a clean tree", () => {
		const result = runScript(tree({ "lib/hosted.ts": `const pkg = "${HOSTED}";\n` }));
		expect(result.output).toContain("OK");
		expect(result.status).toBe(0);
	});

	it("exits 1 and names the file on a violation", () => {
		const result = runScript(tree({ "hooks/use-x.ts": `import h from "${HOSTED}";\n` }));
		expect(result.status).toBe(1);
		expect(result.output).toContain(`hooks/use-x.ts:1: names ${HOSTED}`);
	});
});
