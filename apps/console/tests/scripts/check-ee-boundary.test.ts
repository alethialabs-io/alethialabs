// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8063: scripts/check-ee-boundary.mjs gives each optional package exactly one loader —
// `@alethia/ee` → lib/enterprise.ts, `@alethia/hosted` → lib/hosted.ts — and a loader is
// allowlisted for ITS package only. Each case runs the real script against a throwaway tree, and
// the exit code is the assertion.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/check-ee-boundary.mjs", import.meta.url));

/** Package names, assembled so this file never carries the quoted literal the guards refuse. */
const EE = ["@alethia", "ee"].join("/");
const HOSTED = ["@alethia", "hosted"].join("/");

const trees: string[] = [];

/** Writes `files` (path → contents) into a fresh directory and runs the guard there. */
function runIn(files: Record<string, string>): { status: number | null; output: string } {
	const root = mkdtempSync(join(tmpdir(), "ee-boundary-"));
	trees.push(root);
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), contents);
	}
	const result = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

afterEach(() => {
	for (const root of trees.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("check-ee-boundary", () => {
	it("passes when each package is named only by its own loader", () => {
		const result = runIn({
			"lib/enterprise.ts": `const pkg = "${EE}";\n`,
			"lib/hosted.ts": `const pkg = "${HOSTED}";\n`,
			"lib/other.ts": `// mentions ${HOSTED} in prose only\nimport x from "@alethia/billing-api";\n`,
		});
		expect(result.output).toContain("OK");
		expect(result.status).toBe(0);
	});

	it("fails on the hosted package named anywhere else in core", () => {
		const result = runIn({ "app/page.tsx": `import h from "${HOSTED}";\n` });
		expect(result.status).toBe(1);
		expect(result.output).toContain(`app/page.tsx:1: names ${HOSTED} (only lib/hosted.ts may)`);
	});

	it("fails on a sub-path import of either package", () => {
		const result = runIn({ "components/x.tsx": `import h from '${HOSTED}/dist';\nimport e from "${EE}/x";\n` });
		expect(result.status).toBe(1);
		expect(result.output).toContain(`names ${HOSTED}`);
		expect(result.output).toContain(`names ${EE}`);
	});

	it("does not let one loader name the other package", () => {
		const result = runIn({
			"lib/enterprise.ts": `const a = "${HOSTED}";\n`,
			"lib/hosted.ts": `const b = "${EE}";\n`,
		});
		expect(result.status).toBe(1);
		expect(result.output).toContain(`lib/enterprise.ts:1: names ${HOSTED}`);
		expect(result.output).toContain(`lib/hosted.ts:1: names ${EE}`);
	});

	it("does not mistake a longer package name for either one", () => {
		const result = runIn({ "lib/x.ts": `import a from "${EE}-api";\nimport b from "${HOSTED}-api";\n` });
		expect(result.status).toBe(0);
	});
});
