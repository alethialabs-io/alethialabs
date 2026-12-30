#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// `--only` IS FILE-SCOPED. A BARE `--write` IS NOT — AND NOTHING SAID SO.
//
//   node scripts/ci/check-gate-baseline-slice-ownership.mjs                    # in CI, from the PR
//   node scripts/ci/check-gate-baseline-slice-ownership.mjs --base=<ref> --head=<ref>
//   node scripts/ci/check-gate-baseline-slice-ownership.mjs --self-test
//
// ── WHY IT EXISTS (#4615) ────────────────────────────────────────────────────────────────────
//
// Four lanes in `wave:release-gate` declare `apps/console/e2e/gate-baseline.json` in their
// `scope:` (#4271, #4274, #4456, #4272), because each slices it for its own spec files. That is
// the intended design — a shared registry is DECLARED by every lane that touches it, and
// `check-pr-scope.mjs` is satisfied. The safety then rests entirely on a convention that nothing
// enforced: every lane is told to regenerate with
//
//     node scripts/e2e-ratchet.mjs --project=<p> --results=<json> --write --only=<its spec file>
//
// and `--only` is the only thing making that FILE-scoped. Read the writer (`scripts/e2e-ratchet.mjs`):
//
//     if (args.only.length) { … next = { ...current, ...toBaseline(scoped) }; }   ← merge
//     else next = toBaseline(run);                                               ← REPLACE
//
// A bare `--write` does not merge. It REPLACES the whole `projects[<p>]` object with whatever that
// one run produced, so every sibling lane's slice under that project is re-recorded from a tree
// that does not contain the sibling's work — and any entry the run did not produce is DELETED
// outright.
//
// ── AND IT IS SILENT IN THE DANGEROUS DIRECTION ──────────────────────────────────────────────
//
// After a bare `--write`, the ledger matches THAT LANE's tree. For a sibling's spec files the
// lane's tree is just `dev`, so the rewritten slice is self-consistent and every existing
// instrument agrees with it:
//
//   · `check-gate-baseline-consistency.mjs` (#4460) passes — tree and ledger agree ON THIS BRANCH,
//     and this branch is the wrong tree to ask;
//   · the ratchet passes — there is no regression against the ledger it has just rewritten;
//   · `check-pr-scope.mjs` passes — the file is declared in the lane's `scope:`.
//
// Three green gates, the sibling's pending slice discarded on merge, and nobody told. #4433 is the
// same damage arrived at by a different route (a lane merged with its slice unregenerated and the
// NEXT PR inherited the red); #4465 was its remediation, and it was urgent rather than optional.
//
// The neighbouring hazard was measured directly on 2026-09-17, on one rebase of this very lane:
// `gate-baseline.json` itself MERGES CLEANLY, because it partitions by project → file → title and
// git resolves disjoint keys. The `LEDGER-CENSUS` summary line in `scripts/e2e-ratchet.mjs` does
// not — `dev` said `647 tests / 40 failed`, the branch said `645 / 42`, and the true merged value
// was `649 / 25`. NEITHER SIDE OF THAT CONFLICT WAS EVER TRUE OF ANY TREE. (#4648 tracks the
// census half; it is not this file's subject.) Clean-merging is exactly why this file needs a
// guard rather than a conflict marker: a defective slice arrives with no friction at all.
//
// ── THE RULE ─────────────────────────────────────────────────────────────────────────────────
//
// For every (project, spec file) SLICE the PR's `gate-baseline.json` diff changes, the PR must
// have earned the right to change it. It has, if ANY of five things is true:
//
//   R1  THE PR MODIFIES THAT SPEC FILE. The ordinary case, and the one `--only` is named for.
//
//   R2  THE SLICE IS NEW — the file had no entries at all before. A bootstrap capture cannot
//       discard a sibling's pending slice, because there was nothing there to discard. (#4532
//       captured `audit-interaction`'s 48 entries exactly this way: the leg could not go green at
//       all until it existed.)
//
//   R3  EVERY CHANGE IN THE SLICE IS A TIGHTENING OF AN ENTRY THAT ALREADY EXISTED — its value
//       became `"passed"`. This is the direction that is LOUD IF WRONG: the ratchet's rule 1 reds
//       the very next gate run if the test does not in fact pass, so a lane cannot hide anything
//       here. It is also the ordinary shape of a fix landing in app code rather than in a spec
//       (#4390 moved five `audit/routes.spec.ts` entries for routes that #4351 and #4348 fixed).
//       "Of an entry that already existed" is load-bearing and was the second draft: an ADDED
//       entry whose value is `"passed"` is not a tightening, it is the adoption of a test the
//       ledger had never recorded — which is precisely the #4433 slice arriving in the wrong PR.
//
//   R4  THE PR'S ENTIRE DIFF IS THE BASELINE FILE. A deliberate ledger move (#4465, #4390) has no
//       lane work for a stray `--write` to ride along with; it is a PR whose only content IS the
//       re-recording, reviewed as such. See the omission below — this is the one exemption that is
//       a judgement rather than a proof.
//
//   R5  THE SLICE'S TEST TITLES ARE GENERATED FROM A DECLARED SOURCE, AND THE PR MODIFIES THAT
//       SOURCE. `audit/destructive.spec.ts` builds one `test()` per row of
//       `apps/console/destructive-actions.yaml` and puts the row's `confirm` and `status` IN THE
//       TITLE, so adding a confirmation anywhere in the console renames entries in a spec file
//       nobody touched. Seven of the nineteen commits measured below do exactly that. Without R5
//       this guard would red most of the PRs the repo actually ships.
//
// ── MEASURED, NOT PREDICTED ──────────────────────────────────────────────────────────────────
//
// The rule was run over all eighteen commits in `dev`'s history that touch the ledger and have a
// parent that also carries it (`ed0c6e622` is the file's birth and has none). All eighteen pass.
// That number is the point: the rule stated in #4615 — "a slice touched for a spec file the PR does
// not modify is a finding" — fires on NINE of those eighteen, and every one of the nine is
// legitimate. Shipping the issue's own sentence would have red half the wave. The five exemptions
// are not softenings; they are what the corpus says the rule actually is.
//
// ── WHAT THIS DELIBERATELY DOES NOT DO ───────────────────────────────────────────────────────
//
//   * IT DOES NOT CATCH A BARE `--write` IN A PR WHOSE ONLY CHANGE IS THE BASELINE (R4). Such a PR
//     cannot be separated by diff shape from the remediation it looks exactly like — both re-record
//     a spec file the PR does not contain, for a reason that lives outside the diff. The exemption
//     is stated here rather than left to be inferred, because an unstated exception is how the next
//     reader concludes the whole rule is enforced.
//   * IT DOES NOT FIND AN UNDECLARED TITLE-GENERATING SPEC. Seven of the console's 42 spec files
//     build a title from a template literal, but most interpolate a constant declared in the same
//     file — which is not a hazard, and a text scan cannot tell the two apart. The failure mode of
//     the omission is a FALSE POSITIVE on a legitimate PR, which is loud, names the file and prints
//     the fix; the opposite choice would have been a silent miss. `TITLE_SOURCES` still fails in
//     both directions for what it DOES declare — see `checkLedger`.
//   * IT DOES NOT ASK WHETHER THE RECORDED VALUE IS TRUE. That needs a run, and the run is the
//     `Release gate (<leg>)` legs. This is a DIFF READ: no browser, no Postgres, no console.
//   * IT DOES NOT READ THE WORKING TREE FOR THE HEAD VERSION. Both sides come from the same
//     three-dot comparison `gh pr diff` uses, because `actions/checkout` on a `pull_request` gives
//     you `refs/pull/N/merge` — the head merged into the CURRENT base tip. On a file this hot,
//     diffing that against the merge base attributes `dev`'s own landed slices to the PR.
//
// ── A MERGIFY BATCH IS NOT ONE PULL REQUEST ──────────────────────────────────────────────────
//
// The dev queue tests PRs in batches (`.mergify.yml`, `batch_size`) on a `mergify/merge-queue/*`
// draft that Mergify opens, and `CI required` is a merge condition evaluated on THAT draft. Its diff
// is every PR of the batch together, stacked on the batches queued ahead. Judged as one PR, R4 ("the
// whole diff is the baseline") can never hold there, so a ledger-only PR — the remediation R4 exists
// for — was dequeued the moment it shared a batch with anything (#10470, batch #10480, 2026-12-29),
// and a slice could equally be excused by R1 because a DIFFERENT member touched the spec.
//
// So on a batch draft every member is judged on its OWN diff, exactly as its own run judges it, and
// the batch passes only if every member does. The members come from the batch metadata Mergify
// writes as a git note (`refs/notes/mergify/<head branch>`, keyed by the head commit), and — while
// it exists (Mergify removes it on 2027-06-30) — the YAML block in the draft's body, read only when
// the note cannot be. A draft is a batch only if MERGIFY opened it from this repository: a fork can
// name a branch `mergify/merge-queue/x`, but not open a PR as `mergify[bot]`. A batch whose members
// cannot be named fails; it is never judged as one PR instead. The PRs queued AHEAD of a batch are
// not its members; each is judged as a member of its own batch.
//
// ── NOR IS A PROMOTION ───────────────────────────────────────────────────────────────────────
//
// A promotion PR (`release/<12-char sha>` → main, opened by `.github/workflows/promote.yml` as the
// CI app) carries every pull request squashed onto dev since the last promotion, so its diff is the
// same kind of union, measured against `main` instead of `dev`. Promotion #10497 went red on exactly
// that (2026-12-30): it carried #10470, a ledger-only PR (R4), whose spec edit (#10443) had already
// been promoted, so in the union nothing excused the slice. A promotion is therefore judged like a
// batch: every commit between main and the release sha must be the squash of exactly one merged dev
// PR (its `merge_commit_sha`), and each of those PRs is judged on its own diff. A commit that cannot
// be tied to one PR fails the check. A PR is a promotion only if the CI app opened it, from this
// repository, into main, on a head named `release/` plus the first twelve characters of its own head
// sha — the branch name alone is something anyone with push access can choose.
//
// ── A READ THAT FAILED IS NOT A FILE THAT IS ABSENT (#6396) ──────────────────────────────────
//
// Both sides of the ledger come from `gh api repos/<repo>/contents/<BASELINE>?ref=<sha>`. That
// read used to swallow EVERY error as "the file did not exist at that commit". On promotion #6329
// a failed read of the head side turned an intact 722-entry ledger into "all 41 slices of every
// project REMOVED" — a false accusation. A failed read of the BEFORE side is worse: every slice
// reads as newly born (R2), and a bare `--write` passes in silence.
//
// The rule now, exactly:
//
//   · ABSENT (null, a birth) ONLY when `gh` exits non-zero AND its stderr carries the line
//     `gh: Not Found (HTTP 404)` — the line, whole, anchored at both ends. That is what `gh api`
//     prints for GitHub's `{"message": "Not Found"}` 404 on a path missing at a commit that EXISTS.
//     A 404 about the REF (`gh: No commit found for the ref <x> (HTTP 404)`) is not absence — the
//     guard asked the wrong question — and neither is any other line that merely contains "404".
//   · ANY OTHER FAILURE (5xx, 403/rate limit, timeout, auth, `gh` missing) is retried ONCE after a
//     short pause. A second failure THROWS, naming both attempts' API errors; the entry point turns
//     that into an `::error::` and exit 1. A not-found on the retry is still an answer.
//   · A read that SUCCEEDS but is not JSON throws, unretried.
//   · The PR-metadata and compare reads get the same single retry, and NO not-found exemption: a
//     404 there is a failure. (A 503 on `pulls/<n>` took this PR's own first CI run down.)
//
// So a guard that cannot read its input fails. It neither passes nor reports slices it never saw.
// `fromGit` (the local `--base/--head` mode) is not covered by this rule and still reads any
// `git show` failure as absence; it is a pre-push convenience, not the check.
//
// ── ON A `push` THERE IS NO PR AND NOTHING TO COMPARE ─────────────────────────────────────────
//
// It reports that and exits 0. A required check that does not always report WEDGES the merge
// queue, so the step lives in the `guards` job (which already runs on every PR and already holds
// `pull-requests: read` for `check-pr-scope.mjs`) and never refuses to answer.

