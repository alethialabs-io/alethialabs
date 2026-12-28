#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// proof-pr — the two decisions .github/workflows/e2e-proof-pr.yml cannot make in shell:
//
//   decide          Is a green leg's bundle worth committing, or does the ledger already hold a
//                   fresh enough claim for that cell?
//   prune-baseline  Which `demos/proofs/ledger-baseline.json` records did the rows just appended
//                   make stale? (The rollup FAILS on a record that no longer matches; PR #10052 had
//                   to delete two by hand.)
//
// Both read the ledger through scripts/programme-rollup.mjs's own exported parser and collapse, so
// "the surviving claim for a cell" means exactly what PROGRAMME.md means by it. A second parser here
// would be a second definition, and the two would drift.
//
// ── WHY A COMMIT IS GATED AT ALL ──
//
// A committed bundle weighs ~15 files and 40-120 KB (the 65 in the tree on 2026-12-26 average 73 KB;
// the largest is 1 MB). The nightly runs up to five legs every night. Committing every green leg would
// add a bundle per cloud per night to a repository nobody prunes — about 130 MB a year for no new
// information: a second PASS for the same cell a day later proves nothing the first did not.
//
// So a green leg is committed only when it CHANGES what the ledger can claim:
//   - the cell has no surviving claim, or its surviving claim is not a PASS (a FAIL, a BLOCKED…), or
//     that PASS has no committed bundle the rollup can read; or
//   - the surviving PASS is at least MAX_AGE_DAYS old.
//
// ── WHY MAX_AGE_DAYS = 14 ──
//
// The rollup ages a proof against BETA_WINDOW_DAYS (B2 and B4 both 31 days: a full bar older than that
// stops meeting B4). Proof artifacts expire after 30 days (`retention-days: 30` in e2e-nightly.yml).
// Refreshing at 14 days, half the window:
//   - keeps a cell inside its 31-day window even when the next refresh fails: a cell refreshed at day
//     14 still has 17 days left for a second attempt, and the weekly canary
//     (scripts/e2e/change-gate.sh) runs at least one green leg in that time;
//   - leaves a green run's artifact alive for ~16 more days, so a refused automatic commit can still
//     be committed by hand with scripts/e2e/commit-proof.sh;
//   - bounds growth to about 26 bundles per cell per year (≈ 2 MB per cell at the mean size).
// A shorter interval adds bundles that do not move B4. A longer one leaves less than a week between
// "refreshed" and "expired" if one refresh is lost.
//
// Run:  node scripts/e2e/proof-pr.mjs decide --cloud aws --dimension full --run-at 2026-12-24T17:11:00Z
//       node scripts/e2e/proof-pr.mjs prune-baseline --cells aws/full,hetzner/floor
//       node scripts/e2e/proof-pr.mjs --self-test

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseLedger, collapseLedger, canonicalDimension, bundleKind, bundlePath, shasAgree } from "../programme-rollup.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LEDGER = "demos/proofs/provisioning-e2e-log.md";
const BASELINE = "demos/proofs/ledger-baseline.json";

/** Refresh interval in days. The header explains the number. */
export const MAX_AGE_DAYS = 14;

const DAY_MS = 86_400_000;

/** `20261224T171100Z`, an RFC 3339 instant, or a `YYYY-MM-DD` ledger date → epoch ms, or null. */
export function instantMs(value) {
	if (typeof value !== "string") return null;
	const compact = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
	const iso = compact === null ? value : `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}Z`;
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? null : ms;
}

/** Read a JSON file, or null if it is missing or does not parse. */
function readJson(p) {
	try {
		return JSON.parse(fs.readFileSync(p, "utf8"));
	} catch {
		return null;
	}
}

/**
 * Decide whether a green leg's bundle should be committed.
 *
 * @param {{ledgerText: string, cloud: string, dimension: string, runAtMs: number,
 *          readSummary: (p: string) => object|null, maxAgeDays?: number}} input
 * @returns {{commit: boolean, reason: string}}
 */
