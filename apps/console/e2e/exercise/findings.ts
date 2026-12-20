// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// FAILURES LAND AS FINDINGS (product-exercise spec §4.1 and §4.5; ledger schema owned by PX-S1, #9378).
//
// Each exercise spec writes what it found as lines of a findings ledger —
// `docs/exercise/findings.schema.json`, one JSON object per line — under
// `test-results/exercise-findings/<spec>.jsonl`, which the release gate uploads with the rest of
// `test-results/`. `scripts/exercise/file-findings.mjs --ledger <file>` then dedupes them against the
// board and files them. Nothing here talks to GitHub.
//
// THE FINGERPRINT IS THE FILER'S OWN FUNCTION, NOT A COPY. The filer recomputes every line's
// fingerprint and refuses one that disagrees, so a TypeScript re-implementation that drifted by one
// normalisation rule would turn every ledger this spec writes into a refusal. `fingerprint()` in
// `scripts/exercise/file-findings.mjs` is called in a child process instead — the same reason
// `e2e/audit/vitals.ts` reads the ceilings file that way: the module is ESM and Playwright loads a
// spec as CJS. And every ledger is then VALIDATED by that script's `--validate` (`validateLedger`),
// so a line the filer would refuse fails the spec that wrote it, in the run that wrote it.
//
// Security findings are never written here: nothing this exercise measures is one, and the schema's
// `security: true` lines belong to the private harness ledger only.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { repoRoot } from "../audit/manifest";

/** The schema's severities: sev:2 a wrong state shown, sev:3 a journey degraded or a ceiling missed. */
export type Severity = "sev:1" | "sev:2" | "sev:3" | "sev:4";

/** A finding before it is stamped with its run, id and fingerprint. */
export interface FindingDraft {
	/** The symptom in one sentence (8–160 characters). The fingerprint is taken over it. */
	title: string;
	/** An inventory route, e.g. `/[org]/[project]/architecture`. */
	ref: string;
	/** Other inventory routes showing the same symptom. */
	alsoRefs?: string[];
	severity: Severity;
	repro: string[];
	evidence: string[];
}

/** One ledger line, exactly the shape `findings.schema.json` requires. */
export interface FindingLine {
	schema: "product-exercise-finding/v1";
	id: string;
	run_id: string;
	charter: "layer-a";
	surface: "route";
	ref: string;
	also_refs?: string[];
	title: string;
	severity: Severity;
	repro: string[];
	evidence: string[];
	fingerprint: string;
	status: "open";
	security: false;
	wave: "wave:beta-exercise";
}

/** Where every exercise ledger is written, relative to the Playwright working directory. */
export const FINDINGS_DIR = path.join("test-results", "exercise-findings");

/** The longest title the schema accepts. */
const TITLE_MAX = 160;

/** The run a finding came from: the CI run when there is one, else a stamped local run. */
export function runId(): string {
	const ci = process.env.GITHUB_RUN_ID;
	const raw = ci ? `gh-${ci}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}` : `local-${new Date().toISOString().slice(0, 19).replace(/[^0-9]/g, "")}`;
	return raw.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
}

/** The filer's `fingerprint(surface, title)` for every title, in order, from one child process. */
function fingerprints(titles: readonly string[]): string[] {
	if (titles.length === 0) return [];
	const mod = path.join(repoRoot(), "scripts", "exercise", "file-findings.mjs");
	const raw = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { readFileSync } from "node:fs"; import { fingerprint } from ${JSON.stringify(pathToFileURL(mod).href)}; ` +
				`const titles = JSON.parse(readFileSync(0, "utf8")); process.stdout.write(JSON.stringify(titles.map((t) => fingerprint("route", t))));`,
		],
		{ encoding: "utf8", input: JSON.stringify(titles) },
	);
	const parsed: unknown = JSON.parse(raw);
	if (!Array.isArray(parsed) || parsed.length !== titles.length || !parsed.every((f): f is string => typeof f === "string" && /^[0-9a-f]{24}$/.test(f))) {
		throw new Error(`${mod} returned no fingerprint list for ${titles.length} title(s): ${raw.slice(0, 200)}`);
	}
	return parsed;
}

/** A title the schema accepts: whitespace collapsed, at most 160 characters. */
function fitTitle(title: string): string {
	const flat = title.replace(/\s+/g, " ").trim();
	return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1)}…`;
}

/**
 * Stamp drafts into ledger lines: one id per line (`px-l2-<prefix>-<run>-<n>`), the run, and the
 * filer's fingerprint. Two drafts with the same fingerprint are MERGED into one line naming every
 * ref, because the filer files one issue per fingerprint and a ledger holding two lines for one
 * symptom would be filed as one and read as two.
 */
export function toLedgerLines(prefix: string, drafts: readonly FindingDraft[]): FindingLine[] {
	const run = runId();
	const titles = drafts.map((d) => fitTitle(d.title));
	const prints = fingerprints(titles);
	const byPrint = new Map<string, FindingLine>();
	drafts.forEach((d, i) => {
		const print = prints[i];
		const seen = byPrint.get(print);
		if (seen !== undefined) {
			const refs = new Set([...(seen.also_refs ?? []), d.ref, ...(d.alsoRefs ?? [])]);
			refs.delete(seen.ref);
			if (refs.size > 0) seen.also_refs = [...refs].sort();
			seen.evidence = [...seen.evidence, ...d.evidence].slice(0, 12);
			return;
		}
		const also = [...new Set(d.alsoRefs ?? [])].filter((r) => r !== d.ref).sort();
		byPrint.set(print, {
			schema: "product-exercise-finding/v1",
			id: `px-l2-${prefix}-${run}-${byPrint.size + 1}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80),
			run_id: run,
			charter: "layer-a",
			surface: "route",
			ref: d.ref,
			...(also.length > 0 ? { also_refs: also } : {}),
			title: titles[i],
			severity: d.severity,
			repro: d.repro.length > 0 ? d.repro : ["(no steps recorded)"],
			evidence: d.evidence.filter((e) => e.trim() !== ""),
			fingerprint: print,
			status: "open",
			security: false,
			wave: "wave:beta-exercise",
		});
	});
	return [...byPrint.values()];
}

/**
 * Write a ledger — EVEN AN EMPTY ONE, so "this spec ran and found nothing" and "this spec never
 * wrote its ledger" are different files — and validate it with the filer. Returns the file path.
 * Raises when the filer refuses a line: a finding nobody can file is not a finding.
 */
export function writeLedger(name: string, lines: readonly FindingLine[]): string {
	const dir = path.join(process.cwd(), FINDINGS_DIR);
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${name}.jsonl`);
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length > 0 ? "\n" : ""));
	validateLedger(file);
	return file;
}

/** `file-findings.mjs --validate <file>`: raises with the filer's own words when it refuses the ledger. */
export function validateLedger(file: string): void {
	const script = path.join(repoRoot(), "scripts", "exercise", "file-findings.mjs");
	try {
		execFileSync(process.execPath, [script, "--validate", file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch (err) {
		const stderr = typeof err === "object" && err !== null && "stderr" in err ? String(err.stderr) : String(err);
		throw new Error(`the findings ledger ${file} is one the filer refuses:\n${stderr}`);
	}
}