import { execFileSync } from "node:child_process";
import { changedFilesForPR } from "../lib/pr-changed-files.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BASELINE = "apps/console/e2e/gate-baseline.json";
const SPEC_RE = /\.spec\.ts$/;

/** The reason floor, in characters. Same purpose as check-upload-aggregate.mjs's: a `reason:` short
 *  enough to be typed to get past the check is not a decision anybody made. */
const REASON_FLOOR = 90;

/**
 * Spec files whose test TITLES are generated from repo data outside the file, and the paths that
 * data lives in. Changing one of those paths renames ledger entries in a spec file nobody edited,
 * so a PR that modifies a source has earned the slice (R5).
 *
 * This ledger fails in BOTH directions — see `checkLedger`. An entry that outlives its subject is
 * the dangerous half: it would go on excusing a slice long after the generation that justified it
 * was removed, and it would do that in silence, which is the same defect this whole file is about.
 */
export const TITLE_SOURCES = {
	"audit-interaction|audit/destructive.spec.ts": {
		sources: ["apps/console/destructive-actions.yaml", "scripts/check-destructive-actions.mjs"],
		reason:
			"One test() per registry row, with the row's `confirm` and `status` INTERPOLATED INTO THE TITLE " +
			"(`${entry.id} — declares ${entry.confirm} (${entry.status})`). Adding a confirmation anywhere in " +
			"the console therefore renames this slice's entries without touching the spec. Measured: this " +
			"happened in 7 of the 19 commits in dev's history that move the ledger.",
	},
	"audit|audit/routes.spec.ts": {
		sources: ["scripts/lib/console-routes.mjs"],
		reason:
			"One test() per private console route, titled with the route path itself, read from " +
			"console-routes.mjs through audit/manifest.ts in a subprocess. Adding or renaming a route moves " +
			"this slice with no edit to the spec file, exactly as it moves the route registry.",
	},
};

/**
 * Is this ledger value the `"passed"` state?
 * @param {unknown} v
 * @returns {boolean}
 */
const isPassed = (v) => v === "passed";

/**
 * Every (project, file) slice whose entries differ between two baseline documents.
 *
 * Compares by VALUE, not by JSON text: `{fixme: "…"}` and `{fixme: "…"}` with different key order
 * are the same record, and a re-serialisation that reordered them must not read as a rewrite.
 *
 * @param {unknown} before the baseline document at the merge base
 * @param {unknown} after the baseline document at the PR head
 * @returns {{project: string, file: string, changes: {title: string, from: unknown, to: unknown}[]}[]}
 */
export function diffSlices(before, after) {
	const P = (doc) => (typeof doc === "object" && doc !== null && typeof doc.projects === "object" && doc.projects !== null ? doc.projects : {});
	const A = P(before);
	const B = P(after);
	const stable = (v) => {
		if (typeof v !== "object" || v === null) return JSON.stringify(v);
		return JSON.stringify(Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))));
	};
	/** @type {{project: string, file: string, changes: {title: string, from: unknown, to: unknown}[]}[]} */
	const out = [];
	for (const project of [...new Set([...Object.keys(A), ...Object.keys(B)])].sort()) {
		const a = A[project] ?? {};
		const b = B[project] ?? {};
		for (const file of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
			const ta = a[file] ?? {};
			const tb = b[file] ?? {};
			const changes = [];
			for (const title of [...new Set([...Object.keys(ta), ...Object.keys(tb)])].sort()) {
				if (stable(ta[title]) !== stable(tb[title])) changes.push({ title, from: ta[title], to: tb[title] });
			}
			if (changes.length > 0) out.push({ project, file, changes, existedBefore: Object.keys(ta).length > 0 });
		}
	}
	return out;
}

/**
 * The findings for one PR.
 *
 * @param {object} input
 * @param {unknown} input.before baseline document at the merge base
 * @param {unknown} input.after baseline document at the PR head
 * @param {string[]} input.changedFiles repo-relative paths the PR changes
 * @param {Record<string, {sources: string[], reason: string}>} [input.titleSources]
 * @returns {{findings: string[], notes: string[]}}
 */
export function analyse({ before, after, changedFiles, titleSources = TITLE_SOURCES }) {
	const findings = [];
	const notes = [];
	const slices = diffSlices(before, after);
	if (slices.length === 0) return { findings, notes: ["the PR changes no ledger slice."] };

	// R4 — the PR's WHOLE diff is the baseline. Computed once; it is a property of the PR, not of a
	// slice. `changedFiles` being empty is not this case: it is no measurement at all, and a PR that
	// reached here with a changed baseline and an empty file list was read wrong upstream.
	if (changedFiles.length === 0) {
		findings.push(
			`the ledger changed ${slices.length} slice(s) but the PR's changed-file list is EMPTY. That is no ` +
				`measurement, not a clean one — refusing rather than excusing every slice for want of a list.`,
		);
		return { findings, notes };
	}
	const ledgerOnly = changedFiles.length === 1 && changedFiles[0] === BASELINE;
	if (ledgerOnly) {
		notes.push(
			`the PR changes nothing but ${BASELINE}, so every slice in it is a deliberate ledger move (R4) and ` +
				`is reviewed as one. This guard cannot separate that from a bare \`--write\` and does not try.`,
		);
		return { findings, notes };
	}

	const changed = new Set(changedFiles);
	const touchesSpec = (file) => changedFiles.some((c) => c === file || c.endsWith(`/${file}`));

	for (const { project, file, changes, existedBefore } of slices) {
		if (touchesSpec(file)) continue; // R1
		if (!existedBefore) {
			notes.push(`${project}/${file}: a NEW slice (${changes.length} entries) — nothing to discard (R2).`);
			continue; // R2
		}
		if (changes.every((c) => c.from !== undefined && isPassed(c.to))) {
			notes.push(`${project}/${file}: ${changes.length} tightening(s) to "passed" on existing entries (R3) — loud if wrong.`);
			continue; // R3
		}
		const entry = titleSources[`${project}|${file}`];
		if (entry !== undefined && entry.sources.some((s) => changed.has(s))) {
			notes.push(`${project}/${file}: titles are generated from ${entry.sources.filter((s) => changed.has(s)).join(", ")}, which this PR modifies (R5).`);
			continue; // R5
		}

		const added = changes.filter((c) => c.from === undefined);
		const removed = changes.filter((c) => c.to === undefined);
		const loosened = changes.filter((c) => c.from !== undefined && c.to !== undefined && !isPassed(c.to));
		const shape = [
			added.length > 0 ? `${added.length} entry/entries ADDED` : null,
			removed.length > 0 ? `${removed.length} REMOVED` : null,
			loosened.length > 0 ? `${loosened.length} LOOSENED away from "passed"` : null,
		]
			.filter(Boolean)
			.join(", ");
		const sample = changes
			.slice(0, 3)
			.map((c) => `      "${c.title}": ${c.from === undefined ? "(absent)" : JSON.stringify(c.from)} → ${c.to === undefined ? "(deleted)" : JSON.stringify(c.to)}`)
			.join("\n");
		findings.push(
			`${BASELINE}: the slice for \`${file}\` under project \`${project}\` changed (${shape}), but this PR does ` +
				`not modify that spec file.\n${sample}${changes.length > 3 ? `\n      … and ${changes.length - 3} more` : ""}\n` +
				`    A bare \`node scripts/e2e-ratchet.mjs --project=${project} … --write\` REPLACES every slice under ` +
				`\`${project}\` with its own run, so a sibling lane's pending slice is discarded and nothing says so. ` +
				`Regenerate file-scoped instead: \`--write --only=<your spec file>\` (repeat the flag for each file you ` +
				`own), restore this slice from the merge base, and push.` +
				(entry === undefined
					? ""
					: `\n    (\`${project}|${file}\` IS declared in TITLE_SOURCES, but this PR modifies none of ${entry.sources.join(", ")}.)`),
		);
	}
	return { findings, notes };
}

/**
 * `TITLE_SOURCES` fails in BOTH directions. An undeclared generated slice is a false positive —
 * loud, named, with the fix printed. An entry that OUTLIVES its subject is the silent one: it goes
 * on excusing a slice after the generation that justified it is gone, and suppresses a real
 * finding forever. So each entry must still name (a) a slice the ledger carries, (b) source paths
 * that exist, and (c) a spec file that still builds a title by interpolation.
 *
 * @param {Record<string, {sources: string[], reason: string}>} ledger
 * @param {unknown} baselineDoc
 * @param {(p: string) => boolean} exists
 * @param {(p: string) => string} read
 * @returns {string[]}
 */