export function decide({ ledgerText, cloud, dimension, runAtMs, readSummary, maxAgeDays = MAX_AGE_DAYS }) {
	if (!Number.isFinite(runAtMs)) return { commit: false, reason: "the run has no readable start time, so it cannot be ordered against the ledger" };
	const { rows } = parseLedger(ledgerText);
	const cell = `${cloud}/${canonicalDimension(dimension)}`;
	const claim = collapseLedger(rows).get(cell);
	if (!claim) return { commit: true, reason: `\`${cell}\` has no surviving claim` };
	if (claim.verdict !== "PASS") return { commit: true, reason: `the surviving claim for \`${cell}\` is ${claim.verdict} (line ${claim.line}); a PASS supersedes it` };
	if (bundleKind(claim.bundle) !== "path") return { commit: true, reason: `the surviving PASS for \`${cell}\` names no committed bundle (\`${claim.bundle || "—"}\`)` };
	const summary = readSummary(path.join(bundlePath(claim.bundle), "provision-summary.json"));
	if (summary === null) return { commit: true, reason: `the surviving PASS for \`${cell}\` names \`${claim.bundle}\`, which has no readable provision-summary.json` };
	const claimAt = instantMs(summary.captured_at) ?? instantMs(claim.date);
	if (claimAt === null) return { commit: true, reason: `the surviving PASS for \`${cell}\` carries no readable date` };
	if (runAtMs <= claimAt) return { commit: false, reason: `the surviving PASS \`${claim.bundle}\` is not older than this run; appending would supersede a newer claim with an older one` };
	const ageDays = (runAtMs - claimAt) / DAY_MS;
	const shown = `${Math.floor(ageDays * 10) / 10} d`;
	if (ageDays >= maxAgeDays) return { commit: true, reason: `the surviving PASS \`${claim.bundle}\` is ${shown} older than this run (refresh at ${maxAgeDays} d)` };
	return { commit: false, reason: `the surviving PASS \`${claim.bundle}\` is only ${shown} older than this run (refresh at ${maxAgeDays} d); a second copy of the same claim would only grow the repository` };
}

/**
 * Drop the baseline records that the rows just appended for `cells` made stale.
 *
 * `sha_drift` uses the rollup's own key (`cloud/dimension@row_sha→bundle_sha`, programme-rollup.mjs
 * "INTEGRITY: a surviving claim's git sha"): a record is kept while its cell's surviving claim still
 * renders that key. `unfiled_reds` records an uncited red; a cell whose surviving claim is now a PASS
 * is not red, so its record goes. Records for cells NOT in `cells` are never touched — they are not
 * this change's to judge.
 *
 * @returns {{baseline: object, dropped: string[]}}
 */
export function pruneBaseline({ baseline, ledgerText, readSummary, cells }) {
	const touched = new Set(cells.map((c) => {
		const [cloud, dim] = c.split("/");
		return `${cloud}/${canonicalDimension(dim)}`;
	}));
	const claims = collapseLedger(parseLedger(ledgerText).rows);
	const cellOf = (o) => `${o.cloud}/${canonicalDimension(o.dimension)}`;
	const dropped = [];
	const out = structuredClone(baseline);

	if (Array.isArray(out?.sha_drift?.records)) {
		out.sha_drift.records = out.sha_drift.records.filter((a) => {
			if (!touched.has(cellOf(a))) return true;
			const r = claims.get(cellOf(a));
			let live = false;
			if (r && bundleKind(r.bundle) === "path") {
				const s = readSummary(path.join(bundlePath(r.bundle), "provision-summary.json"));
				const bsha = s && typeof s === "object" ? s.git_sha : undefined;
				if (typeof bsha === "string" && bsha !== "" && bsha !== "unknown" && !shasAgree(r.sha, bsha)) {
					live = `${r.cloud}/${r.dimension}@${r.sha}→${bsha}` === `${a.cloud}/${a.dimension}@${a.row_sha ?? a.sha}→${a.bundle_sha}`;
				}
			}
			if (!live) dropped.push(`sha_drift ${a.cloud}/${a.dimension}@${a.row_sha ?? a.sha}→${a.bundle_sha}`);
			return live;
		});
	}
	if (Array.isArray(out?.unfiled_reds?.records)) {
		out.unfiled_reds.records = out.unfiled_reds.records.filter((rec) => {
			if (!touched.has(cellOf(rec))) return true;
			const r = claims.get(cellOf(rec));
			const stale = r !== undefined && r !== null && r.verdict === "PASS";
			if (stale) dropped.push(`unfiled_reds ${rec.cloud}/${rec.dimension}@${rec.date ?? ""}`);
			return !stale;
		});
	}
	return { baseline: out, dropped };
}

/**
 * Serialise the baseline the way it is committed: two-space JSON, non-ASCII as `\uXXXX`, trailing
 * newline. Matching the file's existing escapes keeps a pruned record a small diff instead of a
 * rewrite of every `_doc` line.
 */
