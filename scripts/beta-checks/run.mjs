#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The one runner of the beta checks: `pnpm check:beta`, registered once in package.json and once in
// ci.yml (beta seams, #10663). Every mechanical check a beta lane adds is a file in this directory,
// so no lane edits package.json or ci.yml to add one.
//
// A CHECK is `scripts/beta-checks/<name>.mjs` (any `.mjs` here except this runner and files whose
// name starts with `_`, which are shared helpers). It exports:
//
//   export const title = "One sentence saying what it holds";
//   export default async function check({ root }) { return ["one finding per string", …]; }
//
// `root` is the repository root. The check returns its findings; an empty list is a pass. A check that
// cannot measure what it claims to (no files matched, a parser that found nothing) must return a
// finding saying so, never an empty list: "nothing found" and "nothing wrong" have to look different.
// A check that throws fails the run too.
//
// With no check in the directory the run passes and SAYS that it ran zero checks, so an empty
// directory is never mistaken for a green census of something.
//
// Usage:  node scripts/beta-checks/run.mjs [--self-test]

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

/**
 * The check files in `dir`, in name order: every `.mjs` but the runner itself and `_` helpers.
 * @param {string} dir
 * @returns {string[]}
 */
export function checkFiles(dir) {
	return readdirSync(dir)
		.filter((file) => file.endsWith(".mjs") && file !== "run.mjs" && !file.startsWith("_"))
		.sort()
		.map((file) => join(dir, file));
}

/**
 * Runs every check in `dir` against `root` and returns what each found. A check that throws, or that
 * does not return an array of strings, is reported as a finding of its own.
 * @param {string} dir
 * @param {string} root
 * @returns {Promise<Array<{name: string, title: string, findings: string[]}>>}
 */
export async function runChecks(dir, root) {
	const results = [];
	for (const file of checkFiles(dir)) {
		const name = basename(file, ".mjs");
		try {
			const mod = await import(pathToFileURL(file).href);
			const title = typeof mod.title === "string" ? mod.title : name;
			if (typeof mod.default !== "function") {
				results.push({ name, title, findings: [`${name}.mjs exports no default check function`] });
				continue;
			}
			const findings = await mod.default({ root });
			if (!Array.isArray(findings) || findings.some((f) => typeof f !== "string")) {
				results.push({ name, title, findings: [`${name}.mjs did not return an array of strings`] });
				continue;
			}
			results.push({ name, title, findings });
		} catch (err) {
			results.push({ name, title: name, findings: [`${name}.mjs threw: ${err instanceof Error ? err.message : String(err)}`] });
		}
	}
	return results;
}

/**
 * Prints the results and returns the process exit code: 1 when any check found something, else 0.
 * @param {Array<{name: string, title: string, findings: string[]}>} results
 * @returns {number}
 */
function report(results) {
	if (results.length === 0) {
		console.log("check:beta: 0 checks registered in scripts/beta-checks/ — nothing was checked, and nothing failed.");
		return 0;
	}
	let failed = 0;
	for (const r of results) {
		if (r.findings.length === 0) {
			console.log(`✓ ${r.name} — ${r.title}`);
			continue;
		}
		failed++;
		console.error(`✗ ${r.name} — ${r.title}`);
		for (const f of r.findings) console.error(`    ${f}`);
	}
	console.log(`check:beta: ${results.length - failed} of ${results.length} checks passed.`);
	return failed > 0 ? 1 : 0;
}

/**
 * Proves the runner can fail: a planted failing, throwing and malformed check must each be reported,
 * a passing one must not, helpers must be skipped, and an empty directory must run zero checks.
 * @returns {Promise<number>}
 */
async function selfTest() {
	const dir = mkdtempSync(join(tmpdir(), "beta-checks-self-test-"));
	let problems = 0;
	/** @param {boolean} ok @param {string} what */
	const expect = (ok, what) => {
		if (!ok) {
			problems++;
			console.error(`✗ self-test: ${what}`);
		}
	};
	try {
		expect((await runChecks(dir, ROOT)).length === 0, "an empty directory must run zero checks");
		writeFileSync(join(dir, "a-pass.mjs"), 'export const title = "passes"; export default () => [];\n');
		writeFileSync(join(dir, "b-fail.mjs"), 'export const title = "fails"; export default () => ["planted finding"];\n');
		writeFileSync(join(dir, "c-throw.mjs"), 'export default () => { throw new Error("planted throw"); };\n');
		writeFileSync(join(dir, "d-malformed.mjs"), "export default () => 42;\n");
		writeFileSync(join(dir, "_helper.mjs"), 'export default () => ["a helper must never run"];\n');
		const results = await runChecks(dir, ROOT);
		const byName = new Map(results.map((r) => [r.name, r]));
		expect(results.length === 4, `want 4 checks run (helpers skipped), got ${results.length}`);
		expect(byName.get("a-pass")?.findings.length === 0, "a passing check must report nothing");
		expect(byName.get("b-fail")?.findings[0] === "planted finding", "a failing check's finding must be reported");
		expect(byName.get("c-throw")?.findings[0]?.includes("planted throw") === true, "a throwing check must be reported");
		expect(byName.get("d-malformed")?.findings.length === 1, "a malformed result must be reported");
		expect(!byName.has("_helper"), "a _helper must not run");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (problems === 0) console.log("check:beta self-test: the runner reports failing, throwing and malformed checks.");
	return problems === 0 ? 0 : 1;
}

if (process.argv.includes("--self-test")) {
	process.exit(await selfTest());
}
process.exit(report(await runChecks(HERE, ROOT)));