export function checkLedger(ledger, baselineDoc, exists, read) {
	const out = [];
	const projects = typeof baselineDoc === "object" && baselineDoc !== null && typeof baselineDoc.projects === "object" ? baselineDoc.projects : {};
	for (const [key, entry] of Object.entries(ledger)) {
		const [project, file] = key.split("|");
		if (project === undefined || file === undefined || file === "") {
			out.push(`TITLE_SOURCES["${key}"]: the key is not \`<project>|<spec file>\`.`);
			continue;
		}
		if (typeof entry.reason !== "string" || entry.reason.trim().length < REASON_FLOOR) {
			out.push(
				`TITLE_SOURCES["${key}"]: its reason is ${typeof entry.reason === "string" ? `${entry.reason.trim().length} characters` : "missing"}, under the ` +
					`${REASON_FLOOR}-character floor. An exemption whose reason is a placeholder is an exemption nobody decided on.`,
			);
		}
		if (projects[project]?.[file] === undefined) {
			out.push(
				`TITLE_SOURCES["${key}"]: ${BASELINE} carries no slice for that (project, file). The entry has OUTLIVED ` +
					`its subject — delete it. A stale exemption suppresses a real finding in silence, which is the failure ` +
					`this guard exists to make loud.`,
			);
			continue;
		}
		if (!Array.isArray(entry.sources) || entry.sources.length === 0) {
			out.push(`TITLE_SOURCES["${key}"]: names no source paths, so it can never be satisfied and excuses the slice unconditionally.`);
			continue;
		}
		for (const s of entry.sources) {
			if (!exists(s)) {
				out.push(`TITLE_SOURCES["${key}"]: the declared source \`${s}\` does not exist. The entry has OUTLIVED its subject.`);
			}
		}
		// (c) — the spec must still BUILD a title rather than write one. A file whose every `test()`
		// takes a string literal cannot move without being edited, so the exemption has no subject
		// left even though the slice and the sources are all still there. This is the direction a
		// path-existence check alone cannot see.
		const spec = path.join("apps/console/e2e", file);
		if (!exists(spec)) {
			out.push(`TITLE_SOURCES["${key}"]: \`${spec}\` does not exist. The entry has OUTLIVED its subject.`);
			continue;
		}
		if (!/^\s*test(\.[a-z]+)?\(\s*`[^`]*\$\{/m.test(read(spec))) {
			out.push(
				`TITLE_SOURCES["${key}"]: \`${spec}\` no longer builds any test title by interpolation, so its entries can ` +
					`no longer move without an edit to the file. The entry has OUTLIVED its subject — delete it.`,
			);
		}
	}
	return out;
}

// ── live inputs ───────────────────────────────────────────────────────────────────────────────

/** @param {string[]} args @returns {string} */
function gh(args) {
	return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** @param {string[]} args @returns {string} */
function git(args) {
	return execFileSync("git", args, { encoding: "utf8", cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
}

/** The PR number from the Actions event payload, or null when this is not a `pull_request` run. */
function prNumber() {
	const p = process.env.GITHUB_EVENT_PATH;
	if (process.env.GITHUB_EVENT_NAME !== "pull_request" || !p || !fs.existsSync(p)) return null;
	const n = JSON.parse(fs.readFileSync(p, "utf8"))?.pull_request?.number;
	return Number.isInteger(n) ? n : null;
}

/** Parse `{"a": 1}` from a JSON blob, or throw naming what failed. */
const parse = (text, what) => {
	try {
		return JSON.parse(text);
	} catch (err) {
		throw new Error(`${what}: not JSON (${err instanceof Error ? err.message : String(err)})`);
	}
};

/**
 * The ONE stderr line that means "GitHub answered 404 Not Found for this path at an existing
 * commit". Anchored at both ends of a line: `gh: No commit found for the ref x (HTTP 404)` and
 * `gh: Branch Not Found (HTTP 404)` are different answers and must not read as absence.
 */
const GH_NOT_FOUND_LINE = /^gh: Not Found \(HTTP 404\)$/m;

/** One read plus ONE retry. */
const GH_READ_ATTEMPTS = 2;

/** Pause before the single retry, in ms. */
const RETRY_PAUSE_MS = 2000;

/** The stderr text of a failed `execFileSync`, or "" when it carried none. @param {unknown} err */
const stderrOf = (err) => {
	const s = typeof err === "object" && err !== null && "stderr" in err ? err.stderr : undefined;
	if (typeof s === "string") return s;
	if (Buffer.isBuffer(s)) return s.toString("utf8");
	return "";
};

/**
 * Is this `gh` failure GitHub's 404 "Not Found" for a missing path — and nothing else?
 * @param {unknown} err
 * @returns {boolean}
 */
export function isGhNotFound(err) {
	return GH_NOT_FOUND_LINE.test(stderrOf(err).replace(/\r/g, ""));
}

/** A one-line description of a failed `gh` call: its stderr when it printed one, else its message. @param {unknown} err */
const describeGhError = (err) => {
	const s = stderrOf(err).trim();
	if (s !== "") return s.replace(/\s*\n\s*/g, " | ");
	return err instanceof Error ? err.message : String(err);
};

/** Block the (synchronous) process for `ms` milliseconds. @param {number} ms */
const sleepSync = (ms) => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * The baseline document at `ref`, read through the contents API. Returns null ONLY on GitHub's
 * 404 "Not Found" (the file did not exist at that commit — a birth). Any other failure is retried
 * once; a second failure throws naming both API errors. A successful read that is not JSON throws.
 *
 * @param {string} ref commit sha
 * @param {object} deps
 * @param {string} deps.repo `owner/name`
 * @param {(args: string[]) => string} [deps.run] shells out to `gh`, returns stdout, throws on non-zero
 * @param {(ms: number) => void} [deps.pause]
 * @returns {unknown}
 */
export function readBaselineAt(ref, { repo, run = gh, pause = sleepSync }) {
	const what = `${BASELINE}@${ref}`;
	const args = ["api", `repos/${repo}/contents/${BASELINE}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"];
	const text = ghRead(args, what, { run, pause, notFoundIsAbsence: true });
	return text === null ? null : parse(text, what);
}

/**
 * One `gh` read with the single retry: any failure is retried once after a pause; a second failure
 * throws naming both attempts' API errors. With `notFoundIsAbsence`, GitHub's 404 "Not Found" is an
 * ANSWER and returns null unretried; without it, a 404 is a failure like any other.
 *
 * @param {string[]} args
 * @param {string} what what is being read, for the error
 * @param {object} deps
 * @param {(args: string[]) => string} [deps.run]
 * @param {(ms: number) => void} [deps.pause]
 * @param {boolean} [deps.notFoundIsAbsence]
 * @returns {string | null} stdout, or null for an answered not-found
 */
export function ghRead(args, what, { run = gh, pause = sleepSync, notFoundIsAbsence = false }) {
	const errors = [];
	for (let attempt = 1; attempt <= GH_READ_ATTEMPTS; attempt++) {
		try {
			return run(args);
		} catch (err) {
			if (notFoundIsAbsence && isGhNotFound(err)) return null; // an ANSWER — the file did not exist at that commit
			errors.push(`attempt ${attempt}: ${describeGhError(err)}`);
			if (attempt < GH_READ_ATTEMPTS) pause(RETRY_PAUSE_MS);
		}
	}
	throw new Error(
		`could not read ${what} from the GitHub API (${errors.join("; ")}). Refusing to judge the ledger: ` +
			`a failed read is not a deleted file, and this guard neither passes nor reports slices it never saw.`,
	);
}

/** `owner/name` of the repository under test, or a throw: without it no API path can be built. */
function repoName() {
	const repo = process.env.GITHUB_REPOSITORY;
	if (!repo) throw new Error("GITHUB_REPOSITORY is unset, so the API paths cannot be built.");
	return repo;
}

/**
 * A pull request's metadata. The metadata reads get the same single retry: a 503 here took the
 * first CI run of #6396 down.
 * @param {number} pr
 * @param {(args: string[]) => string} [run]
 */
function readPullMeta(pr, run = gh) {
	return parse(ghRead(["api", `repos/${repoName()}/pulls/${pr}`], `pulls/${pr}`, { run }), `pulls/${pr}`);
}

/** The head branch prefix of the drafts Mergify opens to test a batch of the dev queue. */
export const MERGIFY_BATCH_PREFIX = "mergify/merge-queue/";

/** The account Mergify opens its batch drafts as. */
export const MERGIFY_BOT = "mergify[bot]";

/**
 * Is this pull request a Mergify batch draft? Only when Mergify itself opened it, from this
 * repository, on a merge-queue branch — the branch name alone is something any fork can choose.
 * @param {any} meta the `pulls/<n>` response
 * @returns {boolean}
 */
export function isMergifyBatch(meta) {
	const ref = meta?.head?.ref;
	return (
		typeof ref === "string" &&
		ref.startsWith(MERGIFY_BATCH_PREFIX) &&
		meta?.user?.login === MERGIFY_BOT &&
		typeof meta?.head?.repo?.full_name === "string" &&
		meta.head.repo.full_name === meta?.base?.repo?.full_name
	);
}

/**
 * The pull request numbers a Mergify batch tests, from its metadata (YAML; the git note's content,
 * or the draft body's fenced block). Strict on purpose: no block-style `pull_requests:` list, an
 * empty one, or a member that is not a positive integer throws — a batch whose members cannot be
 * named cannot be judged.
 * @param {string} text
 * @returns {number[]}
 */
export function parseBatchMetadata(text) {
	const lines = text.replace(/\r/g, "").split("\n");
	const start = lines.findIndex((l) => /^pull_requests:\s*$/.test(l));
	if (start === -1) throw new Error("the Mergify batch metadata has no block-style top-level `pull_requests:` list.");
	const members = [];
	for (const line of lines.slice(start + 1)) {
		if (/^\S/.test(line)) break; // the next top-level key ends the list
		const m = /^\s*-\s*number:\s*(\S+)\s*$/.exec(line);
		if (!m) continue;
		const n = Number(m[1]);
		if (!Number.isInteger(n) || n <= 0) {
			throw new Error(`the Mergify batch metadata names a member that is not a pull request number: ${JSON.stringify(m[1])}.`);
		}
		members.push(n);
	}
	if (members.length === 0) throw new Error("the Mergify batch metadata's `pull_requests:` list names no pull request.");
	return members;
}

/**
 * The members of a Mergify batch draft: from the git note Mergify writes on the batch's head commit,
 * else from the YAML block in the draft's body. Both failing throws, naming both.
 * @param {any} meta the batch draft's `pulls/<n>` response
 * @param {(args: string[]) => string} [run]
 * @returns {number[]}
 */
function readBatchMembers(meta, run = gh) {
	const repo = repoName();
	const ref = `notes/mergify/${meta.head.ref}`;
	let noteError;
	try {
		const refDoc = parse(ghRead(["api", `repos/${repo}/git/ref/${ref}`], ref, { run }), ref);
		const commit = parse(ghRead(["api", `repos/${repo}/git/commits/${refDoc.object.sha}`], `${ref} commit`, { run }), `${ref} commit`);
		const tree = parse(ghRead(["api", `repos/${repo}/git/trees/${commit.tree.sha}?recursive=1`], `${ref} tree`, { run }), `${ref} tree`);
		// A notes tree may fan out (`ab/cdef…`); the path without its slashes is the annotated commit.
		const entry = (tree.tree ?? []).find((e) => e.type === "blob" && e.path.replaceAll("/", "") === meta.head.sha);
		if (!entry) throw new Error(`${ref} carries no note for the batch head ${meta.head.sha}`);
		const text = ghRead(["api", `repos/${repo}/git/blobs/${entry.sha}`, "-H", "Accept: application/vnd.github.raw"], `${ref} note`, { run });
		return parseBatchMetadata(text ?? "");
	} catch (err) {
		noteError = err instanceof Error ? err.message : String(err);
	}
	const block = /```yaml\n([\s\S]*?)```/.exec(typeof meta.body === "string" ? meta.body.replace(/\r/g, "") : "");
	try {
		if (!block) throw new Error("the draft's body has no ```yaml block");
		return parseBatchMetadata(block[1]);
	} catch (err) {
		throw new Error(
			`could not name the members of Mergify batch draft #${meta.number}: the git note failed (${noteError}), and so did ` +
				`the body's metadata block (${err instanceof Error ? err.message : String(err)}). A batch is not judged as one pull request.`,
		);
	}
}

/** The account `.github/workflows/promote.yml` opens promotion PRs as (its GitHub App token). */
export const PROMOTION_BOT = "alethia-labs-ci[bot]";

/**
 * Is this pull request a promotion? Only when the CI app opened it, from this repository, into
 * `main`, on `release/<the first 12 characters of its own head sha>` — exactly what promote.yml
 * creates, and nothing a contributor can reproduce by naming a branch.
 * @param {any} meta the `pulls/<n>` response
 * @returns {boolean}
 */
export function isPromotion(meta) {
	const sha = meta?.head?.sha;
	return (
		typeof sha === "string" &&
		/^[0-9a-f]{40}$/.test(sha) &&
		meta?.head?.ref === `release/${sha.slice(0, 12)}` &&
		meta?.base?.ref === "main" &&
		meta?.user?.login === PROMOTION_BOT &&
		meta?.user?.type === "Bot" &&
		typeof meta?.head?.repo?.full_name === "string" &&
		meta.head.repo.full_name === meta?.base?.repo?.full_name
	);
}

/**
 * The dev pull request a commit is the squash of: the ONE merged PR into dev whose merge commit is
 * exactly this commit. None, or more than one, throws.
 * @param {string} sha the commit
 * @param {any[]} pulls the `commits/<sha>/pulls` response
 * @returns {number}
 */
export function squashedPullRequest(sha, pulls) {
	const hits = (Array.isArray(pulls) ? pulls : []).filter(
		(p) => p?.merge_commit_sha === sha && typeof p?.merged_at === "string" && p?.base?.ref === "dev" && Number.isInteger(p?.number),
	);
	if (hits.length !== 1) {
		throw new Error(`commit ${sha} is the squash of ${hits.length} merged dev pull request(s), not exactly one, so it cannot be judged as one.`);
	}
	return hits[0].number;
}

/** Commits per page of the compare endpoint. */
const COMPARE_PAGE = 100;

/**
 * The pull requests a promotion carries: every commit between main and the release sha, each
 * mapped to the one dev PR it squashes. Fails closed: a short or unreadable commit list, or a
 * commit that maps to no single PR, throws.
 * @param {any} meta the promotion's `pulls/<n>` response
 * @param {(args: string[]) => string} [run]
 * @returns {number[]}
 */
function readPromotionMembers(meta, run = gh) {
	const repo = repoName();
	const commits = [];
	let total = null;
	for (let page = 1; total === null || commits.length < total; page++) {
		const path = `repos/${repo}/compare/${meta.base.sha}...${meta.head.sha}?per_page=${COMPARE_PAGE}&page=${page}`;
		const cmp = parse(ghRead(["api", path], `compare page ${page}`, { run }), `compare page ${page}`);
		if (total === null) total = cmp.total_commits;
		if (!Number.isInteger(total)) throw new Error("the compare endpoint gave no total_commits — refusing to judge a promotion whose size is unknown.");
		const got = Array.isArray(cmp.commits) ? cmp.commits : [];
		if (got.length === 0 && commits.length < total) {
			throw new Error(`the compare endpoint listed ${commits.length} of the promotion's ${total} commits — refusing to judge part of it.`);
		}
		commits.push(...got);
	}
	if (commits.length === 0) throw new Error("the promotion carries no commit — there is nothing it could have earned a slice with.");
	return commits.map((c) => {
		const pulls = parse(ghRead(["api", `repos/${repo}/commits/${c.sha}/pulls`], `pulls of ${c.sha}`, { run }), `pulls of ${c.sha}`);
		return squashedPullRequest(c.sha, pulls);
	});
}

/**
 * A batch's verdict from its members' own verdicts: every finding and note, each naming its PR.
 * @param {{pr: number, findings: string[], notes: string[]}[]} members
 * @returns {{findings: string[], notes: string[]}}
 */
export function combineBatch(members) {
	return {
		findings: members.flatMap((m) => m.findings.map((f) => `#${m.pr}: ${f}`)),
		notes: members.flatMap((m) => m.notes.map((n) => `#${m.pr}: ${n}`)),
	};
}

/**
 * Both sides of the comparison, from the API, at the SAME two commits `gh pr diff` uses.
 * @param {number} pr
 * @param {(args: string[]) => string} [run] shells out to `gh`
 * @param {any} [meta] the `pulls/<n>` response, when the caller has already read it
 * @returns {{before: unknown, after: unknown, changedFiles: string[]}}
 */
function fromPullRequest(pr, run = gh, meta = readPullMeta(pr, run)) {
	const repo = repoName();
	const cmp = parse(ghRead(["api", `repos/${repo}/compare/${meta.base.sha}...${meta.head.sha}`], "compare", { run }), "compare");
	const mergeBase = cmp?.merge_base_commit?.sha;
	if (typeof mergeBase !== "string") throw new Error("the compare endpoint named no merge_base_commit — refusing to diff against the wrong base.");
	// NOT `gh pr diff` — it refuses past 20000 lines and this guard fails closed on the refusal,
	// which took the dev→staging promotion down twice in one day (#4726, #4748). One shared read.
	const changedFiles = changedFilesForPR(pr, run);
	// Only a real 404 is a birth; anything else throws (#6396 — see the header).
	return { before: readBaselineAt(mergeBase, { repo, run }), after: readBaselineAt(meta.head.sha, { repo, run }), changedFiles };
}

/**
 * Both sides from local git, for running this on a branch before pushing.
 * @param {string} base @param {string} head
 */
function fromGit(base, head) {
	const mergeBase = git(["merge-base", base, head]).trim();
	const blob = (ref) => {
		try {
			return JSON.parse(git(["show", `${ref}:${BASELINE}`]));
		} catch {
			return null;
		}
	};
	const changedFiles = git(["diff", "--name-only", `${mergeBase}`, head])
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	return { before: blob(mergeBase), after: blob(head), changedFiles };
}

/**
 * @param {string[]} argv
 * @returns {number} the process exit code
 */
export function main(argv) {
	const base = argv.find((a) => a.startsWith("--base="))?.slice("--base=".length);
	const head = argv.find((a) => a.startsWith("--head="))?.slice("--head=".length);
	const unknown = argv.filter((a) => !/^--(base|head)=/.test(a));
	if (unknown.length > 0) {
		// USAGE, NOT A FINDING — and deliberately NOT a `::error::` annotation. The self-test asserts
		// both usage paths by calling `main()`, so annotating them paints two red annotations onto a
		// step that PASSED, and the next person reading the guards job sees a green check with errors
		// under it. That is the same confusion in mirror image as a `continue-on-error` step reporting
		// `success` with `##[error]` lines in its log. A genuine finding below still annotates.
		console.error(`check-gate-baseline-slice-ownership: unrecognised argument(s): ${unknown.join(" ")}`);
		return 2;
	}

	// The ledger is checked on EVERY invocation, PR or not. A stale exemption is a defect in the
	// tree, and a tree-level defect that is only visible on a pull_request run is one nobody sees.
	const baselineDoc = fs.existsSync(path.join(ROOT, BASELINE)) ? JSON.parse(fs.readFileSync(path.join(ROOT, BASELINE), "utf8")) : null;
	const ledgerProblems = checkLedger(
		TITLE_SOURCES,
		baselineDoc,
		(p) => fs.existsSync(path.join(ROOT, p)),
		(p) => fs.readFileSync(path.join(ROOT, p), "utf8"),
	);
	for (const p of ledgerProblems) console.error(`::error::check-gate-baseline-slice-ownership: ${p}`);

	let inputs;
	if (base !== undefined || head !== undefined) {
		if (base === undefined || head === undefined) {
			console.error("check-gate-baseline-slice-ownership: --base and --head are given together or not at all."); // usage — see above
			return 2;
		}
		inputs = fromGit(base, head);
	} else {
		const pr = prNumber();
		if (pr === null) {
			console.log("check-gate-baseline-slice-ownership: not a pull_request run — there is no PR diff to read, so there is nothing to compare. The TITLE_SOURCES ledger was still checked.");
			return ledgerProblems.length > 0 ? 1 : 0;
		}
		const meta = readPullMeta(pr);
		if (isMergifyBatch(meta)) {
			const members = readBatchMembers(meta);
			if (members.includes(pr)) throw new Error(`Mergify batch draft #${pr} names itself as a member.`);
			console.log(
				`check-gate-baseline-slice-ownership: #${pr} is a Mergify batch testing ${members.map((n) => `#${n}`).join(", ")}. ` +
					`Ownership is a property of ONE pull request, so each is judged on its own diff.`,
			);
			const verdict = combineBatch(members.map((n) => ({ pr: n, ...analyse({ ...fromPullRequest(n) }) })));
			return report(verdict, ledgerProblems, `${members.length} batch member(s)`);
		}
		if (isPromotion(meta)) {
			const members = readPromotionMembers(meta);
			console.log(
				`check-gate-baseline-slice-ownership: #${pr} is a promotion carrying ${members.map((n) => `#${n}`).join(", ")}. ` +
					`Ownership is a property of ONE pull request, so each is judged on its own diff.`,
			);
			const verdict = combineBatch(members.map((n) => ({ pr: n, ...analyse({ ...fromPullRequest(n) }) })));
			return report(verdict, ledgerProblems, `${members.length} promoted pull request(s)`);
		}
		inputs = fromPullRequest(pr, gh, meta);
	}

	return report(analyse({ ...inputs }), ledgerProblems, `${inputs.changedFiles.length} changed file(s)`);
}

/**
 * Print a verdict and return the exit code.
 * @param {{findings: string[], notes: string[]}} verdict
 * @param {string[]} ledgerProblems
 * @param {string} judged what was judged, for the closing line
 * @returns {number}
 */
function report({ findings, notes }, ledgerProblems, judged) {
	for (const n of notes) console.log(`check-gate-baseline-slice-ownership: ${n}`);
	for (const f of findings) console.error(`::error::check-gate-baseline-slice-ownership: ${f}`);
	const total = findings.length + ledgerProblems.length;
	if (total > 0) {
		console.error(
			`\ncheck-gate-baseline-slice-ownership: ${total} finding(s). \`--only\` is file-scoped; a bare \`--write\` ` +
				`REPLACES every slice under the project from one run, and the sibling lane it overwrites is told nothing.`,
		);
		return 1;
	}
	console.log(`check-gate-baseline-slice-ownership: ${judged}; every ledger slice this PR moves is one it has earned.`);
	return 0;
}

// ── self-test ─────────────────────────────────────────────────────────────────────────────────
//
// FIXTURES ARE CAPTURED, NOT COMPOSED, wherever the shape matters: `REAL_*` below are the actual
// before/after slices of `c0a129855` (#4610) and `5364b3e9b` (#4465) as they landed on `dev`, not
// something written afterwards to match the implementation.

function selfTest() {
	let fails = 0;
	const ok = (name, cond, detail = "") => {
		if (cond) console.log(`ok   - ${name}`);
		else {
			console.error(`FAIL - ${name} ${detail}`);
			fails++;
		}
	};

	const doc = (projects) => ({ version: 1, projects });
	const run = (before, after, changedFiles, titleSources = {}) => analyse({ before: doc(before), after: doc(after), changedFiles, titleSources });

	const QA_A = "flows/alerts.spec.ts";
	const QA_B = "flows/rbac.spec.ts";
	const SPEC_A = `apps/console/e2e/${QA_A}`;
	const SPEC_B = `apps/console/e2e/${QA_B}`;

	// ── D1  THE DEFECT ITSELF. A lane rewrote its own spec, and its bare `--write` re-recorded the
	//        sibling's slice from its own run: one entry loosened away from "passed".
	const d1 = run(
		{ qa: { [QA_A]: { "A › x": "passed" }, [QA_B]: { "B › y": "passed" } } },
		{ qa: { [QA_A]: { "A › x": "passed" }, [QA_B]: { "B › y": "failed" } } },
		[SPEC_A, BASELINE],
	);
	ok("D1 a sibling slice LOOSENED by a PR that does not touch the spec is a finding", d1.findings.length === 1, JSON.stringify(d1.findings));
	ok("D1 …and the finding names the spec file", d1.findings.some((f) => f.includes(QA_B)));
	ok("D1 …and the project", d1.findings.some((f) => /project `qa`/.test(f)));
	ok("D1 …and states the mechanism (bare --write REPLACES)", d1.findings.some((f) => /REPLACES every slice/.test(f)));
	ok("D1 …and prints the fix", d1.findings.some((f) => /--write --only=/.test(f)));
	ok("D1 …and shows the value that moved", d1.findings.some((f) => /"passed" → "failed"/.test(f)));

	// ── D2  A DELETED ENTRY. `next = toBaseline(run)` drops anything the run did not produce, and a
	//        dropped entry is not ratcheted at all afterwards — the quietest damage of the three.
	const d2 = run({ qa: { [QA_A]: { "A › x": "passed" }, [QA_B]: { "B › y": "failed" } } }, { qa: { [QA_A]: { "A › x": "passed" }, [QA_B]: {} } }, [SPEC_A, BASELINE]);
	ok("D2 an entry DELETED from a sibling slice is a finding", d2.findings.some((f) => f.includes(QA_B) && /REMOVED/.test(f)), JSON.stringify(d2.findings));
	ok("D2 …and reports it as deleted, not as a value change", d2.findings.some((f) => /\(deleted\)/.test(f)));

	// ── D3  AN ADDED ENTRY. This is the #4433 shape arriving in the wrong PR: the sibling's spec
	//        already landed on `dev` with its slice unregenerated, and this lane's bare `--write`
	//        adopts it. Its value is "passed", which is why R3 is restricted to entries that
	//        EXISTED — an earlier draft exempted this and would have missed the case outright.
	const d3 = run({ qa: { [QA_A]: { "A › x": "passed" }, [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_A]: { "A › x": "passed" }, [QA_B]: { "B › y": "passed", "B › new": "passed" } } }, [SPEC_A, BASELINE]);
	ok("D3 an ADDED \"passed\" entry in a sibling slice is NOT read as a tightening", d3.findings.some((f) => f.includes(QA_B) && /ADDED/.test(f)), JSON.stringify(d3.findings));

	// ── D4  A fixme/skip record swapped for another is a change even though neither side is a
	//        string. Compared by value, so key order is not a rewrite.
	const d4 = run({ qa: { [QA_B]: { "B › y": { fixme: "BUG: a #1" } } } }, { qa: { [QA_B]: { "B › y": { fixme: "BUG: b #2" } } } }, [SPEC_A, BASELINE]);
	ok("D4 a changed fixme in a sibling slice is a finding", d4.findings.length === 1, JSON.stringify(d4.findings));
	const d4b = run({ qa: { [QA_B]: { "B › y": { fixme: "BUG: a #1", skip: "" } } } }, { qa: { [QA_B]: { "B › y": { skip: "", fixme: "BUG: a #1" } } } }, [SPEC_A, BASELINE]);
	ok("D4 …but a REORDERED record is not a change at all", d4b.findings.length === 0 && /no ledger slice/.test(d4b.notes[0]), JSON.stringify(d4b));

	// ── R1  the ordinary case.
	const r1 = run({ qa: { [QA_B]: { "B › y": "failed" } } }, { qa: { [QA_B]: { "B › y": { skip: "no seat" } } } }, [SPEC_B, BASELINE]);
	ok("R1 a slice for a spec the PR DOES modify is fine", r1.findings.length === 0, JSON.stringify(r1.findings));
	// A slice is earned by THE spec file, and the two ways to lose that boundary are both live here.
	// `flows/rbac.negative.spec.ts` is a real sibling of `flows/rbac.spec.ts` that any stem-substring
	// match would swallow; `xflows/rbac.spec.ts` is the other end — a path that ENDS WITH the slice
	// key and is a different file, which is what the leading `/` in `endsWith("/" + file)` refuses.
	const r1n = run({ qa: { [QA_B]: { "B › y": "failed" } } }, { qa: { [QA_B]: { "B › y": "failed", "B › z": "failed" } } }, [`apps/console/e2e/flows/rbac.negative.spec.ts`, BASELINE]);
	ok("R1 …and a NEAR-MISS filename does not count as modifying it", r1n.findings.length === 1, JSON.stringify(r1n.findings));
	const r1b = run({ qa: { [QA_B]: { "B › y": "failed" } } }, { qa: { [QA_B]: { "B › y": "failed", "B › z": "failed" } } }, [`apps/console/e2e/xflows/rbac.spec.ts`, BASELINE]);
	ok("R1 …and a path that merely ENDS WITH the slice key is a different file", r1b.findings.length === 1, JSON.stringify(r1b.findings));

	// ── R2  a bootstrap capture (#4532 captured audit-interaction's 48 entries this way).
	const r2 = run({ qa: { [QA_A]: { "A › x": "passed" } } }, { qa: { [QA_A]: { "A › x": "passed" } }, "audit-interaction": { "audit/destructive.spec.ts": { "a": "passed", "b": "failed" } } }, [SPEC_A, BASELINE]);
	ok("R2 a brand-new slice is not a finding", r2.findings.length === 0, JSON.stringify(r2.findings));
	ok("R2 …and says why", r2.notes.some((n) => /NEW slice/.test(n)));
	// …but the SECOND change to that same slice is judged like any other.
	const r2b = run({ qa: { [QA_A]: { "A › x": "passed" } }, ai: { "c.spec.ts": { a: "passed" } } }, { qa: { [QA_A]: { "A › x": "passed" } }, ai: { "c.spec.ts": { a: "failed" } } }, [SPEC_A, BASELINE]);
	ok("R2 …and an EXISTING slice gets no bootstrap pass", r2b.findings.length === 1, JSON.stringify(r2b.findings));

	// ── R3  the loud-if-wrong direction (#4390 moved five audit/routes entries for routes #4351 fixed).
	const r3 = run({ qa: { [QA_B]: { "B › y": "failed", "B › z": { fixme: "BUG: x #1" } } } }, { qa: { [QA_B]: { "B › y": "passed", "B › z": "passed" } } }, [SPEC_A, BASELINE]);
	ok("R3 a sibling slice that only TIGHTENS to passed is not a finding", r3.findings.length === 0, JSON.stringify(r3.findings));
	ok("R3 …and says the ratchet is what makes it safe", r3.notes.some((n) => /loud if wrong/.test(n)));
	// One loosening among the tightenings takes the whole slice back out of the exemption: a bare
	// `--write` produces both at once, and exempting per-entry would let the damage through beside
	// an improvement.
	const r3b = run({ qa: { [QA_B]: { "B › y": "failed", "B › z": "passed" } } }, { qa: { [QA_B]: { "B › y": "passed", "B › z": "failed" } } }, [SPEC_A, BASELINE]);
	ok("R3 …but ONE loosening among tightenings is still a finding", r3b.findings.length === 1, JSON.stringify(r3b.findings));

	// ── R4  a deliberate ledger move (#4465, #4390 — whole diff is the baseline).
	const r4 = run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "failed" } } }, [BASELINE]);
	ok("R4 a PR whose ONLY change is the baseline is a declared ledger move", r4.findings.length === 0, JSON.stringify(r4.findings));
	ok("R4 …and the note states the guard cannot separate it from the defect", r4.notes.some((n) => /cannot separate/.test(n)));
	const r4b = run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "failed" } } }, [BASELINE, "README.md"]);
	ok("R4 …and ONE more file in the diff ends the exemption", r4b.findings.length === 1, JSON.stringify(r4b.findings));

	// ── A MERGIFY BATCH. The incident: #10470 changed nothing but the ledger (R4) and was batched
	// with #10460, which changed code. Judged as ONE diff the batch reds; judged per member it passes.
	const ledgerOnly = { pr: 10470, ...run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "passed", "B › z": "passed" } } }, [BASELINE]) };
	const codeOnly = { pr: 10460, ...run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "passed" } } }, ["README.md"]) };
	const asOne = run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "passed", "B › z": "passed" } } }, [BASELINE, "README.md"]);
	ok("BATCH judged as ONE diff, a ledger-only member reds the batch (the defect)", asOne.findings.length === 1, JSON.stringify(asOne.findings));
	const batch = combineBatch([codeOnly, ledgerOnly]);
	ok("BATCH judged per member, the ledger-only member is R4 and the batch passes", batch.findings.length === 0, JSON.stringify(batch.findings));
	ok("BATCH …and each note names its pull request", batch.notes.some((n) => n.startsWith("#10470: ") && /R4/.test(n)), JSON.stringify(batch.notes));
	// …and per-member judgment does not LEND one member's spec edit to another's slice (R1 across PRs).
	const specEdit = { pr: 1, ...run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "passed" } } }, [SPEC_B]) };
	const unearned = { pr: 2, ...run({ qa: { [QA_B]: { "B › y": "passed" } } }, { qa: { [QA_B]: { "B › y": "failed" } } }, [BASELINE, "README.md"]) };
	const lent = combineBatch([specEdit, unearned]);
	ok("BATCH a member's unearned slice is a finding even when ANOTHER member edits the spec", lent.findings.length === 1 && lent.findings[0].startsWith("#2: "), JSON.stringify(lent.findings));

	// The metadata, captured verbatim from the note on batch draft #10485 and the body of #10480.
	const NOTE_10485 = "all_scopes: false\nchecking_base_sha: 4caf5b7eb0661082bac1f90cd24eda2673befb61\nprevious_check_retries: []\nprevious_failed_batches: []\npull_requests:\n  - number: 10457\n    scopes: []\nqueue_base_sha: d035451b26282bc5511fbb9305ee88197d89eb44\nscopes: []\n";
	ok("BATCH metadata: the captured note names its one member", JSON.stringify(parseBatchMetadata(NOTE_10485)) === "[10457]");
	const BODY_10480 = "---\nall_scopes: false\nchecking_base_sha: 8db32569da75cb27c17c146b27535bebd34f0148\nprevious_check_retries: []\nprevious_failed_batches: []\npull_requests:\n  - number: 10460\n    scopes: []\n  - number: 10470\n    scopes: []\nqueue_base_sha: 26adcdc2c4c66d6e49f0bc681dcad9649bdbfa49\nscopes: []\n...\n";
	ok("BATCH metadata: the captured body block names both members", JSON.stringify(parseBatchMetadata(BODY_10480)) === "[10460,10470]");
	const throwsOn = (text) => {
		try {
			parseBatchMetadata(text);
			return false;
		} catch {
			return true;
		}
	};
	ok("BATCH metadata: no `pull_requests:` list is a refusal", throwsOn("all_scopes: false\nscopes: []\n"));
	ok("BATCH metadata: an inline empty list is a refusal", throwsOn("pull_requests: []\n"));
	ok("BATCH metadata: a list naming nobody is a refusal", throwsOn("pull_requests:\nscopes: []\n"));
	ok("BATCH metadata: a member that is not a number is a refusal", throwsOn("pull_requests:\n  - number: abc\n"));
	ok("BATCH metadata: a `number:` under a LATER key is not a member", JSON.stringify(parseBatchMetadata("pull_requests:\n  - number: 7\nprevious_failed_batches:\n  - number: 9\n")) === "[7]");

	const META = (over = {}) => ({
		head: { ref: "mergify/merge-queue/a-b", repo: { full_name: "o/r" } },
		base: { repo: { full_name: "o/r" } },
		user: { login: MERGIFY_BOT },
		...over,
	});
	ok("BATCH detection: Mergify's own merge-queue draft is a batch", isMergifyBatch(META()));
	ok("BATCH detection: the branch name alone is not (anyone may choose it)", !isMergifyBatch(META({ user: { login: "someone" } })));
	ok("BATCH detection: a fork's branch is not", !isMergifyBatch(META({ head: { ref: "mergify/merge-queue/a-b", repo: { full_name: "fork/r" } } })));
	ok("BATCH detection: an ordinary branch is not", !isMergifyBatch(META({ head: { ref: "feat/x", repo: { full_name: "o/r" } } })));

	// ── A PROMOTION. The incident: #10497 (release/27a7f17fe6c4 → main) carried #10487, #10440,
	// #10447 and #10470. #10470 changed nothing but the billing slice (R4); the spec edit that earned
	// it (#10443) was already on main. As ONE diff nothing excuses the slice; per member it is R4.
	const billingBefore = { qa: { [QA_B]: { "B › y": "passed" } } };
	const billingAfter = { qa: { [QA_B]: { "B › y": "passed", "B › z": "passed", "B › w": "passed" } } };
	const promotedAsOne = run(billingBefore, billingAfter, [BASELINE, "scripts/ci/check-gate-baseline-slice-ownership.mjs", "apps/console/app/globals.css", "apps/console/components/jobs/jobs-view.tsx"]);
	ok("PROMOTION judged as ONE diff, the carried ledger-only PR reds it (the incident)", promotedAsOne.findings.length === 1, JSON.stringify(promotedAsOne.findings));
	const promoted = combineBatch([
		{ pr: 10487, ...run(billingBefore, billingBefore, ["scripts/ci/check-gate-baseline-slice-ownership.mjs"]) },
		{ pr: 10440, ...run(billingBefore, billingBefore, ["apps/console/app/globals.css"]) },
		{ pr: 10447, ...run(billingBefore, billingBefore, ["apps/console/components/jobs/jobs-view.tsx"]) },
		{ pr: 10470, ...run(billingBefore, billingAfter, [BASELINE]) },
	]);
	ok("PROMOTION judged per carried PR, it passes", promoted.findings.length === 0, JSON.stringify(promoted.findings));
	ok("PROMOTION …and the R4 note names #10470", promoted.notes.some((n) => n.startsWith("#10470: ") && /R4/.test(n)), JSON.stringify(promoted.notes));

	const SHA = "27a7f17fe6c4a436cceb5719c8b855b590c6e0d2";
	const PROMO = (over = {}) => ({
		head: { ref: "release/27a7f17fe6c4", sha: SHA, repo: { full_name: "o/r" } },
		base: { ref: "main", repo: { full_name: "o/r" } },
		user: { login: PROMOTION_BOT, type: "Bot" },
		...over,
	});
	ok("PROMOTION detection: promote.yml's PR (captured shape of #10497) is a promotion", isPromotion(PROMO()));
	ok("PROMOTION detection: a release/ branch opened by a person is not", !isPromotion(PROMO({ user: { login: "someone", type: "User" } })));
	ok("PROMOTION detection: a release/ branch that does not name its own head sha is not", !isPromotion(PROMO({ head: { ref: "release/000000000000", sha: SHA, repo: { full_name: "o/r" } } })));
	ok("PROMOTION detection: into dev is not", !isPromotion(PROMO({ base: { ref: "dev", repo: { full_name: "o/r" } } })));
	ok("PROMOTION detection: from a fork is not", !isPromotion(PROMO({ head: { ref: "release/27a7f17fe6c4", sha: SHA, repo: { full_name: "fork/r" } } })));
	ok("PROMOTION detection: a Mergify batch is not a promotion", !isPromotion(META()));

	const merged = (number, sha, base = "dev") => ({ number, merge_commit_sha: sha, merged_at: "2026-12-30T00:00:00Z", base: { ref: base } });
	ok("PROMOTION member: a commit maps to the dev PR it squashes", squashedPullRequest("c1", [merged(10470, "c1")]) === 10470);
	ok("PROMOTION member: an open PR that merely CONTAINS the commit is not it", squashedPullRequest("c1", [{ number: 9, merge_commit_sha: null, merged_at: null, base: { ref: "dev" } }, merged(10470, "c1")]) === 10470);
	const memberThrows = (sha, pulls) => {
		try {
			squashedPullRequest(sha, pulls);
			return false;
		} catch {
			return true;
		}
	};
	ok("PROMOTION member: a commit no PR squashed is a refusal", memberThrows("c1", []));
	ok("PROMOTION member: a PR merged into main, not dev, is not a member", memberThrows("c1", [merged(5, "c1", "main")]));
	ok("PROMOTION member: two PRs claiming one commit is a refusal", memberThrows("c1", [merged(5, "c1"), merged(6, "c1")]));

	// ── R5  generated titles.
	const TS = {
		"audit-interaction|audit/destructive.spec.ts": { sources: ["apps/console/destructive-actions.yaml"], reason: "x".repeat(REASON_FLOOR) },
	};
	const before5 = { "audit-interaction": { "audit/destructive.spec.ts": { "org.delete — declares none (missing)": "passed" } } };
	const after5 = { "audit-interaction": { "audit/destructive.spec.ts": { "org.delete — declares alert-dialog (confirmed)": "passed" } } };
	const r5 = run(before5, after5, ["apps/console/destructive-actions.yaml", BASELINE], TS);
	ok("R5 a declared generated slice is excused when the PR moves its SOURCE", r5.findings.length === 0, JSON.stringify(r5.findings));
	const r5b = run(before5, after5, ["apps/console/components/org/delete.tsx", BASELINE], TS);
	ok("R5 …and is NOT excused when the PR moves neither the spec nor a source", r5b.findings.length === 1, JSON.stringify(r5b.findings));
	ok("R5 …and the refusal says the entry exists but was not satisfied", r5b.findings.some((f) => /IS declared in TITLE_SOURCES/.test(f)));
	const r5c = run(before5, after5, ["apps/console/destructive-actions.yaml", BASELINE], {});
	ok("R5 …and an UNDECLARED slice gets no exemption from a source it never named", r5c.findings.length === 1, JSON.stringify(r5c.findings));

	// ── the blind cases. A guard that answers on no input is the defect it is guarding against.
	const blind = run({ qa: { [QA_B]: { a: "passed" } } }, { qa: { [QA_B]: { a: "failed" } } }, []);
	ok("an EMPTY changed-file list is refused, not read as a clean PR", blind.findings.some((f) => /no measurement/.test(f)), JSON.stringify(blind.findings));
	const none = run({ qa: { [QA_B]: { a: "passed" } } }, { qa: { [QA_B]: { a: "passed" } } }, [SPEC_A]);
	ok("a PR that moves no slice at all is clean", none.findings.length === 0 && none.notes.some((n) => /no ledger slice/.test(n)));
	const born = analyse({ before: null, after: doc({ qa: { [QA_B]: { a: "passed" } } }), changedFiles: [BASELINE, SPEC_A], titleSources: {} });
	ok("the ledger's BIRTH (no `before` at all) is every slice new, not every slice a finding", born.findings.length === 0, JSON.stringify(born.findings));

	// ── diffSlices directly.
	const ds = diffSlices(doc({ a: { "f.spec.ts": { t: "passed" } } }), doc({ a: { "f.spec.ts": { t: "failed" } }, b: { "g.spec.ts": { u: "passed" } } }));
	ok("diffSlices reports one slice per (project, file)", ds.length === 2 && ds[0].project === "a" && ds[1].project === "b", JSON.stringify(ds));
	ok("diffSlices marks a slice that did not exist before", ds[1].existedBefore === false && ds[0].existedBefore === true);

	// ── THE LEDGER, BOTH DIRECTIONS ───────────────────────────────────────────────────────────
	const GEN = "test(`${entry.id} — declares ${entry.confirm}`, async () => {});";
	const LIT = 'test("a fixed title", async () => {});';
	const goodLedger = { "p|f.spec.ts": { sources: ["src/data.yaml"], reason: "y".repeat(REASON_FLOOR) } };
	const baseDoc = doc({ p: { "f.spec.ts": { t: "passed" } } });
	const has = (set) => (q) => set.has(q);
	const present = new Set(["src/data.yaml", "apps/console/e2e/f.spec.ts"]);
	ok("L0 a well-formed entry is accepted", checkLedger(goodLedger, baseDoc, has(present), () => GEN).length === 0, JSON.stringify(checkLedger(goodLedger, baseDoc, has(present), () => GEN)));
	const noSlice = checkLedger(goodLedger, doc({ p: {} }), has(present), () => GEN);
	ok("L1 an entry whose SLICE is gone is stale", noSlice.some((p) => /OUTLIVED its subject/.test(p)), JSON.stringify(noSlice));
	const noSrc = checkLedger(goodLedger, baseDoc, has(new Set(["apps/console/e2e/f.spec.ts"])), () => GEN);
	ok("L2 an entry whose SOURCE file is gone is stale", noSrc.some((p) => /declared source .* does not exist/.test(p)), JSON.stringify(noSrc));
	const noSpec = checkLedger(goodLedger, baseDoc, has(new Set(["src/data.yaml"])), () => GEN);
	ok("L3 an entry whose SPEC file is gone is stale", noSpec.some((p) => /f\.spec\.ts` does not exist/.test(p)), JSON.stringify(noSpec));
	const notGen = checkLedger(goodLedger, baseDoc, has(present), () => LIT);
	ok("L4 an entry whose spec no longer BUILDS a title is stale — the direction a path check cannot see", notGen.some((p) => /no longer builds any test title/.test(p)), JSON.stringify(notGen));
	const thin = checkLedger({ "p|f.spec.ts": { sources: ["src/data.yaml"], reason: "generated" } }, baseDoc, has(present), () => GEN);
	ok("L5 a reason under the floor is refused", thin.some((p) => /under the/.test(p)), JSON.stringify(thin));
	const noSources = checkLedger({ "p|f.spec.ts": { sources: [], reason: "z".repeat(REASON_FLOOR) } }, baseDoc, has(present), () => GEN);
	ok("L6 an entry naming no sources can never be satisfied and is refused", noSources.some((p) => /names no source paths/.test(p)), JSON.stringify(noSources));
	const badKey = checkLedger({ "nopipe": { sources: ["src/data.yaml"], reason: "z".repeat(REASON_FLOOR) } }, baseDoc, has(present), () => GEN);
	ok("L7 a malformed key is refused rather than silently never matching", badKey.some((p) => /not `<project>\|<spec file>`/.test(p)), JSON.stringify(badKey));

	// ── THE SHIPPED LEDGER, AGAINST THE REAL TREE. The assertions above run on fixtures; this one
	//    runs on what is actually committed, so an entry that goes stale on `dev` reds here too.
	const realDoc = JSON.parse(fs.readFileSync(path.join(ROOT, BASELINE), "utf8"));
	const real = checkLedger(
		TITLE_SOURCES,
		realDoc,
		(p) => fs.existsSync(path.join(ROOT, p)),
		(p) => fs.readFileSync(path.join(ROOT, p), "utf8"),
	);
	ok("the SHIPPED TITLE_SOURCES is current against the real tree", real.length === 0, JSON.stringify(real));
	ok("…and it is not empty (an empty ledger would pass every assertion above vacuously)", Object.keys(TITLE_SOURCES).length >= 2);

	// ── CAPTURED, NOT COMPOSED. `c0a129855` (#4610) rewrote two rbac specs and moved
	//    audit/destructive.spec.ts by 7 added / 7 removed WITHOUT touching it, because #4610 added
	//    confirmations that the registry records. That is the exact PR this guard must not red.
	const REAL_BEFORE = { "audit-interaction": { "audit/destructive.spec.ts": { "member.remove — declares none (missing)": "passed" } }, qa: { [QA_B]: { "B › y": "failed" } } };
	const REAL_AFTER = { "audit-interaction": { "audit/destructive.spec.ts": { "member.remove — declares confirm-dialog (confirmed)": "passed" } }, qa: { [QA_B]: { "B › y": "passed" } } };
	const real4610 = analyse({
		before: doc(REAL_BEFORE),
		after: doc(REAL_AFTER),
		changedFiles: [SPEC_B, "apps/console/destructive-actions.yaml", "apps/console/components/org/members.tsx", BASELINE],
	});
	ok("#4610's real shape (spec + registry + app code) is clean under the SHIPPED ledger", real4610.findings.length === 0, JSON.stringify(real4610.findings));
	// …and the same PR with the registry edit removed is a finding, which is what makes the line above
	// mean something rather than being satisfied by the exemption's mere presence.
	const real4610b = analyse({ before: doc(REAL_BEFORE), after: doc(REAL_AFTER), changedFiles: [SPEC_B, "apps/console/components/org/members.tsx", BASELINE] });
	ok("…and IS a finding once the registry edit that justified it is taken away", real4610b.findings.length === 1, JSON.stringify(real4610b.findings));

	// ── THE READ, #6396. A failed API read is not a deleted file. Stderr lines below are what
	//    `gh api` actually printed against this repo on 2026-11-03, not composed to fit the matcher.
	const ghFail = (line) => Object.assign(new Error(`Command failed: gh api …\n${line}\n`), { status: 1, stderr: `${line}\n` });
	const NOT_FOUND = "gh: Not Found (HTTP 404)";
	const NO_COMMIT = "gh: No commit found for the ref deadbeefdeadbeef (HTTP 404)";
	const BAD_GATEWAY = "gh: Server Error (HTTP 502)";
	const scripted = (...outcomes) => {
		const calls = [];
		return {
			calls,
			run: (args) => {
				calls.push(args);
				const o = outcomes.shift();
				if (o === undefined) throw new Error("scripted gh: called more often than the test allowed");
				if (o instanceof Error) throw o;
				return o;
			},
		};
	};
	const tryRead = (s) => {
		try {
			return { value: readBaselineAt("abc123", { repo: "o/r", run: s.run, pause: () => {} }), error: null };
		} catch (e) {
			return { value: undefined, error: e instanceof Error ? e.message : String(e) };
		}
	};
	const DOC_TEXT = JSON.stringify(doc({ qa: { [QA_B]: { a: "passed" } } }));

	const b1 = scripted(ghFail(NOT_FOUND));
	const b1r = tryRead(b1);
	ok("B1 a 404 Not Found is ABSENCE (null), not an error", b1r.error === null && b1r.value === null, JSON.stringify(b1r));
	ok("B1 …and is an answer, so it is NOT retried", b1.calls.length === 1, String(b1.calls.length));
	const b2 = scripted(ghFail(BAD_GATEWAY), ghFail(BAD_GATEWAY));
	const b2r = tryRead(b2);
	ok("B2 a non-404 failure on both attempts THROWS rather than reading as absence", b2r.error !== null && b2r.value === undefined, JSON.stringify(b2r));
	ok("B2 …and the error names the API error and the file", /HTTP 502/.test(b2r.error ?? "") && (b2r.error ?? "").includes(BASELINE), JSON.stringify(b2r));
	ok("B2 …after exactly ONE retry", b2.calls.length === 2, String(b2.calls.length));
	const b3 = scripted(ghFail(BAD_GATEWAY), DOC_TEXT);
	const b3r = tryRead(b3);
	ok("B3 one transient failure then success is READ CORRECTLY", b3r.error === null && JSON.stringify(b3r.value) === DOC_TEXT, JSON.stringify(b3r));
	const b4 = scripted(ghFail(NO_COMMIT), ghFail(NO_COMMIT));
	const b4r = tryRead(b4);
	ok("B4 a 404 about the REF ('No commit found') is NOT absence — it throws", b4r.error !== null && /No commit found/.test(b4r.error), JSON.stringify(b4r));
	const b5 = scripted(ghFail("gh: Branch Not Found (HTTP 404)"), ghFail("gh: Branch Not Found (HTTP 404)"));
	const b5r = tryRead(b5);
	ok("B5 a line that merely CONTAINS 'Not Found (HTTP 404)' is not the not-found line", b5r.error !== null, JSON.stringify(b5r));
	const b6 = scripted(Object.assign(new Error("spawnSync gh ENOENT"), { code: "ENOENT" }), Object.assign(new Error("spawnSync gh ENOENT"), { code: "ENOENT" }));
	const b6r = tryRead(b6);
	ok("B6 a failure with no stderr at all (gh missing) throws and names it", b6r.error !== null && /ENOENT/.test(b6r.error), JSON.stringify(b6r));
	const b7 = scripted("<html>rate limited</html>");
	const b7r = tryRead(b7);
	ok("B7 a read that SUCCEEDS but is not JSON throws, unretried", b7r.error !== null && /not JSON/.test(b7r.error) && b7.calls.length === 1, JSON.stringify(b7r));
	const b8 = scripted(ghFail(NOT_FOUND), ghFail(NOT_FOUND));
	const b8r = (() => {
		try {
			return { value: ghRead(["api", "repos/o/r/pulls/1"], "pulls/1", { run: b8.run, pause: () => {} }), error: null };
		} catch (e) {
			return { value: undefined, error: e instanceof Error ? e.message : String(e) };
		}
	})();
	ok("B8 a 404 on a METADATA read is a failure, not absence — it throws after one retry", b8r.error !== null && /pulls\/1/.test(b8r.error) && b8.calls.length === 2, JSON.stringify(b8r));

	// …and END TO END, through a real process with a fake `gh` first on PATH. The rows above call
	// the reader directly; these prove the real `execFileSync` error shape reaches the matcher and
	// that `main`'s exit code and output are what a CI log would show. (b) must produce NEITHER a
	// slice finding NOR the pass line — a guard that cannot read its input says only that.
	const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-baseline-fake-gh-"));
	try {
		const fakeGh = path.join(fakeDir, "gh");
		fs.writeFileSync(
			fakeGh,
			`#!${process.execPath}
const fs = require("fs");
const a = process.argv.slice(2);
const out = (o) => { process.stdout.write(typeof o === "string" ? o : JSON.stringify(o)); process.exit(0); };
if (a[0] === "pr" && a[1] === "diff") out(process.env.FAKE_GH_FILES.split(",").join("\\n") + "\\n");
const p = a[1] || "";
if (/\\/pulls\\/\\d+$/.test(p)) {
	fs.appendFileSync(process.env.FAKE_GH_LOG, "PULLS\\n");
	const k = fs.readFileSync(process.env.FAKE_GH_LOG, "utf8").split("\\n").filter((l) => l === "PULLS").length;
	if (process.env.FAKE_GH_PULLS === "503once" && k === 1) { process.stderr.write("gh: HTTP 503\\n"); process.exit(1); }
}
if (/\\/pulls\\/\\d+$/.test(p)) out({ base: { sha: "BASESHA" }, head: { sha: "HEADSHA" } });
if (/\\/compare\\//.test(p)) out({ merge_base_commit: { sha: "MERGEBASE" } });
const side = /ref=MERGEBASE$/.test(p) ? "BEFORE" : "AFTER";
fs.appendFileSync(process.env.FAKE_GH_LOG, side + "\\n");
const n = fs.readFileSync(process.env.FAKE_GH_LOG, "utf8").split("\\n").filter((l) => l === side).length;
const mode = process.env["FAKE_GH_" + side];
const fail = (line, msg, code) => { process.stdout.write(JSON.stringify({ message: msg, status: String(code) })); process.stderr.write(line + "\\n"); process.exit(1); };
if (mode === "404") fail(${JSON.stringify(NOT_FOUND)}, "Not Found", 404);
if (mode === "502" || (mode === "502once" && n === 1)) fail(${JSON.stringify(BAD_GATEWAY)}, "Server Error", 502);
out(process.env.FAKE_GH_DOC);
`,
			{ mode: 0o755 },
		);
		const event = path.join(fakeDir, "event.json");
		fs.writeFileSync(event, JSON.stringify({ pull_request: { number: 1 } }));
		const e2e = (before, after, pulls = "ok") => {
			const log = path.join(fakeDir, `log-${before}-${after}-${pulls}`);
			const env = {
				...process.env,
				PATH: `${fakeDir}${path.delimiter}${process.env.PATH ?? ""}`,
				GITHUB_EVENT_NAME: "pull_request",
				GITHUB_EVENT_PATH: event,
				GITHUB_REPOSITORY: "o/r",
				FAKE_GH_FILES: [SPEC_A, BASELINE].join(","),
				FAKE_GH_DOC: DOC_TEXT,
				FAKE_GH_LOG: log,
				FAKE_GH_BEFORE: before,
				FAKE_GH_AFTER: after,
				FAKE_GH_PULLS: pulls,
			};
			let res;
			try {
				const stdout = execFileSync(process.execPath, [fileURLToPath(import.meta.url)], { encoding: "utf8", stdio: "pipe", env });
				res = { rc: 0, out: stdout };
			} catch (e) {
				res = { rc: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
			}
			const reads = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
			return { ...res, reads };
		};
		const PASS_LINE = /every ledger slice this PR moves is one it has earned/;
		const SLICE_FINDING = /the slice for `|NEW slice|REMOVED|ADDED/;

		const ea = e2e("404", "ok");
		ok("E(a) a 404 on the BEFORE ref is the ledger's birth: exit 0, every slice new", ea.rc === 0 && /NEW slice/.test(ea.out) && PASS_LINE.test(ea.out), JSON.stringify(ea));
		for (const [before, after, side] of [
			["502", "ok", "BEFORE"],
			["ok", "502", "AFTER"],
		]) {
			const eb = e2e(before, after);
			ok(`E(b) a non-404 failure on the ${side} ref exits NON-ZERO`, eb.rc === 1, JSON.stringify(eb));
			ok(`E(b) …and names the API error (${side})`, /::error::check-gate-baseline-slice-ownership: could not read .*HTTP 502/.test(eb.out), JSON.stringify(eb.out));
			ok(`E(b) …and produces NO slice finding and NO pass line (${side})`, !SLICE_FINDING.test(eb.out) && !PASS_LINE.test(eb.out), JSON.stringify(eb.out));
			ok(`E(b) …after exactly one retry of that side (${side})`, eb.reads.filter((r) => r === side).length === 2, JSON.stringify(eb.reads));
		}
		const ec = e2e("ok", "502once");
		ok("E(c) one transient failure on the AFTER ref, then success, reads the ledger correctly", ec.rc === 0 && /changes no ledger slice/.test(ec.out) && PASS_LINE.test(ec.out), JSON.stringify(ec));
		ok("E(c) …and it was in fact retried", ec.reads.filter((r) => r === "AFTER").length === 2, JSON.stringify(ec.reads));
		const ed = e2e("ok", "ok", "503once");
		ok("E(d) one 503 on the PR-METADATA read (the first CI run of #6396), then success, is retried and reads correctly", ed.rc === 0 && PASS_LINE.test(ed.out) && ed.reads.filter((r) => r === "PULLS").length === 2, JSON.stringify(ed));
	} finally {
		fs.rmSync(fakeDir, { recursive: true, force: true });
	}

	// ── argument handling.
	ok("an unrecognised argument exits 2 rather than checking something else", main(["--all-of-them"]) === 2);
	ok("--base without --head exits 2", main(["--base=dev"]) === 2);
	// …and a USAGE error must not paint a workflow annotation. Asserted through a real subprocess
	// because the thing under test is what reaches the runner's stderr, which an in-process call
	// cannot show: `::error::` on stdout/stderr is how GitHub renders a red annotation, and the two
	// assertions above CALL `main`, so annotating usage puts two red annotations under a step that
	// passed. The first CI run of this file did exactly that.
	const usage = (() => {
		try {
			execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--all-of-them"], { encoding: "utf8", stdio: "pipe" });
			return { rc: 0, err: "" };
		} catch (e) {
			return { rc: e.status ?? 1, err: `${e.stdout ?? ""}${e.stderr ?? ""}` };
		}
	})();
	ok("a usage error exits 2 from a real process", usage.rc === 2, JSON.stringify(usage));
	ok("…and prints NO `::error::` annotation, so a passing step cannot render red", !usage.err.includes("::error::"), JSON.stringify(usage.err));
	ok("…while still saying what was wrong", /unrecognised argument\(s\): --all-of-them/.test(usage.err), JSON.stringify(usage.err));

	if (fails > 0) {
		console.error(`\ncheck-gate-baseline-slice-ownership self-test: ${fails} failure(s)`);
		process.exit(1);
	}
	console.log("\nself-test: all passed");
}

// ── entry ─────────────────────────────────────────────────────────────────────────────────────
//
// Guarded on being the process's own entry point, and the comparison is `path.resolve(argv[1])`
// against `fileURLToPath(import.meta.url)` — NOT `import.meta.url === \`file://${process.argv[1]}\``,
// which differs on a percent-encoded path and on a symlinked checkout. The mutation harness beside
// this file shells out rather than importing, but `check-guards-independent.mjs` and the self-test
// both import from here, and a CLI that ran on import could `process.exit` inside them.
const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	if (process.argv.includes("--self-test")) {
		selfTest();
	} else {
		try {
			process.exit(main(process.argv.slice(2)));
		} catch (err) {
			console.error(`::error::check-gate-baseline-slice-ownership: ${err instanceof Error ? err.message : String(err)}`);
			process.exit(1);
		}
	}
}