export function serialiseBaseline(obj) {
	return `${JSON.stringify(obj, null, 2).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

/** Parse `--name value` pairs. */
function args(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") ? "" : (argv[++i] ?? "");
	}
	return out;
}

/** Pure fixtures for decide() and pruneBaseline(). Exits non-zero on the first failed assertion. */
function selfTest() {
	let failed = 0;
	const ok = (name, cond, detail = "") => {
		if (cond) console.log(`  ok  ${name}`);
		else {
			failed++;
			console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
		}
	};
	const header = "| UTC date | git sha | cloud | dimension | verdict | detail | bundle | issue |\n|---|---|---|---|---|---|---|---|\n";
	const row = (date, sha, cloud, dim, verdict, bundle) => `| ${date} | ${sha} | ${cloud} | ${dim} | **${verdict}** | x | \`${bundle}\` | — |\n`;
	const summaries = (m) => (p) => m[p] ?? null;
	const T = (s) => instantMs(s);

	// decide
	const L1 = header + row("2026-12-10", "aaaaaaa", "aws", "full", "PASS", "demos/proofs/aws/20261210T100000Z");
	const S1 = summaries({ "demos/proofs/aws/20261210T100000Z/provision-summary.json": { captured_at: "20261210T100000Z", git_sha: "aaaaaaa" } });
	ok("an empty cell is committed", decide({ ledgerText: header, cloud: "aws", dimension: "full", runAtMs: T("2026-12-24T00:00:00Z"), readSummary: S1 }).commit === true);
	ok("a 5-day-old PASS is not re-committed", decide({ ledgerText: L1, cloud: "aws", dimension: "full", runAtMs: T("2026-12-15T10:00:00Z"), readSummary: S1 }).commit === false);
	ok("a PASS exactly 14 days old is refreshed", decide({ ledgerText: L1, cloud: "aws", dimension: "full", runAtMs: T("2026-12-24T10:00:00Z"), readSummary: S1 }).commit === true);
	ok("13.9 days is not", decide({ ledgerText: L1, cloud: "aws", dimension: "full", runAtMs: T("2026-12-24T07:00:00Z"), readSummary: S1 }).commit === false);
	ok("another cell's PASS does not count", decide({ ledgerText: L1, cloud: "aws", dimension: "floor", runAtMs: T("2026-12-11T00:00:00Z"), readSummary: S1 }).commit === true);
	ok("an OLDER run never supersedes a newer claim", decide({ ledgerText: L1, cloud: "aws", dimension: "full", runAtMs: T("2026-11-01T00:00:00Z"), readSummary: S1 }).commit === false);
	const L2 = L1 + row("2026-12-12", "bbbbbbb", "aws", "full", "FAIL", "demos/proofs/aws/20261212T100000Z");
	ok("a surviving FAIL is superseded by a PASS a day later", decide({ ledgerText: L2, cloud: "aws", dimension: "full", runAtMs: T("2026-12-13T00:00:00Z"), readSummary: S1 }).commit === true);
	const L3 = L1 + row("2026-12-12", "bbbbbbb", "aws", "full", "RETRACTED", "—");
	ok("a RETRACTED claim leaves the cell empty", decide({ ledgerText: L3, cloud: "aws", dimension: "full", runAtMs: T("2026-12-13T00:00:00Z"), readSummary: S1 }).commit === true);
	ok("a PASS whose bundle is missing is replaced", decide({ ledgerText: L1, cloud: "aws", dimension: "full", runAtMs: T("2026-12-13T00:00:00Z"), readSummary: summaries({}) }).commit === true);
	const L4 = header + row("2026-12-10", "aaaaaaa", "aws", "gitops", "PASS", "demos/proofs/aws/20261210T100000Z");
	ok("an alias names the same cell (byo → gitops)", decide({ ledgerText: L4, cloud: "aws", dimension: "byo", runAtMs: T("2026-12-11T00:00:00Z"), readSummary: S1 }).commit === false);
	ok("an unreadable run time commits nothing", decide({ ledgerText: header, cloud: "aws", dimension: "full", runAtMs: NaN, readSummary: S1 }).commit === false);

	// pruneBaseline — the PR #10052 shape: a FAIL row with sha drift, superseded by a PASS that agrees.
	const oldFail = row("2026-08-26", "d75143fc", "aws", "full", "FAIL", "demos/proofs/aws/20260825T220300Z");
	const gcp = row("2026-08-25", "09911316", "gcp", "day2", "PASS", "demos/proofs/gcp/20260825T210602Z");
	const newPass = row("2026-12-24", "47a28ea", "aws", "full", "PASS", "demos/proofs/aws/20261224T171100Z");
	const S2 = summaries({
		"demos/proofs/aws/20260825T220300Z/provision-summary.json": { git_sha: "e322317" },
		"demos/proofs/gcp/20260825T210602Z/provision-summary.json": { git_sha: "f3cb966" },
		"demos/proofs/aws/20261224T171100Z/provision-summary.json": { git_sha: "47a28ea" },
	});
	const base = {
		_doc: ["x \u00a7 y"],
		sha_drift: { records: [
			{ cloud: "aws", dimension: "full", row_sha: "d75143fc", bundle_sha: "e322317" },
			{ cloud: "gcp", dimension: "day2", row_sha: "09911316", bundle_sha: "f3cb966" },
		] },
		unfiled_reds: { records: [{ cloud: "aws", dimension: "full", date: "2026-08-26", row_sha: "d75143fc" }] },
	};
	const before = pruneBaseline({ baseline: base, ledgerText: header + oldFail + gcp, readSummary: S2, cells: ["aws/full"] });
	ok("a record that still matches is kept", before.dropped.length === 0 && before.baseline.sha_drift.records.length === 2, JSON.stringify(before.dropped));
	ok("...but an unfiled red stays only while the cell is red", before.baseline.unfiled_reds.records.length === 1);
	const after = pruneBaseline({ baseline: base, ledgerText: header + oldFail + gcp + newPass, readSummary: S2, cells: ["aws/full"] });
	ok("the superseded sha_drift record is dropped", after.baseline.sha_drift.records.length === 1 && after.baseline.sha_drift.records[0].cloud === "gcp", JSON.stringify(after.baseline.sha_drift.records));
	ok("the superseded unfiled red is dropped", after.baseline.unfiled_reds.records.length === 0);
	ok("the input object is not mutated", base.sha_drift.records.length === 2);
	const untouched = pruneBaseline({ baseline: base, ledgerText: header + newPass, readSummary: S2, cells: ["aws/full"] });
	ok("a stale record in a cell this change did not touch is left for a human", untouched.baseline.sha_drift.records.some((r) => r.cloud === "gcp"));

	// serialiseBaseline round-trips the committed file byte for byte.
	const real = fs.readFileSync(path.join(ROOT, BASELINE), "utf8");
	ok("serialiseBaseline reproduces the committed ledger-baseline.json exactly", serialiseBaseline(JSON.parse(real)) === real);
	ok("non-ASCII is escaped as the committed file escapes it", serialiseBaseline({ a: "\u2014" }) === '{\n  "a": "\\u2014"\n}\n');

	if (failed > 0) {
		console.error(`proof-pr self-test: ${failed} failure(s)`);
		process.exit(1);
	}
	console.log("proof-pr self-test: all assertions passed");
}

const executedDirectly = process.argv[1] !== undefined && import.meta.url === `file://${fs.realpathSync(process.argv[1])}`;
if (executedDirectly) {
	const [cmd, ...rest] = process.argv.slice(2);
	const a = args(rest);
	const readSummary = (p) => readJson(path.join(ROOT, p));
	if (cmd === "--self-test") {
		selfTest();
	} else if (cmd === "decide") {
		if (!a.cloud || !a.dimension || !a["run-at"]) {
			console.error("usage: proof-pr.mjs decide --cloud <c> --dimension <d> --run-at <instant> [--max-age-days N]");
			process.exit(2);
		}
		const r = decide({
			ledgerText: fs.readFileSync(path.join(ROOT, LEDGER), "utf8"),
			cloud: a.cloud,
			dimension: a.dimension,
			runAtMs: instantMs(a["run-at"]) ?? NaN,
			readSummary,
			maxAgeDays: a["max-age-days"] ? Number(a["max-age-days"]) : MAX_AGE_DAYS,
		});
		console.log(`${r.commit ? "commit" : "skip"}\t${r.reason}`);
	} else if (cmd === "prune-baseline") {
		const cells = (a.cells ?? "").split(",").filter(Boolean);
		const file = path.join(ROOT, BASELINE);
		const text = fs.readFileSync(file, "utf8");
		const baseline = JSON.parse(text);
		// Refuse to rewrite a file this serialiser would reformat: the diff would hide the one change.
		if (serialiseBaseline(baseline) !== text) {
			console.error(`proof-pr: ${BASELINE} is not in the canonical form serialiseBaseline writes; refusing to rewrite it`);
			process.exit(1);
		}
		const { baseline: next, dropped } = pruneBaseline({ baseline, ledgerText: fs.readFileSync(path.join(ROOT, LEDGER), "utf8"), readSummary, cells });
		if (dropped.length > 0) fs.writeFileSync(file, serialiseBaseline(next));
		for (const d of dropped) console.log(`dropped\t${d}`);
	} else {
		console.error("usage: proof-pr.mjs decide|prune-baseline|--self-test");
		process.exit(2);
	}
}
