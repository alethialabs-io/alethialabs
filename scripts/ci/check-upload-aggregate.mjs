#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// `if-no-files-found: error` is AGGREGATE. A step that lists several paths under it cannot fail
// the way the setting reads.
//
// WHY THIS EXISTS (#4347). `actions/upload-artifact` runs ONE combined glob search over every
// pattern in `path:` and then applies `if-no-files-found` to the whole of it — the test in its
// source is
//
//     if (searchResult.filesToUpload.length === 0)
//
// over the files found across ALL patterns, not a per-pattern check. So `error` fires only when
// NOTHING AT ALL matched: any one path matching covers for every other path producing nothing.
// The action's README does not say this — it says only "The desired behavior if no files are found
// using the provided path" — which is exactly why the configuration reads as stricter than it is.
//
// Both live instances were in ci.yml and both were the bad kind, where the path that always
// matches is the one riding along:
//
//     path: |
//       ts-coverage-floors/                                   ← the thing the dispatch exists for
//       packages/plan-catalog/coverage/coverage-final.json    ← a fixture, always present
//     if-no-files-found: error
//
// An empty `ts-coverage-floors/` uploaded happily and the dispatch reported success having armed
// nothing. The artefact that exists to make the failure visible was the one hiding it.
//
// WHY A GUARD AND NOT JUST THE EDIT. The instinct on finding a missing file in an artifact is to
// ADD ITS PATH to the existing step — the smallest possible diff, and it makes the problem worse
// every time: each entry added widens the set of ways the guard can be satisfied by something
// other than the thing it is guarding. That edit is one line, is invisible in review, and puts the
// repo straight back where it was. Splitting the two sites without leaving something behind to
// refuse the re-merge fixes today only.
//
//   node scripts/ci/check-upload-aggregate.mjs
//   node scripts/ci/check-upload-aggregate.mjs --self-test
//   node scripts/ci/check-upload-aggregate.mutations.mjs   ← proves the self-test can FAIL
//
// That third command is the one that makes the second mean anything: it reverts each fix below in
// turn and requires the self-test to go red and name the case that fix exists for. A guard shipped
// alongside its own fix passes trivially, so the evidence is not that the test passes — it is that
// it fails when the implementation is broken, and that evidence has to stay re-runnable.
//
// THE RULE, stated as a shape rather than as a text pattern: an `actions/upload-artifact` step
// whose `with.path` RESOLVES to two or more inclusion entries, and whose `with.if-no-files-found`
// resolves to `error`. Resolves, not "is written as": a first pass of this check tested the written
// form and an adversarial read found SIX valid-YAML spellings of the identical defective step that
// all walked past it — a double-quoted `"a\nb"`, a single-quoted scalar folded over a blank line,
// `with:` children indented by four, extra spaces after the sequence dash, a quoted `uses:`, and a
// value on the line below its key. None is exotic; each is one edit from the shape it evades, and
// the worst of them also zeroed the repo-wide floor that was supposed to notice. So the values are
// RESOLVED — folding, quoting and block indicators and all — and a value that cannot be resolved is
// REFUSED rather than scored as one path.
//
// A SECOND read of the fix found a seventh, and it is the one worth remembering: closing the
// folded-block false positive by trimming every line introduced a MISS on a folded block whose
// lines are not uniformly indented, which YAML keeps unfolded. Fixing an over-report by
// under-reporting is the worse direction, and it took a second adversarial pass to see it —
// `foldBlock` is that fix, and the two directions are asserted separately in the self-test.
//
// The fix is one step per artefact, each keeping its own `if-no-files-found: error` — the shape
// `go-floors-rerecord.yml` and `deploy-console.yml` already use — or an explicit pre-upload
// assertion that each specific path is non-empty.
//
// AND THE CHEAPER EDIT NEXT TO IT (#4605). Refusing a second `path:` blocks the instinct it names
// and not the instinct beside it: faced with a red split step, the cheapest fix is to change
// `if-no-files-found: error` to `warn`, or delete the key, which defaults to `warn`. That removes
// the assertion outright and no guard fires. It is strictly weaker than the hole #4347 closed — the
// downgrade leaves a diff ON the assertion, where a reviewer looking at the step can see it, while
// adding a path left the assertion textually intact — but a guard whose cheapest escape route is to
// deepen the defect is worse than no guard, so every non-asserting upload is now declared.
//
// TWO LEDGERS, AND THE DIFFERENCE IS THE POINT.
//
//   * `NON_ASSERTING_UPLOADS` is a DECISION: an empty capture is a legitimate state of the run, and
//     the entry names that state. The console Playwright reports are the clean case — gated on
//     `steps.checkout.outcome == 'success'` (#4084), so they deliberately run after an earlier step
//     failed and the report was never written.
//   * `ASSERTION_DEBT` is MEASURED DRIFT: absence would be a real finding, or the setting cannot
//     fire at all, and a named board issue removes it. It is EMPTY today. The two entries it was
//     born with were both the second kind — `if-no-files-found` over a path that TRACKED repo
//     content makes non-empty on every run — and #4723 removed them by making both assert `error`
//     over something the run produces, which is the only direction a debt entry is allowed to move
//     in. Empty is the state to keep it in, not a sign the ledger is unused.
//
// The split is the one `apps/console/shared-surface-allowlist.yaml` draws between `reason:` and
// `lifts:`, for the same measured reason: a `reason:` that means "we haven't got to it yet" turns
// debt into policy the moment it is written, and nothing afterwards can tell the two apart. Each
// ledger fails in BOTH directions — an undeclared non-asserting upload is red, and an entry whose
// subject no longer exists is red, because an exception that outlives its subject suppresses the
// next upload that reuses the identity and does it in silence.
//
// Nothing here proves a single-path upload points at the right file; it proves that its absence is
// either loud or specifically accounted for.
//
// Line-based, because `yaml` is a dependency of apps/console and not of the root while this runs
// under plain `node` — the same constraint and the same shape as check-workflow-shape.mjs, whose
// step walk this borrows. A line parser that stops matching finds nothing and reports success, so
// the floors in `check` are not decoration; they are what makes a green result mean anything.
//
// ── WHAT THE PARSER DELIBERATELY DOES NOT READ ──
//
//   * A brace expansion in a single entry (`dist/{a,b}`) is ONE entry here. It is aggregate in the
//     same way, but the repo has none and inventing the case would mean inventing its fix too.
//   * A path built entirely from an expression (`path: ${{ steps.x.outputs.files }}`) is one
//     entry, because its multiplicity is not in the file.
//   * An entry beginning with `!` is an EXCLUSION, not another way to satisfy the guard, so it is
//     counted and then discounted. A step whose only extra entries are exclusions is fine.
//   * A `#` line inside a `path: |` block is DISCOUNTED. YAML is right that it is content — but
//     the CONSUMER is what decides, and `@actions/glob`'s `internal-globber.ts` splits the string
//     on newlines, trims, and `continue`s on any line that `startsWith('#')`. So it is a comment
//     where it matters. An earlier draft of this file asserted the opposite and red a correct
//     workflow for it, at the exact moment somebody was looking for a way around the rule.
//   * A FOLDED block (`>`) folds a break to a SPACE only between two lines at the block's OWN
//     indentation. A MORE-INDENTED line keeps the breaks on both sides of it, so a `>` block can
//     be several patterns; `foldBlock` reads that, and reading it as one was a false negative on
//     the very shape this refuses. Blank lines yield newlines in both cases.
//   * A trailing `\` inside a double-quoted scalar suppresses the line fold. Not modelled; such a
//     value is folded with a space, which can only ever UNDER-count entries by joining two.
//   * An escape inside a double-quoted scalar that `unquote` does not model makes the value
//     UNREADABLE, not itself. `\x0a` is E1 with two more characters, and identity-mapping an
//     unknown escape would resolve it to one path. `\xNN`, `\uNNNN` and `\UNNNNNNNN` ARE decoded.
//   * A TAG (`!!str error`, `!Ref x`) is refused rather than resolved, for the same reason.
//   * A quoted KEY (`"path":`) is read — not stripping the quotes turned a valid workflow into a
//     refusal, which is the same red-on-a-correct-file direction as the `#` case above.
//   * CRLF line endings are normalised here because there is no `*.yml text eol=lf` in
//     `.gitattributes`; without that, one CRLF file scans to zero uploads and no floor notices,
//     since the floors are repo-wide. Adding the `.gitattributes` line is the better fix and is
//     outside this change's scope.
//   * A flow sequence (`path: [a, b]`) is not read, because `actionlint` rejects it outright: the
//     action's input is a string. A second refusal here would be a rule with no reachable subject.
//   * YAML anchors and aliases are not read. Actions does not support them; a workflow using one
//     does not run at all.
//   * `ERROR` in any other casing is not `error` here and is not treated as one. The action's
//     `input-helper.ts` calls `setFailed` on an unrecognised value, so that spelling is LOUD at
//     runtime rather than a silent downgrade — a different failure, already visible.
//   * Reusable workflows and composite actions are invisible to a line scan, as they are to every
//     other line-based check here.
//   * `if-no-files-found: warn`, `ignore`, or the key left unset is accepted only when the upload
//     AND its exact setting have an entry in `NON_ASSERTING_UPLOADS` or `ASSERTION_DEBT`.
//   * A reason is measured by LENGTH and nothing else (`REASON_FLOOR`). No matcher separates an
//     argument from a restatement, so this is a floor on effort, not a quality bar, and it is said
//     here rather than implied by the failure text. The reasons themselves are the review's job.
//   * A debt entry's `issue:` is checked for SHAPE — a positive integer — and not for existence or
//     state. This runs offline under plain `node`; a network call would let the guard go red for
//     reasons that have nothing to do with the tree it is reading.
//   * The ledgers are KEYED on file + step name + artifact name. Moving a step between jobs in the
//     same workflow is invisible to them, deliberately: the question each entry answers is about
//     the step, not about where it sits. The key is not the whole match, though — the `setting:`
//     and the `paths:` an entry pins are compared too, so a repoint of either is a policy change
//     that has to be re-argued rather than churn that rides in under a still-matching key (#4723).
//     A JOB name is not read, and a step whose `if:` changes is not noticed: the condition is what
//     makes a setting reachable, and no matcher here evaluates one.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = ".github/workflows";

/** The action this is about. Matched on the owner/repo, so any `@version` is covered. */
const UPLOAD = /^actions\/upload-artifact@/;

/**
 * The subject key of a non-asserting upload: workflow filename, step name, resolved artifact name.
 * Every side of it is load-bearing — rename the step, or re-point it at a different artifact, and
 * the recorded decision stops matching and has to be taken again.
 *
 * @param {string} file
 * @param {string} name
 * @param {string} artifact
 * @returns {string}
 */
function subjectKey(file, name, artifact) {
	return `${file}:${name}:${artifact}`;
}

/**
 * The PATH a recorded entry is about, as one comparable string: every inclusion pattern, then every
 * exclusion, in the order the workflow writes them.
 *
 * WHY THE KEY IS NOT ENOUGH (#4723). The key is file + step name + artifact, and a `reason:` is an
 * argument about a PATH — "the path is a glob for CAPTURE-ABORTED.txt alone", "gated on the
 * checkout, so the report directory was never written". Re-point the step at a different path and
 * every one of those sentences is about something that is no longer there, while the key still
 * matches and the ledger stays silent. That is the same entry-outlives-its-subject failure the
 * stale check below exists for, one field further in: the subject of the reason is the path, so the
 * path is pinned alongside the setting and a change to it has to be re-argued rather than ridden in.
 *
 * Pinned as the WRITTEN patterns, `${{ … }}` and all, never as anything resolved against a run — the
 * ledger is read offline against a tree, and an expression that expands at runtime has no value here.
 *
 * @param {string[]} includes
 * @param {string[]} excludes
 * @returns {string}
 */
function pathsOf(includes, excludes) {
	return [...includes, ...excludes].join(" ");
}

/**
 * A minimum length for a recorded reason. A reason has to name the STATE in which no artifact is
 * legitimate, and the shortest honest one written here runs to about 140 characters — but no
 * matcher can tell an argument from a restatement, so this is a floor on effort and nothing more.
 * It is stated as such rather than described as a quality bar it cannot enforce.
 */
const REASON_FLOOR = 90;

/**
 * DECISIONS. Uploads where an empty capture is a legitimate state of the run, with the concrete
 * state named. Nothing here is "not got to yet" — that is what `ASSERTION_DEBT` below is for, and
 * keeping the two apart is the whole point: the shared-surface allowlist splits `reason:` from
 * `lifts:` for exactly this reason, because a `reason:` that means "later" silently converts debt
 * into policy.
 *
 * The expected setting is pinned alongside, so `warn` → `ignore` is a policy change that has to be
 * argued rather than churn that rides in unread. So is the PATH: every reason below is an argument
 * about a path — "a glob for CAPTURE-ABORTED.txt alone", "the report directory was never written" —
 * and the key contains no path at all, so without the pin a step could be repointed at something
 * else entirely and keep the entry that excuses it (#4723).
 */
const NON_ASSERTING_UPLOADS = {
	// The three console Playwright report uploads and the release-gate one share a shape: they are
	// gated on `!cancelled() && steps.checkout.outcome == 'success'` (#4084), so they deliberately
	// run after an earlier step in the same job failed — a build, a `--list` floor guard, or the
	// Playwright command itself. In that state the report directory was never written.
	"ci.yml:Upload Playwright report:playwright-report": {
		setting: "unset",
		paths: "apps/console/playwright-report/",
		reason: "Gated on the checkout, so it runs after the console build or the hero `--list` floor guard fails and the Playwright command never starts — leaving apps/console/playwright-report/ unwritten. Absence is the diagnostic, not a defect.",
	},
	"ci.yml:Upload the audit report:ui-audit": {
		setting: "unset",
		paths: "apps/console/playwright-report/ apps/console/test-results/ui-audit*.json",
		reason: "Same checkout gate, and it lists two independently optional Playwright outputs — the HTML report and the ui-audit JSON. Asserting `error` over both is the aggregate defect this file exists to refuse, so the assertion would have to be split first.",
	},
	"ci.yml:Upload Playwright report:playwright-report-elench-ai": {
		setting: "unset",
		paths: "apps/console/playwright-report/",
		reason: "Gated on the checkout, so it runs after the ee/dist guard, the console build or the elench-ai `--list` floor guard fails and the scripted suite never starts — leaving no HTML report to publish.",
	},
	"e2e-ai-nightly.yml:Upload Playwright report:playwright-report-elench-live": {
		setting: "unset",
		paths: "apps/console/playwright-report/",
		reason: "Gated on the checkout, so it runs after the console build or the elench-live `--list` floor guard fails and the real-model suite never starts — leaving no HTML report to publish.",
	},
	"e2e-ai-nightly.yml:Upload Playwright report:playwright-report-ai-pr": {
		setting: "unset",
		paths: "apps/console/playwright-report/",
		reason: "The same shape as the nightly job beside it: gated on the checkout, so it runs after the console build or the selected-journeys `--list` floor guard fails and the real-model suite never starts — leaving no HTML report to publish.",
	},
	"release-gate.yml:Upload the blob report and the leg's list for the gate's merge:release-gate-blob-${{ matrix.project }}--${{ matrix.slot }}": {
		setting: "unset",
		paths: "apps/console/blob-report/ apps/console/gate-list/",
		reason: "Gated on the checkout, so it runs after a slot whose console build or webServer failed and wrote no blob. The asserting happens downstream: the gate job fails when no slot uploaded the leg's --list, and the ratchet fails a merged run that is missing any listed test.",
	},
	"release-gate.yml:Upload this slot's test-results (audit sections, screenshots, traces):release-gate-${{ matrix.project }}--${{ matrix.slot }}": {
		setting: "ignore",
		paths: "apps/console/test-results/",
		reason: "test-results/ holds only what specs wrote beside the report (audit sections, R11 candidates, traces of failures). A slot whose specs all passed and write no audit section legitimately leaves it empty, and the verdict is the blob upload, not this one.",
	},
	"release-gate.yml:Upload the merged report and the JSON the ratchet read:release-gate-${{ matrix.project }}": {
		setting: "unset",
		paths: "apps/console/playwright-report/ apps/console/test-results/",
		reason: "Gated on the checkout, and it lists two independently optional paths — the merged HTML report and test-results/. A merge that found no blob writes neither, and the step above has already failed the job on exactly that.",
	},

	// The e2e-nightly trio. Each of these is argued in a comment beside the step; the entry states
	// the state, and the comment states the history.
	"e2e-nightly.yml:Upload capture-abort marker:e2e-proof-${{ matrix.provider }}-${{ github.run_id }}": {
		setting: "ignore",
		paths: "demos/proofs/${{ matrix.provider }}/**/CAPTURE-ABORTED.txt",
		reason: "The path is a glob for CAPTURE-ABORTED.txt alone, which capture-proof.sh writes only where it has already deleted an unsafe bundle. A capture that died before reaching that cleanup legitimately leaves nothing, and this step shares an artifact name with `Upload proof artifact`, so it must stay silent rather than warn.",
	},
	"e2e-nightly.yml:Upload runner log (scrubbed):t2-runner-log-${{ matrix.provider }}-${{ github.run_id }}": {
		setting: "ignore",
		paths: "${{ runner.temp }}/runner-log-scrubbed/t2-runner.log",
		reason: "scrub-runner-log.sh exits 0 having written nothing when the raw log is absent — a leg that green-skips or dies before the T2 harness runs, documented in that script's own header. Its refusal path is the other branch and exits 1, which skips this step outright rather than reaching it empty.",
	},
	"e2e-nightly.yml:Upload the post-teardown verification receipt:e2e-teardown-verify-${{ matrix.provider }}-${{ github.run_id }}": {
		setting: "warn",
		paths: "${{ runner.temp }}/teardown-verify/out/teardown-verify.json",
		reason: "The receipt is written by a reporting step that always exits 0 and can legitimately produce none when the scrub refuses it. `warn` and not `ignore` is argued beside the step: a missing receipt makes the rollup read UNMEASURED for that leg, which is correct but silent about the cause, and the cause is here.",
	},
};

/**
 * DEBT. Uploads whose `if-no-files-found` setting is NOT a decision — absence would be a real
 * finding, or the setting cannot fire at all — but whose fix lives outside this unit's scope. Each
 * entry names the board issue that will remove it, so the two numbers move together and a debt
 * entry cannot quietly become policy by sitting here.
 *
 * Checked in both directions exactly as the decisions are, plus the issue number. What is NOT
 * checked is whether that issue is open, or exists: this runs offline under plain `node`, and a
 * network call would make the guard fail for reasons that have nothing to do with the tree.
 *
 * EMPTY, as of #4723, and that is a measurement rather than a tidy-up. Both entries this ledger was
 * born with named e2e-nightly.yml uploads whose `if-no-files-found` could not fire — the path was
 * TRACKED repo content, non-empty the moment the checkout landed — and both now assert `error` over
 * something the run itself produces: the proof upload over the bundle resolved from this run's own
 * `run_tag`, the ledger upload over a path whose one empty state (#4084, no checkout) was removed
 * from the condition instead of described by the setting. An empty debt ledger is the only state in
 * which every non-asserting upload in the tree is a DECISION, so it is worth keeping empty; the
 * stale-entry direction below is what makes leaving one behind a red rather than a comment.
 */
const ASSERTION_DEBT = {};

/**
 * A LITERAL block indicator — `|`, `|-`, `|+`, `|2`. Every line of the block is its own entry, and
 * this is the only spelling in the repo.
 */
const LITERAL_BLOCK = /^\|[-+\d]*$/;

/**
 * A FOLDED block indicator — `>`, `>-`, `>2`. NOT the same thing: folding joins the lines with
 * SPACES, so `>` over two lines is ONE glob pattern, not two. Reading it as two would report a
 * step that is not defective — and a guard that fires on a correct file is how a check gets
 * routed around. Blank lines inside a folded block DO produce newlines, and `fold` handles that,
 * so the distinction costs nothing.
 */
const FOLDED_BLOCK = /^>[-+\d]*$/;

/** @param {string} line */
const indentOf = (line) => line.match(/^(\s*)/)?.[1].length ?? 0;

/**
 * YAML line folding, which is what makes several of the evasions below equivalent to a block list.
 * Between two non-empty lines a break folds to a SPACE; N consecutive blank lines yield N newlines.
 * Used for folded blocks, multi-line plain scalars and multi-line quoted scalars alike.
 *
 * @param {string[]} parts trimmed lines, "" for a blank one
 * @returns {string}
 */
export function fold(parts) {
	let out = "";
	let blanks = 0;
	let started = false;
	for (const p of parts) {
		if (p === "") {
			if (started) blanks += 1;
			continue;
		}
		if (!started) {
			out = p;
			started = true;
			continue;
		}
		out += blanks > 0 ? "\n".repeat(blanks) : " ";
		out += p;
		blanks = 0;
	}
	return out;
}

/**
 * The body of a quoted scalar, which may span lines.
 *
 * A quoted `path:` is the sharpest evasion of the rule: `path: "a\nb"` is ONE line of YAML, is not
 * a block scalar, and means exactly what the two-line block means. So the quote has to be closed
 * properly — and when it cannot be, that is REPORTED, never skipped. A value this cannot read is
 * not a value with one entry.
 *
 * @param {string} inline the value text on the key's own line, starting with the quote
 * @param {string[]} cont the continuation lines, trimmed, "" for blank
 * @returns {{parts: string[], closed: boolean, quote: string}}
 */
export function gatherQuoted(inline, cont) {
	const quote = inline[0];
	/** index of the closing quote in `s`, or -1 */
	const closesAt = (s) => {
		for (let i = 0; i < s.length; i++) {
			if (quote === "'") {
				if (s[i] !== "'") continue;
				if (s[i + 1] === "'") {
					i += 1;
					continue;
				}
				return i;
			}
			if (s[i] === "\\") {
				i += 1;
				continue;
			}
			if (s[i] === '"') return i;
		}
		return -1;
	};
	const first = inline.slice(1);
	const at = closesAt(first);
	if (at !== -1) return { parts: [first.slice(0, at)], closed: true, quote };
	const parts = [first];
	for (const l of cont) {
		if (l === "") {
			parts.push("");
			continue;
		}
		const c = closesAt(l);
		if (c !== -1) {
			parts.push(l.slice(0, c));
			return { parts, closed: true, quote };
		}
		parts.push(l);
	}
	return { parts, closed: false, quote };
}

/**
 * Folding for a FOLDED BLOCK (`>`), which is NOT the flow folding above.
 *
 * A more-indented line inside a folded block is not folded: it keeps the breaks on BOTH sides of
 * it, and keeps its extra indentation. So
 *
 *     path: >
 *       dist/a
 *         dist/b
 *       dist/c
 *
 * is three patterns, not one — and a `fold` that trimmed every line first turned it into one, which
 * is a FALSE NEGATIVE on the exact shape this check exists to refuse. That regression is why this
 * function exists separately: the first attempt at the folded case fixed a false positive by
 * introducing a miss, which is the worse of the two directions.
 *
 * THE BLOCK'S INDENTATION MAY BE DECLARED RATHER THAN INFERRED, and inferring it when it is
 * declared is the same defect one turn further in. `path: >2` puts the content indentation at the
 * KEY's column plus two, so
 *
 *     path: >2
 *         dist/a
 *         dist/b
 *
 * has both lines MORE-indented than the block — nothing folds, and it is two patterns. Inferring
 * `Math.min` over the content makes them look uniform and folds them into one, silently. Verified
 * against a real parser across `>1`–`>4` at three content depths before this was written, rather
 * than after: the rule is `keyCol + N`, and the leading spaces the content keeps are exactly the
 * difference. (`|N` needs none of this — a literal block is one entry per line whatever the
 * indentation, and the consumer trims.)
 *
 * @param {string[]} raw the block's lines, untrimmed, "" for a blank one
 * @param {number | null} declared the block's content indentation when the indicator states it
 * @returns {string}
 */
export function foldBlock(raw, declared = null) {
	const content = raw.filter((l) => l.trim() !== "");
	if (content.length === 0) return "";
	const blockIndent = declared ?? Math.min(...content.map(indentOf));
	let out = "";
	let blanks = 0;
	let started = false;
	let prevMore = false;
	for (const l of raw) {
		if (l.trim() === "") {
			if (started) blanks += 1;
			continue;
		}
		const more = indentOf(l) > blockIndent;
		const text = l.slice(blockIndent);
		if (!started) {
			out = text;
			started = true;
			prevMore = more;
			blanks = 0;
			continue;
		}
		// A break is folded to a space ONLY between two lines that both sit at the block's own
		// indentation. If either side is more-indented, the break survives.
		out += blanks > 0 ? "\n".repeat(blanks) : more || prevMore ? "\n" : " ";
		out += text;
		prevMore = more;
		blanks = 0;
	}
	return out;
}

/**
 * Strip a trailing `#` comment from a PLAIN scalar. Never from a quoted or block one, where a `#`
 * is content.
 *
 * This is not a nicety: `if-no-files-found: error # aggregate, see #4347` resolves to `error`, and
 * a reader that compared the written value against `"error"` scored the step as UNGUARDED — so the
 * step fell out of the reported set AND out of the guarded count, eroding the floor instead of
 * tripping it. This PR annotates precisely those lines, which makes it the likeliest edit of all.
 *
 * @param {string} s
 */
const stripComment = (s) => s.replace(/(?:^|\s)#.*$/, "").trimEnd();

/**
 * Undo one level of quoting, AFTER folding — the order matters, because a `\n` escape inside a
 * double-quoted scalar is a newline the fold must not have already turned into a space.
 *
 * An escape this does not model makes the value UNREADABLE rather than being passed through as
 * itself: identity-mapping an unknown escape is how `\x0a` — E1 with two more characters — would
 * resolve to one path instead of two.
 *
 * @param {string} s folded body
 * @param {string} quote `'` or `"`
 * @returns {{value: string, ok: boolean}}
 */
export function unquote(s, quote) {
	if (quote === "'") return { value: s.replace(/''/g, "'"), ok: true };
	const SIMPLE = { n: "\n", t: "\t", r: "\r", 0: "\0", "\\": "\\", '"': '"', "/": "/", b: "\b", f: "\f", a: "\x07", v: "\v", e: "\x1b", " ": " ", N: "", _: " ", L: " ", P: " " };
	let out = "";
	for (let i = 0; i < s.length; i++) {
		if (s[i] !== "\\") {
			out += s[i];
			continue;
		}
		const c = s[i + 1];
		if (c === undefined) return { value: out, ok: false };
		i += 1;
		if (c === "x" || c === "u" || c === "U") {
			const n = c === "x" ? 2 : c === "u" ? 4 : 8;
			const hex = s.slice(i + 1, i + 1 + n);
			if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(hex)) return { value: out, ok: false };
			out += String.fromCodePoint(Number.parseInt(hex, 16));
			i += n;
			continue;
		}
		if (!(c in SIMPLE)) return { value: out, ok: false };
		out += SIMPLE[c];
	}
	return { value: out, ok: true };
}

/**
 * Resolve a `with:` key's value to the string YAML would produce, across every spelling the value
 * can take: inline plain, inline quoted, multi-line quoted, multi-line plain, and block scalars.
 *
 * @param {string[]} lines the whole file
 * @param {number} raw index of the key's own line
 * @param {string} inline the text after `key:` on that line
 * @returns {{value: string, kind: string, readable: boolean}} `value` may contain newlines
 */
export function resolveValue(lines, raw, inline) {
	const keyCol = indentOf(lines[raw]);
	/** every continuation line, UNTRIMMED — the folded case needs the indentation */
	const contRaw = [];
	for (let r = raw + 1; r < lines.length; r++) {
		if (lines[r].trim() === "") {
			contRaw.push("");
			continue;
		}
		if (indentOf(lines[r]) <= keyCol) break;
		contRaw.push(lines[r]);
	}
	while (contRaw.length > 0 && contRaw[contRaw.length - 1] === "") contRaw.pop();
	const cont = contRaw.map((l) => l.trim());

	const quoted = inline[0] === "'" || inline[0] === '"';
	// A quoted scalar's trailing comment is discarded by `gatherQuoted` stopping at the closing
	// quote; everything else has to have it taken off before the indicator is read, or
	// `path: | # note` would not read as a block at all.
	const head = quoted ? inline : stripComment(inline);

	// A tag (`!!str error`, `!Ref x`) is a shape this does not model, and an unmodelled shape that
	// resolves to something plausible is an evasion. Refused, not guessed at.
	if (head.startsWith("!")) return { value: "", kind: "tag", readable: false };
	if (LITERAL_BLOCK.test(head)) return { value: cont.filter((l) => l !== "").join("\n"), kind: "literal", readable: true };
	if (FOLDED_BLOCK.test(head)) {
		// An explicit indentation indicator (`>2`, `>-2`, `>2-`) DECLARES the content column, in
		// spaces relative to the key. Passing it through is the whole of F1; discarding the digit and
		// inferring from the content is what made a two-pattern block read as one.
		const digit = /(\d)/.exec(head);
		return { value: foldBlock(contRaw, digit === null ? null : keyCol + Number(digit[1])), kind: "folded", readable: true };
	}
	if (head === "") {
		// A value on the line BELOW its key may itself be quoted — E6 composed with E1. Each was
		// closed on its own and the composition was not, for `path:`, though commit 3 closed exactly
		// this composition for `uses:`. Route it the same way.
		const firstIdx = cont.findIndex((l) => l !== "");
		const first = firstIdx === -1 ? "" : cont[firstIdx];
		if (first.startsWith("!")) return { value: "", kind: "tag", readable: false };
		if (first.startsWith("'") || first.startsWith('"')) {
			const q = gatherQuoted(first, cont.slice(firstIdx + 1));
			const u = unquote(fold(q.parts), q.quote);
			return { value: u.value, kind: `quoted(${q.quote})`, readable: q.closed && u.ok };
		}
		return { value: fold(cont.map(stripComment)), kind: "plain", readable: true };
	}
	if (quoted) {
		const { parts, closed, quote } = gatherQuoted(inline, cont);
		const { value, ok } = unquote(fold(parts), quote);
		return { value, kind: `quoted(${quote})`, readable: closed && ok };
	}
	// A plain scalar may still continue onto more-indented lines, folding with spaces.
	return { value: fold([head, ...cont.map(stripComment)]), kind: "plain", readable: true };
}

/**
 * Every `actions/upload-artifact` step in one workflow, with its `path:` entries resolved.
 *
 * The step walk is check-workflow-shape.mjs's: a list item whose nearest shallower bare key is
 * `steps`, so `on:`/`paths:`/`with:`/matrix lists are not mistaken for steps. Comment lines are
 * dropped from the step's key list — re-basing one turns `# path: |` into `path: |` — but the
 * `path:` block is then read back from the RAW lines, where a `#` inside a literal block is the
 * content YAML says it is.
 *
 * Every spelling of a value that YAML resolves to the same thing is resolved to the same thing —
 * see `resolveValue`. A step whose `path:` this parser cannot resolve goes in `unreadable` and is
 * REPORTED; it is never scored as a step with one path.
 *
 * @param {string} text
 * @returns {{uploads: number, pathKeys: number, guarded: number, multi: number, problems: {line: number, name: string, artifact: string, entries: string[], excludes: string[], kind: string}[], unreadable: {line: number, name: string, artifact: string, why: string}[], nonAsserting: {line: number, name: string, artifact: string, setting: string}[]}}
 */
export function scanUploads(text) {
	// `\r` is stripped because a CRLF file otherwise scans to ZERO uploads — JS's `.` and `\s*$`
	// anchors do not treat `\r` as a line ending, and one blinded file among forty never trips a
	// repo-wide floor. There is no `*.yml text eol=lf` in `.gitattributes` to prevent it upstream.
	const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
	// `jobs: # …` is a legal top-level key with a comment, and an anchor that refused it would blind
	// the whole file — the same silent-whole-file class as the CRLF case above.
	const jobsAt = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l));
	if (jobsAt === -1) return { uploads: 0, pathKeys: 0, guarded: 0, multi: 0, problems: [], unreadable: [] };

	let uploads = 0;
	let pathKeys = 0;
	let guarded = 0;
	let multi = 0;
	const problems = [];
	const unreadable = [];
	const nonAsserting = [];

	for (let i = jobsAt + 1; i < lines.length; i++) {
		// A sequence entry is EITHER `- <content>` or a dash alone with its mapping starting on the
		// next line. The second is checked first, because `- # a comment` matches both readings and
		// only the second is right. Requiring content after the dash made the whole step invisible —
		// `uploads` did not even increment, so no refusal, no floor, nothing: the E4 family one
		// keystroke further on, and it survived three passes.
		const bare = lines[i].match(/^(\s+)-\s*(#.*)?$/);
		const item = bare === null ? lines[i].match(/^(\s+)-(\s+)(\S.*)$/) : null;
		if (bare === null && item === null) continue;
		const indent = (bare ?? item)[1].length;
		// The column the step's own keys sit at. DERIVED, not `indent + 2`: `-   uses:` is ordinary
		// YAML, and a hard-coded two would re-base every following line by the wrong amount, so
		// `uses:` would never match and the step would not be seen at all. For a bare dash it is the
		// first following line's own column, which is where the mapping actually begins.
		let childCol;
		const own = [];
		if (bare !== null) {
			// COMMENT lines are skipped as well as blank ones. Taking the column from a comment
			// re-bases every following line by the wrong amount, so `uses:` never matches and the
			// step is invisible — and a comment shallower than the dash trips the `<= indent`
			// bail-out instead, which is the same silence by a different route. The half of F2 that
			// was missed, and missed because the fixture for it put the comment on the DASH LINE,
			// which the `bare` pattern already absorbs: a case that looks like it covers this.
			let k = i + 1;
			while (k < lines.length && (lines[k].trim() === "" || /^\s*#/.test(lines[k]))) k += 1;
			if (k >= lines.length) continue;
			childCol = indentOf(lines[k]);
			if (childCol <= indent) continue;
		} else {
			childCol = indent + 1 + item[2].length;
			own.push({ text: item[3], line: i + 1, raw: i });
		}

		// Only list items inside a `steps:` block: the nearest preceding bare key at or above this
		// item's own column. `<=` and not `<` because YAML lets a sequence sit at the SAME
		// indentation as the key that owns it — every workflow here indents `steps:` items by two,
		// but a file that did not would otherwise scan to zero uploads and read as clean.
		//
		// The key may carry a trailing comment. `jobs:` was widened for exactly this and the owner
		// rule one line later was not, which made `steps: # the work` walk PAST the steps key to the
		// job key above it — so `owner` came back as the job's name and every step of that job was
		// skipped before `uploads` could increment. No report, no refusal, and no floor: one blinded
		// job among forty files that are fine. A key WITH a value is still not a bare key, because
		// the optional group must start at `#`.
		let owner = null;
		for (let b = i - 1; b > jobsAt; b--) {
			const key = lines[b].match(/^(\s*)([A-Za-z0-9_-]+):\s*(#.*)?$/);
			if (key === null) continue;
			if (key[1].length <= indent) {
				owner = key[2];
				break;
			}
		}
		if (owner !== "steps") continue;

		// The step's own lines, re-based so a top-level key of the step sits at column 0. Each keeps
		// its absolute line number, which is what the value resolver needs.
		//
		// A BARE next dash ends this body through the SECOND condition, not the first: it sits at
		// the item's own column, so the indent test catches it. Widening the dash pattern to `-$` as
		// well was tried and reverted — the mutation harness showed it changed no outcome, and a
		// redundant branch that reads as load-bearing is a lie the next person has to disprove.
		for (let j = i + 1; j < lines.length; j++) {
			if (new RegExp(`^\\s{${indent}}-\\s`).test(lines[j])) break;
			if (lines[j].trim() !== "" && indentOf(lines[j]) <= indent && !/^\s*#/.test(lines[j])) break;
			if (/^\s*#/.test(lines[j])) continue;
			own.push({ text: lines[j].slice(childCol), line: j + 1, raw: j });
		}

		// `uses:` goes through the SAME resolver as everything else. It is the earlier gate — a
		// `uses:` this cannot read makes the whole step invisible rather than merely unresolved —
		// and reading it from its own line only is precisely the defect E6 closed one key later.
		// A next-line value, a folded `uses: >-`, and a quoted one are all just read.
		const usesAt = own.find((o) => /^uses:/.test(o.text));
		if (usesAt === undefined) continue;
		const usesVal = resolveValue(lines, usesAt.raw, usesAt.text.replace(/^uses:\s*/, "").trim());
		const name = own.find((o) => /^name:\s*\S/.test(o.text))?.text.replace(/^name:\s*/, "").trim() ?? usesAt.text.trim();
		if (!usesVal.readable) {
			// Not counted as an upload, because it may not be one — but not skipped either, which is
			// the whole doctrine of this file applied to the gate that decides what it looks at.
			unreadable.push({ line: usesAt.line, name, artifact: "(unknown)", why: `its \`uses:\` value could not be resolved (${usesVal.kind})` });
			continue;
		}
		if (!UPLOAD.test(usesVal.value.trim())) continue;
		uploads += 1;

		// The direct children of the step's `with:`: the block's OWN indent, whatever it is, taken
		// from its first key rather than assumed to be two. Four-space `with:` children are ordinary
		// YAML, and hard-coding two made every key of such a step invisible — including its `path:`,
		// which then also kept the repo-wide "read zero paths" floor from ever noticing.
		const withIdx = own.findIndex((o) => /^with:/.test(o.text));
		const withInline = withIdx === -1 ? "" : own[withIdx].text.replace(/^with:\s*/, "").trim();
		const withKeys = [];
		let childIndent = null;
		if (withIdx !== -1 && withInline === "") {
			for (let k = withIdx + 1; k < own.length; k++) {
				const t = own[k].text;
				if (t.trim() === "") continue;
				if (/^\S/.test(t)) break;
				const ind = indentOf(t);
				if (childIndent === null) childIndent = ind;
				if (ind !== childIndent) continue;
				// The key may be quoted (`"path":`). Not stripping the quotes turned a valid workflow
				// into a REFUSAL, which is a red on a correct file — the direction that gets a check
				// routed around rather than fixed.
				const m = t.match(/^\s+(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'|([A-Za-z0-9_-]+)):\s*(.*)$/);
				if (m !== null) withKeys.push({ key: m[1] ?? m[2] ?? m[3], inline: m[4].trim(), line: own[k].line, raw: own[k].raw });
			}
		}

		const artifact = withKeys.find((w) => w.key === "name")?.inline ?? "(unnamed)";
		const pathKey = withKeys.find((w) => w.key === "path");
		const inffKey = withKeys.find((w) => w.key === "if-no-files-found");

		// `path` is REQUIRED by the action, so a step this parser finds none in is a step this
		// parser did not understand — an inline `with: {…}` mapping, a shape not modelled here, or a
		// walk that has stopped walking. Reported, because skipping it is exactly the silent pass
		// this whole check exists to remove: the repo-wide floor below cannot see one step going
		// unread among seventeen that are.
		if (pathKey === undefined) {
			unreadable.push({
				line: own[withIdx === -1 ? 0 : withIdx].line,
				name,
				artifact,
				why: withIdx === -1 ? "it declares no `with:` block" : withInline !== "" ? `its \`with:\` is an inline mapping (\`${withInline}\`)` : "no `path:` key was found among its `with:` keys",
			});
			continue;
		}
		pathKeys += 1;

		const resolvedPath = resolveValue(lines, pathKey.raw, pathKey.inline);
		if (!resolvedPath.readable) {
			unreadable.push({ line: pathKey.line, name, artifact, why: `its \`path:\` value could not be resolved (${resolvedPath.kind})` });
			continue;
		}
		const entries = resolvedPath.value
			.split("\n")
			.map((e) => e.trim())
			.filter((e) => e !== "");

		// `@actions/glob`'s own parser, verbatim from internal-globber.ts:
		//
		//     const lines = patterns.split('\n').map(x => x.trim())
		//     for (const line of lines) { if (!line || line.startsWith('#')) { continue } … }
		//
		// So a `#` line inside `path: |` IS a comment — to the CONSUMER, even though YAML calls it
		// content. Discounting it is not politeness: commenting a path out inside the block is the
		// most obvious way somebody reacts to this guard, and reporting it would be a red on a
		// correct file at the exact moment they are looking for a way around the rule.
		const commented = entries.filter((e) => e.startsWith("#"));
		const patterns = entries.filter((e) => !e.startsWith("#"));
		const excludes = patterns.filter((e) => e.startsWith("!"));
		const includes = patterns.filter((e) => !e.startsWith("!"));
		if (includes.length > 1) multi += 1;

		// `path` is required, so a value that resolves to no inclusion pattern at all — empty, or
		// nothing but exclusions and comments — declares an unusable input while satisfying the
		// "read a path key" floor. Refused for the same reason as the rest.
		if (includes.length === 0) {
			unreadable.push({
				line: pathKey.line,
				name,
				artifact,
				why: `its \`path:\` resolves to no inclusion pattern (${excludes.length} exclusion(s), ${commented.length} commented-out line(s))`,
			});
			continue;
		}

		const inff = inffKey === undefined ? undefined : resolveValue(lines, inffKey.raw, inffKey.inline);
		if (inffKey !== undefined && !inff.readable) {
			unreadable.push({ line: inffKey.line, name, artifact, why: `its \`if-no-files-found:\` value could not be resolved (${inff.kind})` });
			continue;
		}
		const inffValue = inff === undefined ? undefined : inff.value.trim();
		if (inffValue === "error") guarded += 1;
		// The PATH travels with the finding, because the recorded reason is an argument about a
		// path and the key is not. See `pathsOf` and the ledger check below.
		else nonAsserting.push({ line: inffKey?.line ?? pathKey.line, name, artifact, setting: inffValue ?? "unset", paths: pathsOf(includes, excludes) });
		if (inffValue !== "error" || includes.length < 2) continue;

		problems.push({ line: pathKey.line, name, artifact, entries: includes, excludes, kind: resolvedPath.kind });
	}

	return { uploads, pathKeys, guarded, multi, problems, unreadable, nonAsserting };
}

/** @returns {string[]} failures */
export function check(
	dir = DIR,
	readdir = fs.readdirSync,
	readFile = (p) => fs.readFileSync(p, "utf8"),
	// The real ledgers apply to the real directory ONLY. A self-test fixture is a synthetic tree
	// with synthetic step names, and running the repo's decisions against it would score entries as
	// stale on every case — so a fixture run starts from empty ledgers and passes its own.
	ledgers = dir === DIR ? { decisions: NON_ASSERTING_UPLOADS, debt: ASSERTION_DEBT } : { decisions: {}, debt: {} },
) {
	const decisions = ledgers.decisions ?? {};
	const debt = ledgers.debt ?? {};
	const out = [];
	let files;
	try {
		files = readdir(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
	} catch {
		return [`${dir} could not be read — this check cannot run, which is not the same as passing.`];
	}
	if (files.length === 0) {
		return [`no workflow files found in ${dir} — the matcher has stopped matching, or the directory moved.`];
	}

	let uploads = 0;
	let pathKeys = 0;
	let guarded = 0;
	let multi = 0;
	const seenNonAsserting = new Set();
	for (const f of files.sort()) {
		const scan = scanUploads(readFile(path.join(dir, f)));
		uploads += scan.uploads;
		pathKeys += scan.pathKeys;
		guarded += scan.guarded;
		multi += scan.multi;
		for (const p of scan.problems) {
			out.push(
				`${dir}/${f}:${p.line}: the step \`${p.name}\` uploads artifact \`${p.artifact}\` from ${p.entries.length} paths ` +
					`under one \`if-no-files-found: error\`:\n` +
					p.entries.map((e) => `      ${e}`).join("\n") +
					(p.excludes.length > 0 ? `\n    (plus ${p.excludes.length} exclusion(s), which are not the problem)` : "") +
					`\n    That setting is AGGREGATE: the action globs every entry together and tests ` +
					"`searchResult.filesToUpload.length === 0` ONCE, so it fires only when NOTHING AT ALL matched. Any one of " +
					"those paths matching covers for every other producing nothing, and the step reports SUCCESS having captured " +
					"nothing it exists for. Give each path its own `actions/upload-artifact` step, each keeping its own " +
					"`if-no-files-found: error` — the shape go-floors-rerecord.yml and deploy-console.yml use — or assert each " +
					"path is non-empty before uploading. Do NOT add a path to a step like this: every entry widens the set of " +
					"ways the guard is satisfied by something other than the thing it is guarding (#4347).",
			);
		}
		for (const u of scan.unreadable) {
			out.push(
				`${dir}/${f}:${u.line}: the \`actions/upload-artifact\` step \`${u.name}\` (artifact \`${u.artifact}\`) could not be ` +
					`read: ${u.why}. \`path\` is REQUIRED by the action, so this is either a workflow that would fail at runtime or a ` +
					"shape this parser does not model — and the difference matters, because an unread step is scored as nothing at " +
					"all. It is refused rather than skipped: skipping one step among many is invisible to the repo-wide floors " +
					"below, and a silent pass is the exact failure this check exists to remove. Write the `with:` block as ordinary " +
					"indented keys with a plain or block-scalar `path:`, or teach this parser the shape.",
			);
		}
		for (const u of scan.nonAsserting) {
			const key = subjectKey(f, u.name, u.artifact);
			seenNonAsserting.add(key);
			const entry = decisions[key] ?? debt[key];
			if (entry === undefined) {
				out.push(
					`${dir}/${f}:${u.line}: the upload step \`${u.name}\` (artifact \`${u.artifact}\`) reads ` +
						`\`if-no-files-found: ${u.setting}\` and has no recorded decision. An upload that asserts nothing ` +
						"promises nothing: either make its output mandatory with `error` over one path per step, or record " +
						"WHY an empty capture is legitimate in NON_ASSERTING_UPLOADS — or, if it is not legitimate and the " +
						"fix is elsewhere, in ASSERTION_DEBT with the issue that removes it.",
				);
			} else if (entry.setting !== u.setting) {
				out.push(
					`${dir}/${f}:${u.line}: the upload step \`${u.name}\` (artifact \`${u.artifact}\`) reads ` +
						`\`if-no-files-found: ${u.setting}\`, but its recorded entry pins \`${entry.setting}\`. ` +
						"The three settings are three different promises, so this is a policy change: argue it in the " +
						"reason rather than letting the pin follow the code.",
				);
			} else if (entry.paths !== u.paths) {
				out.push(
					`${dir}/${f}:${u.line}: the upload step \`${u.name}\` (artifact \`${u.artifact}\`) uploads ` +
						`\`${u.paths}\`, but its recorded entry is about \`${entry.paths ?? "(no path pinned)"}\`. The key is the ` +
						"step and the artifact; the REASON is an argument about a path, so a repointed path leaves the entry " +
						"describing something that is no longer there while still suppressing the finding. Re-argue it against " +
						"the path the step actually uploads, and update the pin in the same edit.",
				);
			}
		}
	}
	for (const [label, ledger] of [
		["NON_ASSERTING_UPLOADS", decisions],
		["ASSERTION_DEBT", debt],
	]) {
		for (const key of Object.keys(ledger)) {
			const entry = ledger[key];
			if (typeof entry.reason !== "string" || entry.reason.trim().length < REASON_FLOOR) {
				out.push(
					`${label} entry \`${key}\` has a reason under the ${REASON_FLOOR}-character floor. Name the concrete ` +
						"state of the run in which no artifact exists — a restatement of the setting is not an argument for it.",
				);
			}
			if (label === "ASSERTION_DEBT" && !(Number.isInteger(entry.issue) && entry.issue > 0)) {
				out.push(
					`ASSERTION_DEBT entry \`${key}\` names no board issue. Debt that nobody has agreed to remove is a ` +
						"decision wearing the wrong label; put it in NON_ASSERTING_UPLOADS and argue it, or file the issue.",
				);
			}
			if (!seenNonAsserting.has(key)) {
				out.push(
					`${label} contains stale entry \`${key}\`, but no upload in ${dir} matches that ` +
						"file, step name and artifact. Remove it: an entry that outlives its subject suppresses the next " +
						"upload that happens to reuse the identity, and it does so silently — which is the failure this " +
						"ledger exists to prevent, not a tidiness point.",
				);
			}
		}
	}
	for (const key of Object.keys(debt)) {
		if (decisions[key] !== undefined) {
			out.push(
				`\`${key}\` is in BOTH NON_ASSERTING_UPLOADS and ASSERTION_DEBT. It is one or the other: either the ` +
					"empty capture is legitimate, or it is debt with an issue against it.",
			);
		}
	}

	// THE FLOORS. Every failure above is "this workflow is wrong"; these are "I am wrong". A line
	// parser that stopped understanding the layout finds no upload steps and reports a clean bill of
	// health, which is the precise shape this check exists to remove from the repo.
	if (uploads === 0) {
		out.push(
			`parsed ${files.length} workflow file(s) and found ZERO \`actions/upload-artifact\` steps. There are more than a ` +
				"dozen, so this scanner has stopped matching — fix it rather than trusting the green.",
		);
	}
	if (uploads > 0 && pathKeys === 0) {
		out.push(
			`found ${uploads} \`actions/upload-artifact\` step(s) and read ZERO \`path:\` keys out of them. Every upload has one, ` +
				"so the `with:` walk has stopped matching and every step is being scored as if it declared nothing.",
		);
	}
	if (uploads > 0 && guarded === 0) {
		out.push(
			`found ${uploads} \`actions/upload-artifact\` step(s), not one of them reading as \`if-no-files-found: error\`. ` +
				"Several here set it, so the value reader has stopped matching — and with nothing scored as guarded, no step in " +
				"the tree can ever be reported.",
		);
	}
	return out;
}

// ── self-test ─────────────────────────────────────────────────────────────────────────────────
function selfTest() {
	let fails = 0;
	const ok = (name, cond, detail = "") => {
		if (cond) console.log(`ok   - ${name}`);
		else {
			console.error(`FAIL - ${name} ${detail}`);
			fails++;
		}
	};

	const wf = (steps, stepIndent = 6) => `name: x\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
	const scan = (steps) => scanUploads(wf(steps));

	// THE EXACT INPUT THAT PRODUCED THIS ISSUE — ci.yml's ts-coverage floors dispatch, verbatim
	// from dev at 96c4073b5, comments and all. A guard tested only against a fixture someone wrote
	// afterwards passes for the wrong reason.
	const SITE2 =
		"      - uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: ts-coverage-floors\n" +
		"          # ONE staged directory, written by the probe from the sweep record. The explicit list\n" +
		"          # that used to live here named the same three projects as the loops did, so even with\n" +
		"          # the loops fixed, marketing's and ee's floors would never have left the runner — and\n" +
		"          # arming them is the whole reason anybody dispatches this job.\n" +
		"          #\n" +
		"          # plan-catalog's raw artefact rides along deliberately: it is the smallest project, so a\n" +
		"          # verbatim copy is a committable size, and it is how the --self-test fixture gets\n" +
		"          # captured from a REAL vitest run with real CI absolute paths rather than hand-written.\n" +
		"          path: |\n" +
		"            ts-coverage-floors/\n" +
		"            packages/plan-catalog/coverage/coverage-final.json\n" +
		"          if-no-files-found: error\n";
	const site2 = scan(SITE2);
	ok("the ts-coverage floors upload is caught", site2.problems.length === 1, JSON.stringify(site2.problems));
	ok("...and the artifact is named", site2.problems[0]?.artifact === "ts-coverage-floors", JSON.stringify(site2.problems));
	ok(
		"...and BOTH offending paths are printed, because a boolean about a structure must show the structure",
		site2.problems[0]?.entries.join(",") === "ts-coverage-floors/,packages/plan-catalog/coverage/coverage-final.json",
		JSON.stringify(site2.problems[0]?.entries),
	);
	ok("...and the comment lines between `name:` and `path:` are not entries", site2.problems[0]?.entries.length === 2);

	// The other live site, with a `name:` on the step and a key AFTER the block.
	const SITE1 =
		"      - name: Upload compliance evidence\n" +
		"        if: ${{ !cancelled() && steps.setup.outcome == 'success' }}\n" +
		"        uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: compliance-${{ github.sha }}\n" +
		"          path: |\n" +
		"            dist/compliance\n" +
		"            dist/community-source\n" +
		"          if-no-files-found: error\n" +
		"          retention-days: 30\n";
	const site1 = scan(SITE1);
	ok("the compliance upload is caught", site1.problems.length === 1, JSON.stringify(site1.problems));
	ok("...and it is named by its step `name:`, not by its `with.name`", site1.problems[0]?.name === "Upload compliance evidence", JSON.stringify(site1.problems));
	ok("...and a key after the block scalar ends it", site1.problems[0]?.entries.length === 2, JSON.stringify(site1.problems[0]?.entries));

	// THE FIX SHAPE. Assert the catch first, then the fix — in that order, or a guard written
	// alongside its fix proves only that it did not fire.
	const FIXED =
		"      - name: Upload compliance evidence\n" +
		"        uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: compliance-${{ github.sha }}\n" +
		"          path: dist/compliance\n" +
		"          if-no-files-found: error\n" +
		"      - name: Upload community-source evidence\n" +
		"        uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: community-source-${{ github.sha }}\n" +
		"          path: dist/community-source\n" +
		"          if-no-files-found: error\n";
	ok("the in-repo fix shape is clean", scan(FIXED).problems.length === 0, JSON.stringify(scan(FIXED).problems));
	ok("...and both of its steps were actually seen", scan(FIXED).uploads === 2, `uploads=${scan(FIXED).uploads}`);
	ok("...and both count as guarded", scan(FIXED).guarded === 2, `guarded=${scan(FIXED).guarded}`);
	ok("the fixtures really differ", SITE1 !== FIXED && !FIXED.includes("path: |"));

	// THE SHAPES `scanUploads` DOES NOT CALL A PROBLEM. Multi-path with `warn`, or with the key
	// absent, is not the aggregate defect — `error` is the only setting that lies about an aggregate
	// — so it is counted, not reported, and `check` asks the ledger question about it separately.
	// These cases pin that division of labour: move the ledger check in here and a self-test fixture
	// would start failing for a reason that has nothing to do with the paths it lists.
	const WARN = SITE1.replace("if-no-files-found: error", "if-no-files-found: warn");
	const UNSET = SITE1.replace("          if-no-files-found: error\n", "");
	ok("the mutations to warn/unset applied", WARN !== SITE1 && UNSET !== SITE1);
	ok("a multi-path step at `warn` is NOT reported", scan(WARN).problems.length === 0, JSON.stringify(scan(WARN).problems));
	ok("a multi-path step with the key unset is NOT reported", scan(UNSET).problems.length === 0, JSON.stringify(scan(UNSET).problems));
	ok("...and both are still counted as multi-entry", scan(WARN).multi === 1 && scan(UNSET).multi === 1);
	// The two deliberate multi-path uploads in this repo, LIFTED VERBATIM — ci.yml's `ui-audit` and
	// release-gate.yml's per-project report. Composed lookalikes were the first version of this
	// case, and a composed fixture only ever proves the guard agrees with what its author already
	// believed the file said.
	const UI_AUDIT =
		"      - name: Upload the audit report\n" +
		"        if: ${{ !cancelled() && steps.checkout.outcome == 'success' }}\n" +
		"        uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: ui-audit\n" +
		"          path: |\n" +
		"            apps/console/playwright-report/\n" +
		"            apps/console/test-results/ui-audit*.json\n" +
		"          retention-days: 14\n";
	const RELEASE_GATE =
		"      - name: Upload the report, traces and the JSON the ratchet read\n" +
		"        if: ${{ !cancelled() && steps.checkout.outcome == 'success' }}\n" +
		"        uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: release-gate-${{ matrix.project }}\n" +
		"          path: |\n" +
		"            apps/console/playwright-report/\n" +
		"            apps/console/test-results/\n" +
		"          retention-days: 14\n";
	ok("ci.yml's `ui-audit` upload, verbatim, is clean", scan(UI_AUDIT).problems.length === 0, JSON.stringify(scan(UI_AUDIT).problems));
	ok("...and is seen as the multi-path step it is", scan(UI_AUDIT).multi === 1 && scan(UI_AUDIT).uploads === 1, JSON.stringify(scan(UI_AUDIT)));
	ok("release-gate.yml's per-project upload, verbatim, is clean", scan(RELEASE_GATE).problems.length === 0, JSON.stringify(scan(RELEASE_GATE).problems));
	ok("...and it too is seen as multi-path", scan(RELEASE_GATE).multi === 1 && scan(RELEASE_GATE).uploads === 1, JSON.stringify(scan(RELEASE_GATE)));
	// Both are one edit from being reportable, and that edit must report.
	ok("...and adding `if-no-files-found: error` to it DOES report", scan(RELEASE_GATE.replace("          retention-days: 14\n", "          if-no-files-found: error\n          retention-days: 14\n")).problems.length === 1);

	// A single path with `error` is the whole point of the setting and must never be reported.
	const SINGLE = "      - uses: actions/upload-artifact@v7\n        with:\n          name: post-deploy-smoke\n          path: apps/console/smoke-results/\n          if-no-files-found: error\n";
	ok("a single-path `error` upload is clean", scan(SINGLE).problems.length === 0, JSON.stringify(scan(SINGLE).problems));
	ok("...and is counted as guarded", scan(SINGLE).guarded === 1);
	ok("...and is not counted as multi-entry", scan(SINGLE).multi === 0);

	// ── the cheap escape routes ──────────────────────────────────────────────────────────────────
	// Each of these is a one-edit change that a text matcher would let through while leaving the
	// defect exactly where it was. A guard whose cheapest escape deepens the defect is worse than
	// no guard.
	const QUOTED = SITE1.replace("if-no-files-found: error", "if-no-files-found: 'error'");
	ok("a quoted `'error'` does not dodge it", scan(QUOTED).problems.length === 1, JSON.stringify(scan(QUOTED).problems));
	const DQUOTED = SITE1.replace("if-no-files-found: error", 'if-no-files-found: "error"');
	ok("...nor a double-quoted one", scan(DQUOTED).problems.length === 1);
	const REORDERED =
		"      - uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          if-no-files-found: error\n" +
		"          name: compliance\n" +
		"          path: |\n" +
		"            dist/compliance\n" +
		"            dist/community-source\n";
	ok("putting `if-no-files-found:` before `path:` does not dodge it", scanUploads(wf(REORDERED)).problems.length === 1, JSON.stringify(scanUploads(wf(REORDERED)).problems));
	const KEEP = SITE1.replace("path: |\n", "path: |+\n");
	ok("a `|+` block indicator is still a block", scan(KEEP).problems.length === 1, JSON.stringify(scan(KEEP).problems));
	const BLANKLINE = SITE1.replace("            dist/compliance\n", "            dist/compliance\n\n");
	ok("a blank line inside the block is not a third path", scan(BLANKLINE).problems[0]?.entries.length === 2, JSON.stringify(scan(BLANKLINE).problems[0]?.entries));
	const OLDVERSION = SITE1.replace("upload-artifact@v7", "upload-artifact@v4");
	ok("an older action version is the same action", scan(OLDVERSION).problems.length === 1);

	// ── THE SIX EVASIONS AN ADVERSARIAL READ FOUND (#4595 review) ────────────────────────────────
	//
	// Every one of these is valid YAML, passes actionlint, and parses to a step semantically
	// IDENTICAL to SITE1. The first pass of this check walked past all six. They are asserted
	// against the resolver directly as well as end to end, so a regression says which half broke.

	// E1 — a double-quoted scalar with an escaped newline. Not a block scalar, so a check that
	// tests "is it a block?" takes the whole thing as one path.
	const E1 = '      - uses: actions/upload-artifact@v7\n        with:\n          name: compliance\n          path: "dist/compliance\\ndist/community-source"\n          if-no-files-found: error\n';
	ok("E1 a double-quoted `\\n` is two paths", scan(E1).problems[0]?.entries.length === 2, JSON.stringify(scan(E1)));
	ok("...and both are printed", scan(E1).problems[0]?.entries.join(",") === "dist/compliance,dist/community-source", JSON.stringify(scan(E1).problems[0]?.entries));

	// E2 — a single-quoted flow scalar spanning lines. YAML folds a lone break to a SPACE and a
	// blank line to a newline, so the blank line is what makes this two patterns.
	const E2 = "      - uses: actions/upload-artifact@v7\n        with:\n          name: compliance\n          path: 'dist/compliance\n\n            dist/community-source'\n          if-no-files-found: error\n";
	ok("E2 a folded single-quoted scalar over a blank line is two paths", scan(E2).problems[0]?.entries.length === 2, JSON.stringify(scan(E2)));
	// The same scalar WITHOUT the blank line folds to one pattern and must NOT be reported.
	const E2_ONE = E2.replace("dist/compliance\n\n", "dist/compliance\n");
	ok("...and without the blank line it folds to ONE pattern and is clean", scan(E2_ONE).problems.length === 0, JSON.stringify(scan(E2_ONE)));

	// E3 — `with:` children indented by four. The worst of the six: a matcher pinned to two spaces
	// found no `path:` key at all, and a step scored as declaring nothing also kept the repo-wide
	// "read zero `path:` keys" floor from ever noticing.
	const E3 = SITE1.replace(/^ {10}/gm, "            ").replace(/^ {12}dist/gm, "              dist");
	ok("the E3 fixture really re-indented", E3 !== SITE1);
	ok("E3 four-space `with:` children are read", scan(E3).problems.length === 1, JSON.stringify(scan(E3)));
	ok("...and the step is not scored as pathless", scan(E3).pathKeys === 1 && scan(E3).unreadable.length === 0, JSON.stringify(scan(E3)));

	// E4 — extra spaces after the sequence dash. A re-base of `indent + 2` shifts every following
	// line, so `uses:` never matches and the step is not seen at all.
	// The whole body shifts with the dash: `-   name:` starts the mapping at column 10, so its
	// siblings align there too. A fixture that moved only the dash would not be valid YAML, and a
	// self-test that feeds the parser something Actions would reject proves nothing about either.
	const E4 = SITE1.split("\n")
		.map((l, i) => (i === 0 ? l.replace("      - ", "      -   ") : l === "" ? l : `  ${l}`))
		.join("\n");
	ok("E4 extra spaces after the dash still yield a step", scan(E4).uploads === 1, JSON.stringify(scan(E4)));
	ok("...and it is still caught", scan(E4).problems.length === 1, JSON.stringify(scan(E4)));

	// E5 — a quoted `uses:`. One character in front of an anchored match.
	const E5 = SITE1.replace("uses: actions/upload-artifact@v7", 'uses: "actions/upload-artifact@v7"');
	ok("E5 a quoted `uses:` is the same action", scan(E5).uploads === 1 && scan(E5).problems.length === 1, JSON.stringify(scan(E5)));
	const E5B = SITE1.replace("uses: actions/upload-artifact@v7", "uses: 'actions/upload-artifact@v7'");
	ok("...single quotes too", scan(E5B).problems.length === 1);

	// E6 — the value on the line below its key. A reader of the key's own line sees "" and skips.
	const E6 = SITE1.replace("          if-no-files-found: error\n", "          if-no-files-found:\n            error\n");
	ok("the E6 fixture really moved the value", E6 !== SITE1);
	ok("E6 a next-line scalar value is read", scan(E6).problems.length === 1, JSON.stringify(scan(E6)));
	ok("...and counted as guarded", scan(E6).guarded === 1, JSON.stringify(scan(E6)));

	// ── THE SECOND ADVERSARIAL PASS (#4595 re-review) ────────────────────────────────────────────

	// N1 — the one that matters most, because it was a NARROWING regression introduced BY the fix
	// for the folded-block false positive. A more-indented line inside a `>` block is not folded:
	// it keeps the breaks on both sides. Psych reads this as "dist/a\n  dist/b\ndist/c" — THREE
	// patterns — and the trim-everything version read it as one and said nothing.
	const N1 =
		"      - uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: compliance\n" +
		"          path: >\n" +
		"            dist/a\n" +
		"              dist/b\n" +
		"            dist/c\n" +
		"          if-no-files-found: error\n";
	ok("N1 a folded block with a more-indented line is NOT one pattern", scan(N1).problems.length === 1, JSON.stringify(scan(N1)));
	ok("...and all three are printed", scan(N1).problems[0]?.entries.join(",") === "dist/a,dist/b,dist/c", JSON.stringify(scan(N1).problems[0]?.entries));
	// The other direction, in the same shape: uniformly indented, so genuinely one pattern.
	const N1_FLAT = N1.replace("              dist/b\n", "            dist/b\n");
	ok("...while the uniformly-indented one folds to ONE and stays clean", scan(N1_FLAT).problems.length === 0, JSON.stringify(scan(N1_FLAT)));
	ok("...and that is not an accident of counting", scan(N1_FLAT).multi === 0 && scan(N1_FLAT).guarded === 1, JSON.stringify(scan(N1_FLAT)));

	// P1 — a `#` line inside `path: |` is a comment to `@actions/glob`, whatever YAML calls it.
	// Reporting it would be a red on a CORRECT file, at the moment somebody is looking for a way
	// around this very rule.
	const P1 =
		"      - uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: compliance\n" +
		"          path: |\n" +
		"            dist/compliance\n" +
		"            # dist/community-source (temporarily disabled)\n" +
		"          if-no-files-found: error\n";
	ok("P1 a commented-out path inside the block is NOT a second path", scan(P1).problems.length === 0, JSON.stringify(scan(P1)));
	ok("...and the step is still read, not refused", scan(P1).pathKeys === 1 && scan(P1).unreadable.length === 0, JSON.stringify(scan(P1)));
	const P1_LIVE = P1.replace("            # dist/community-source (temporarily disabled)\n", "            dist/community-source\n");
	ok("...and un-commenting it reports again", scan(P1_LIVE).problems.length === 1, JSON.stringify(scan(P1_LIVE)));

	// P2 — a trailing comment on a plain scalar. The value is still `error`, and the version that
	// compared the written text scored the step as UNGUARDED: out of the reported set AND out of
	// the `guarded` count, so it eroded the floor rather than tripping it.
	const P2 = SITE1.replace("if-no-files-found: error", "if-no-files-found: error # aggregate — see #4347");
	ok("the P2 fixture really appended a comment", P2 !== SITE1);
	ok("P2 a trailing comment does not un-guard the step", scan(P2).problems.length === 1, JSON.stringify(scan(P2)));
	ok("...and it still counts as guarded", scan(P2).guarded === 1, JSON.stringify(scan(P2)));
	// The same on `path:`, and the negative direction: a `#` with no space before it is content.
	ok("a trailing comment comes off a plain `path:` too", scan(SINGLE.replace("path: apps/console/smoke-results/", "path: apps/console/smoke-results/ # the script's own dir")).guarded === 1);
	ok("...but `a#b` is not a comment", resolveValue(["path: dist/a#b"], 0, "dist/a#b").value === "dist/a#b");

	// P3 — `uses:` goes through the resolver, so the E6 shape one key earlier is closed too. This
	// is the EARLIER gate: an unread `uses:` makes the whole step invisible.
	const P3 = SITE1.replace("        uses: actions/upload-artifact@v7\n", "        uses:\n          actions/upload-artifact@v7\n");
	ok("the P3 fixture really moved the value", P3 !== SITE1);
	ok("P3 a next-line `uses:` value is read", scan(P3).uploads === 1 && scan(P3).problems.length === 1, JSON.stringify(scan(P3)));
	const P3B = SITE1.replace("uses: actions/upload-artifact@v7", "uses: >-\n          actions/upload-artifact@v7");
	ok("...and a folded `uses: >-` too", scan(P3B).uploads === 1 && scan(P3B).problems.length === 1, JSON.stringify(scan(P3B)));
	const P3C = SITE1.replace("uses: actions/upload-artifact@v7", "uses: 'actions/upload-artifact@v7");
	ok("...and an unresolvable one is REFUSED, not silently skipped", scanUploads(wf(P3C)).unreadable.length === 1, JSON.stringify(scanUploads(wf(P3C))));

	// N2 — a quoted key. Not stripping the quotes turned a valid workflow into a refusal.
	const N2 = SITE1.replace("          path: |", '          "path": |').replace("          if-no-files-found: error", "          'if-no-files-found': error");
	ok("the N2 fixture really quoted the keys", N2 !== SITE1);
	ok("N2 quoted `with:` keys are read, not refused", scan(N2).unreadable.length === 0 && scan(N2).problems.length === 1, JSON.stringify(scan(N2)));

	// P4 — an unmodelled escape must not identity-map to itself, or `\x0a` is E1 with two more
	// characters. The modelled hex forms ARE decoded.
	const P4 = '      - uses: actions/upload-artifact@v7\n        with:\n          name: x\n          path: "dist/compliance\\x0adist/community-source"\n          if-no-files-found: error\n';
	const P4U = P4.replace("\\x0a", "\\u000a");
	const P4B = P4.replace("\\x0a", "\\q");
	// Both derived by replacement, so both are asserted to have APPLIED — an un-applied mutation is
	// a second copy of the passing case, and the first draft of these three lines was exactly that.
	ok("the P4 fixtures really differ", P4U !== P4 && P4B !== P4 && P4U !== P4B);
	ok("P4 `\\x0a` is a newline, so it is two paths", scan(P4).problems[0]?.entries.length === 2, JSON.stringify(scan(P4)));
	ok("...and `\\u000a` likewise", scan(P4U).problems[0]?.entries.length === 2, JSON.stringify(scan(P4U)));
	ok("...while an escape this does not model is REFUSED, not passed through", scanUploads(wf(P4B)).unreadable.length === 1, JSON.stringify(scanUploads(wf(P4B))));
	const TAG = SITE1.replace("if-no-files-found: error", "if-no-files-found: !!str error");
	ok("a TAG is refused rather than resolved", scanUploads(wf(TAG)).unreadable.length === 1, JSON.stringify(scanUploads(wf(TAG))));

	// P5/P6 — two ways to blind a WHOLE FILE, which no repo-wide floor can see when the other
	// thirty-nine files are fine.
	ok("P5 `jobs: # …` does not blind the file", scanUploads(`name: x\njobs: # the work\n  a:\n    steps:\n${SITE1}`).uploads === 1);
	ok("P6 a CRLF file does not scan to zero uploads", scanUploads(wf(SITE1).replace(/\n/g, "\r\n")).problems.length === 1, JSON.stringify(scanUploads(wf(SITE1).replace(/\n/g, "\r\n"))));

	// An empty or pattern-less `path:` declares an unusable required input while satisfying the
	// "a path key was read" floor.
	const EMPTYPATH = "      - uses: actions/upload-artifact@v7\n        with:\n          name: x\n          path:\n          if-no-files-found: error\n";
	ok("an empty `path:` is REFUSED, not scored as a step with no problem", scanUploads(wf(EMPTYPATH)).unreadable.length === 1, JSON.stringify(scanUploads(wf(EMPTYPATH))));

	// ── THE THIRD ADVERSARIAL PASS (#4595 re-re-review) ──────────────────────────────────────────

	// F1 — an EXPLICIT indentation indicator. `>2` declares the content column as the key's plus
	// two, so content deeper than that is entirely more-indented and nothing folds. Inferring the
	// column with `Math.min` made both lines look uniform and folded them into one: the N1 defect
	// one turn further in, and narrower for being invisible.
	const F1 =
		"      - uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: compliance\n" +
		"          path: >2\n" +
		"              dist/compliance\n" +
		"              dist/community-source\n" +
		"          if-no-files-found: error\n";
	ok("F1 an explicit `>2` indicator is honoured, so this is two paths", scan(F1).problems.length === 1, JSON.stringify(scan(F1)));
	ok("...and both are printed", scan(F1).problems[0]?.entries.join(",") === "dist/compliance,dist/community-source", JSON.stringify(scan(F1).problems[0]?.entries));
	// `path:` sits at column 10 here and the content at 14, so `>1`..`>3` leave it more-indented
	// and `>4` puts it EXACTLY at the declared column, where it folds like any other block. That
	// asymmetry is the test: a fixed offset, or a reading that just calls any digit "multi-line",
	// gets `>4` wrong in the noisy direction. All five verified against a real parser, and `>5` is
	// left alone because that parser rejects the document outright.
	for (const n of ["1", "3"]) {
		ok(`...and \`>${n}\` likewise`, scan(F1.replace("path: >2", `path: >${n}`)).problems.length === 1, `>${n}`);
	}
	ok("...while `>4` puts the content AT the declared column, so it folds to one and is clean", scan(F1.replace("path: >2", "path: >4")).problems.length === 0, JSON.stringify(scan(F1.replace("path: >2", "path: >4"))));
	ok("...and a chomped `>2-` too", scan(F1.replace("path: >2", "path: >2-")).problems.length === 1);
	ok("...and `>-2`, the other spelling of it", scan(F1.replace("path: >2", "path: >-2")).problems.length === 1);
	// `|N` needs none of this: a literal block is one entry per line at any indentation.
	ok("a literal `|2` is unaffected and still two paths", scan(F1.replace("path: >2", "path: |2")).problems.length === 1);

	// F2 — a BARE dash, with the mapping starting on the next line. Requiring content after the
	// dash made the step invisible: `uploads` did not increment, so there was no refusal and no
	// floor either. It survived all three passes because it is one keystroke past E4.
	const F2 = SITE1.replace("      - name: Upload compliance evidence\n        ", "      -\n        name: Upload compliance evidence\n        ");
	ok("the F2 fixture really moved the mapping down", F2 !== SITE1);
	ok("F2 a bare `-` still yields a step", scan(F2).uploads === 1, JSON.stringify(scan(F2)));
	ok("...and it is caught", scan(F2).problems.length === 1, JSON.stringify(scan(F2)));
	ok("...and a dash with a trailing space is the same thing", scan(F2.replace("      -\n", "      - \n")).problems.length === 1);
	ok("...and a dash carrying only a comment too", scan(F2.replace("      -\n", "      - # the compliance upload\n")).problems.length === 1);
	// Two bare-dash steps in a row: the body walk must END one step at the next bare dash, or the
	// second step's keys are read as the first's.
	const F2_TWO = `      -\n        uses: actions/upload-artifact@v7\n        with:\n          name: one\n          path: dist/a\n          if-no-files-found: error\n${F2}`;
	ok("...and a bare dash ENDS the previous step's body", scanUploads(wf(F2_TWO)).uploads === 2, JSON.stringify(scanUploads(wf(F2_TWO))));
	ok("...without the first step inheriting the second's paths", scanUploads(wf(F2_TWO)).problems.length === 1, JSON.stringify(scanUploads(wf(F2_TWO)).problems));

	// F3 — a QUOTED scalar on the line below its key: E6 composed with E1. Each was closed alone,
	// and the composition was closed for `uses:` and not for `path:`.
	const F3 = "      - uses: actions/upload-artifact@v7\n        with:\n          name: compliance\n          path:\n            \"dist/compliance\\ndist/community-source\"\n          if-no-files-found: error\n";
	ok("F3 a quoted scalar below `path:` is not read as plain text", scan(F3).problems.length === 1, JSON.stringify(scan(F3)));
	ok("...and resolves to both paths", scan(F3).problems[0]?.entries.length === 2, JSON.stringify(scan(F3).problems[0]?.entries));
	const F3B = F3.replace('"dist/compliance\\ndist/community-source"', "!!str dist/compliance");
	ok("...and a TAG below the key is refused, not resolved", scanUploads(wf(F3B)).unreadable.length === 1, JSON.stringify(scanUploads(wf(F3B))));

	// F7 — the `steps` owner rule had no test of its own: deleting it left the self-test green,
	// because the only non-step list in the fixtures sat ABOVE `jobs:` and carried no `uses:`.
	// A matrix entry is the case that matters — it is a list of mappings inside a job.
	const F7 =
		"name: x\njobs:\n  a:\n    strategy:\n      matrix:\n        include:\n" +
		"          - uses: actions/upload-artifact@v7\n" +
		"            with:\n" +
		"              name: not-a-step\n" +
		"              path: |\n" +
		"                dist/a\n" +
		"                dist/b\n" +
		"              if-no-files-found: error\n" +
		"    steps:\n      - run: true\n";
	ok("F7 a matrix entry that looks like an upload step is NOT a step", scanUploads(F7).uploads === 0, JSON.stringify(scanUploads(F7)));
	ok("...and is not reported", scanUploads(F7).problems.length === 0 && scanUploads(F7).unreadable.length === 0, JSON.stringify(scanUploads(F7)));

	// ── THE FOURTH PASS (#4595 peer review) — three more silent passes ───────────────────────────

	// R1 — `steps:` with a trailing comment blinded a WHOLE JOB. `jobs:` had been widened for this
	// and the owner rule one line later had not, so the backward walk went past `steps:` to the job
	// key and every step was skipped before `uploads` could increment.
	const R1 = `name: x\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: # the work\n${SITE1}`;
	ok("R1 `steps: # comment` does not blind the job", scanUploads(R1).uploads === 1, JSON.stringify(scanUploads(R1)));
	ok("...and its upload is still caught", scanUploads(R1).problems.length === 1, JSON.stringify(scanUploads(R1)));
	ok("...and trailing whitespace after `steps:` likewise", scanUploads(`name: x\njobs:\n  a:\n    steps:   \n${SITE1}`).problems.length === 1);
	// The widening must not turn a key WITH A VALUE into a bare key, or the owner walk would stop
	// at the wrong place entirely.
	ok("...while a key with a value is still not a bare key", scanUploads(`name: x\njobs:\n  a:\n    steps:\n      - name: n # c\n        uses: actions/upload-artifact@v7\n        with:\n          path: dist/a\n          if-no-files-found: error\n`).uploads === 1);

	// R2 — the other half of F2. The bare-dash column must be taken from the first KEY, not from a
	// comment sitting between the dash and the mapping.
	//
	// The fixture that was supposed to cover this put the comment on the DASH LINE, which the
	// `bare` pattern already absorbs — a case that looked like it covered the shape and did not.
	// Both directions are asserted here: a comment deeper than the dash (wrong column) and one
	// shallower (which trips the bail-out instead — the same silence by another route).
	// THE COMMENT'S COLUMN MUST DIFFER FROM THE KEYS'. A comment at the same column as the mapping
	// yields the right `childCol` by accident, so it passes with or without the fix — which is a
	// second fixture that looks like it covers the shape and does not. These three put the comment
	// DEEPER, SHALLOWER, and at the key column, and only the first two are evidence.
	const R2 = SITE1.replace("      - name: Upload compliance evidence\n        ", "      -\n          # the compliance half of the split\n        name: Upload compliance evidence\n        ");
	ok("the R2 fixture really inserted a following-line comment at its own column", R2 !== SITE1 && R2.split("\n")[1] === "          # the compliance half of the split");
	ok("R2 a DEEPER comment between a bare dash and its mapping does not hide the step", scan(R2).uploads === 1, JSON.stringify(scan(R2)));
	ok("R2 ...and it is caught", scan(R2).problems.length === 1, JSON.stringify(scan(R2)));
	const R2_SHALLOW = R2.replace("          # the compliance half of the split\n", "  # the compliance half of the split\n");
	ok("the R2_SHALLOW fixture really re-indented the comment", R2_SHALLOW !== R2);
	ok("R2 ...and a SHALLOWER comment does not either", scan(R2_SHALLOW).problems.length === 1, JSON.stringify(scan(R2_SHALLOW)));
	const R2_LEVEL = R2.replace("          # the compliance half of the split\n", "        # the compliance half of the split\n");
	ok("R2 ...and one at the key column (which passes either way) is still fine", scan(R2_LEVEL).problems.length === 1, JSON.stringify(scan(R2_LEVEL)));
	ok("R2 ...and several comment lines, blank-separated, are fine", scan(R2.replace("          # the compliance half of the split\n", "          # one\n\n            # two\n")).problems.length === 1);

	// R3 — THE ENTRY POINT ITSELF, which no in-process assertion can reach.
	//
	// `import.meta.url === `file://${process.argv[1]}`` compares a percent-encoded, symlink-resolved
	// URL against a raw argv string, so a checkout path with a SPACE or a non-ASCII character makes
	// them differ and the script takes the "imported" branch: prints nothing, exits 0. A guard that
	// never ran reporting green is the failure this whole file argues against, so it is pinned by
	// actually invoking the script through such a path.
	{
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upload aggregate ünïcode "));
		const copy = path.join(dir, "check-upload-aggregate.mjs");
		let out = "";
		let rc = 0;
		try {
			fs.copyFileSync(fileURLToPath(import.meta.url), copy);
			// cwd stays the repo root so the check has its `.github/workflows` to read; only the
			// SCRIPT path is awkward, which is the thing under test.
			out = execFileSync(process.execPath, [copy], { encoding: "utf8" });
		} catch (e) {
			rc = e.status ?? 1;
			out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
		ok("R3 the script RUNS when its path contains a space and non-ASCII characters", /upload-aggregate: \d+ workflow\(s\)/.test(out), `rc=${rc} out=${JSON.stringify(out.slice(0, 200))}`);
		ok("...rather than exiting 0 having printed nothing", out.trim() !== "");
	}

	// The resolver, directly — the six above go through `scanUploads`, so a resolver regression
	// could hide behind a walk regression and vice versa.
	const rv = (src) => resolveValue(src.split("\n"), 0, src.split("\n")[0].replace(/^\s*path:\s*/, ""));
	ok("resolveValue: a literal block splits per line", rv("path: |\n  a\n  b\n").value === "a\nb");
	ok("resolveValue: a FOLDED block joins with a space", rv("path: >\n  a\n  b\n").value === "a b");
	ok("resolveValue: a folded block with a blank line yields a newline", rv("path: >\n  a\n\n  b\n").value === "a\nb");
	ok("resolveValue: a double-quoted `\\n` unescapes", rv('path: "a\\nb"\n').value === "a\nb");
	ok("resolveValue: `\\\\n` is a literal backslash-n, not a break", rv('path: "a\\\\nb"\n').value === "a\\nb", JSON.stringify(rv('path: "a\\\\nb"\n').value));
	ok("resolveValue: a single-quoted `''` is one quote", rv("path: 'a''b'\n").value === "a'b");
	ok("resolveValue: an unterminated quote is UNREADABLE, not one entry", rv("path: 'a\n").readable === false);
	ok("resolveValue: a plain multi-line scalar folds to one", rv("path: a\n  b\n").value === "a b");

	// And the refusal for a value that cannot be read: the point is that it is not scored as one
	// path, because "unread" and "one path" are the same green line otherwise.
	const UNCLOSED = "      - uses: actions/upload-artifact@v7\n        with:\n          name: x\n          path: 'dist/compliance\n";
	ok("an unclosable `path:` scalar is REFUSED, not scored as one path", scanUploads(wf(UNCLOSED)).unreadable.length === 1, JSON.stringify(scanUploads(wf(UNCLOSED))));
	const INLINE_WITH = "      - uses: actions/upload-artifact@v7\n        with: { name: x, path: dist/compliance }\n";
	ok("an inline `with:` mapping is REFUSED rather than skipped", scanUploads(wf(INLINE_WITH)).unreadable.length === 1, JSON.stringify(scanUploads(wf(INLINE_WITH))));
	const NOPATH = "      - uses: actions/upload-artifact@v7\n        with:\n          name: x\n          if-no-files-found: error\n";
	ok("an upload step with no `path:` at all is REFUSED — the action requires one", scanUploads(wf(NOPATH)).unreadable.length === 1, JSON.stringify(scanUploads(wf(NOPATH))));
	const refusal = check("d", () => ["a.yml"], () => wf(UNCLOSED));
	ok("...and the refusal reaches check() and names the artifact", refusal.some((p) => /could not be read/.test(p) && /artifact `x`/.test(p)), JSON.stringify(refusal));

	// Three paths is worse, not different.
	const THREE = SITE1.replace("            dist/community-source\n", "            dist/community-source\n            dist/sbom\n");
	ok("three paths are reported, and all three printed", scan(THREE).problems[0]?.entries.length === 3, JSON.stringify(scan(THREE).problems[0]?.entries));

	// An exclusion is not another way to satisfy the guard.
	const EXCLUDE =
		"      - uses: actions/upload-artifact@v7\n" +
		"        with:\n" +
		"          name: one\n" +
		"          path: |\n" +
		"            dist/compliance\n" +
		"            !dist/compliance/tmp\n" +
		"          if-no-files-found: error\n";
	ok("a `!` exclusion beside ONE real path is clean", scan(EXCLUDE).problems.length === 0, JSON.stringify(scan(EXCLUDE).problems));
	const EXCLUDE2 = EXCLUDE.replace("            !dist/compliance/tmp\n", "            dist/community-source\n            !dist/compliance/tmp\n");
	ok("...but two real paths beside one are not", scan(EXCLUDE2).problems.length === 1, JSON.stringify(scan(EXCLUDE2).problems));
	ok("...and the exclusion is reported separately from the offending paths", scan(EXCLUDE2).problems[0]?.excludes.length === 1 && scan(EXCLUDE2).problems[0]?.entries.length === 2);

	// ── false-positive directions ────────────────────────────────────────────────────────────────
	const DOWNLOAD =
		"      - uses: actions/download-artifact@v8\n" +
		"        with:\n" +
		"          pattern: go-floors-*\n" +
		"          path: |\n" +
		"            a\n" +
		"            b\n" +
		"          if-no-files-found: error\n";
	ok("a download-artifact step is not an upload", scan(DOWNLOAD).uploads === 0 && scan(DOWNLOAD).problems.length === 0);
	const NOTSTEPS = `on:\n  push:\n    paths:\n      - "apps/**"\n      - "packages/**"\njobs:\n  a:\n    strategy:\n      matrix:\n        include:\n          - project: console\n          - project: cli\n    steps:\n${SINGLE}`;
	ok("on:/paths: and matrix lists are not steps", scanUploads(NOTSTEPS).uploads === 1, `uploads=${scanUploads(NOTSTEPS).uploads}`);
	const RUNBODY = '      - name: n\n        run: |\n          echo "path: |"\n          echo "  a"\n          echo "  b"\n          echo "if-no-files-found: error"\n';
	ok("a run: body that quotes the shape is not an upload step", scan(RUNBODY).uploads === 0 && scan(RUNBODY).problems.length === 0);
	// A sequence may sit at the SAME column as the key that owns it. No workflow here writes steps
	// that way, which is exactly why it would go unnoticed: the file would scan to zero uploads and
	// read as clean, and only an all-files-zero tree trips the floor.
	const FLUSH = `name: x\njobs:\n  a:\n    steps:\n${SITE1.replace(/^ {2}/gm, "")}`;
	ok("a steps list flush with its own key is still read", scanUploads(FLUSH).uploads === 1, `uploads=${scanUploads(FLUSH).uploads}`);
	ok("...and its merged upload is still caught", scanUploads(FLUSH).problems.length === 1, JSON.stringify(scanUploads(FLUSH).problems));
	const NOWITH = "      - uses: actions/upload-artifact@v7\n";
	ok("an upload step with no `with:` is counted, not crashed on", scan(NOWITH).uploads === 1 && scan(NOWITH).problems.length === 0);
	ok("a workflow with no jobs: block scans to zero rather than throwing", scanUploads("name: x\non: push\n").uploads === 0);

	// ── the floors ───────────────────────────────────────────────────────────────────────────────
	const noDir = check("nope", () => {
		throw new Error("ENOENT");
	});
	ok("an unreadable directory fails", /cannot run, which is not the same as passing/.test(noDir[0] ?? ""), JSON.stringify(noDir));
	const empty = check("d", () => []);
	ok("an empty directory fails", /no workflow files found/.test(empty[0] ?? ""), JSON.stringify(empty));
	const noUploads = check("d", () => ["a.yml"], () => "name: x\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: true\n");
	ok("a tree with ZERO upload steps fails rather than passing", noUploads.some((p) => /ZERO `actions\/upload-artifact` steps/.test(p)), JSON.stringify(noUploads));
	const noPaths = check("d", () => ["a.yml"], () => wf("      - uses: actions/upload-artifact@v7\n        with:\n          name: x\n"));
	ok("upload steps whose `path:` cannot be found fail", noPaths.some((p) => /read ZERO `path:` keys/.test(p)), JSON.stringify(noPaths));
	const noGuarded = check("d", () => ["a.yml"], () => wf(UI_AUDIT));
	ok("a tree where nothing reads as `error` fails", noGuarded.some((p) => /not one of them reading as/.test(p)), JSON.stringify(noGuarded));
	// ── THE LEDGERS (#4605). Each case is asserted in BOTH directions: the defect goes red, and the
	//    exception that outlives the defect goes red too. A ledger checked in one direction only is
	//    the worse half — an undeclared subject is loud, while an entry whose subject is gone is
	//    silent and suppresses the next upload that reuses the identity.
	const REASON = "This fixture names the concrete diagnostic-only state of the run in which both optional report paths are legitimately absent.";
	const decidedKey = "a.yml:Upload the audit report:ui-audit";
	const led = (decisions = {}, debt = {}) => ({ decisions, debt });
	// The path `UI_AUDIT` actually uploads, which every ACCEPTED fixture entry below must pin —
	// the pin is fail-closed, so an entry with no `paths:` is a finding rather than a pass (D8).
	const decidedPaths = "apps/console/playwright-report/ apps/console/test-results/ui-audit*.json";

	// D1. The escape this unit exists to close: `error` → `warn` on an existing assertion.
	const downgrade = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + WARN), led());
	ok("an `error` to `warn` downgrade with no recorded entry fails", downgrade.some((p) => /has no recorded decision/.test(p)), JSON.stringify(downgrade));
	// …and the same for deleting the key outright, which defaults to `warn` and leaves NO diff on
	// the severity at all. This is the half a reviewer cannot see, so it must not be the half that
	// only the other spelling catches.
	const deletedKey = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + WARN.replace("\n          if-no-files-found: warn", "")), led());
	ok("deleting `if-no-files-found` entirely fails the same way", deletedKey.some((p) => /reads `if-no-files-found: unset` and has no recorded decision/.test(p)), JSON.stringify(deletedKey));

	// D2. A reasoned decision is accepted — the guard must not be un-satisfiable.
	const decided = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: REASON } }));
	ok("a reasoned non-asserting upload is accepted", decided.length === 0, JSON.stringify(decided));

	// D3. The pin is on the SETTING, so `warn` → `ignore` under an existing entry is a policy change.
	const changed = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "warn", paths: decidedPaths, reason: REASON } }));
	ok("a setting that drifts from its recorded pin fails", changed.some((p) => /but its recorded entry pins/.test(p)), JSON.stringify(changed));

	// D4. THE OTHER DIRECTION. The upload is gone; the entry is not.
	const stale = check("d", () => ["a.yml"], () => wf(SINGLE), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: REASON } }));
	ok("a decision that outlives its upload fails", stale.some((p) => /NON_ASSERTING_UPLOADS contains stale entry/.test(p)), JSON.stringify(stale));
	const staleDebt = check("d", () => ["a.yml"], () => wf(SINGLE), led({}, { [decidedKey]: { setting: "unset", paths: decidedPaths, issue: 1, reason: REASON } }));
	ok("a DEBT entry that outlives its upload fails too", staleDebt.some((p) => /ASSERTION_DEBT contains stale entry/.test(p)), JSON.stringify(staleDebt));

	// D5. A reason under the floor. The floor is effort, not quality — but "optional" is neither.
	const thin = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: "optional" } }));
	ok("a reason under the floor fails", thin.some((p) => new RegExp(`under the ${REASON_FLOOR}-character floor`).test(p)), JSON.stringify(thin));
	// A reason of exactly the floor passes: an off-by-one here would make the rule un-meetable at
	// its own stated boundary, which is how a floor becomes a number nobody can reason about.
	const atFloor = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: "x".repeat(REASON_FLOOR) } }));
	ok("a reason of exactly the floor is accepted", atFloor.length === 0, JSON.stringify(atFloor));

	// D6. DEBT is not a decision with a longer reason: it must name a board issue.
	const debtOK = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({}, { [decidedKey]: { setting: "unset", paths: decidedPaths, issue: 4723, reason: REASON } }));
	ok("debt with an issue number is accepted", debtOK.length === 0, JSON.stringify(debtOK));
	const debtNoIssue = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({}, { [decidedKey]: { setting: "unset", paths: decidedPaths, reason: REASON } }));
	ok("debt with no board issue fails", debtNoIssue.some((p) => /names no board issue/.test(p)), JSON.stringify(debtNoIssue));
	// Not an integer, and not a positive one: `issue: "#4723"` and `issue: 0` are both a field
	// filled in to get past the check rather than a subject anybody agreed to remove.
	const debtBadIssue = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({}, { [decidedKey]: { setting: "unset", paths: decidedPaths, issue: "#4723", reason: REASON } }));
	ok("a non-numeric issue reference fails", debtBadIssue.some((p) => /names no board issue/.test(p)), JSON.stringify(debtBadIssue));

	// D7. One subject, one ledger. Listing it twice is how debt quietly becomes policy.
	const both = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: REASON } }, { [decidedKey]: { setting: "unset", paths: decidedPaths, issue: 4723, reason: REASON } }));
	ok("a subject in both ledgers fails", both.some((p) => /is in BOTH NON_ASSERTING_UPLOADS and ASSERTION_DEBT/.test(p)), JSON.stringify(both));

	// D8. THE PATH PIN (#4723). The key carries no path, and every `reason:` in either ledger is an
	//     argument about one. So an entry can outlive its subject WITHOUT the key ever going stale:
	//     repoint the step, keep the step name and the artifact, and the reason now excuses a
	//     different upload in silence. Both directions, and the missing-pin case with them, because
	//     an unpinned entry is indistinguishable from a pinned one that happens to agree.
	const REPOINTED = UI_AUDIT.replace("apps/console/test-results/ui-audit*.json", "apps/console/test-results/");
	ok("the repoint mutation applied", REPOINTED !== UI_AUDIT);
	const repointed = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + REPOINTED), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: REASON } }));
	ok("an entry whose step was repointed at another path fails", repointed.some((p) => /but its recorded entry is about/.test(p)), JSON.stringify(repointed));
	ok("...and it names BOTH paths, so the reader can see which way it moved", repointed.some((p) => p.includes("apps/console/test-results/ui-audit*.json") && p.includes("uploads `apps/console/playwright-report/ apps/console/test-results/`")), JSON.stringify(repointed));
	// An entry with no pin at all is a FINDING, not a pass. The pin was added to a ledger that
	// already had entries, and defaulting the absent field to "whatever the step says" would have
	// made every one of them pass for free — a migration that silently re-derives the thing it is
	// supposed to record is how a ledger becomes a mirror.
	const unpinned = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "unset", reason: REASON } }));
	ok("an entry with NO path pinned fails rather than defaulting", unpinned.some((p) => /\(no path pinned\)/.test(p)), JSON.stringify(unpinned));
	// …and the pin is not satisfiable by a SUBSET. `error` is aggregate over the whole list, so an
	// entry that named one of two paths would excuse a step uploading both.
	const partial = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT), led({ [decidedKey]: { setting: "unset", paths: "apps/console/playwright-report/", reason: REASON } }));
	ok("a pin naming only SOME of the step's paths fails", partial.some((p) => /but its recorded entry is about/.test(p)), JSON.stringify(partial));

	// D8. The key is file + step + artifact, so renaming the step re-opens the decision in both
	//     directions at once: the renamed upload is undeclared AND the old entry is stale.
	const renamed = check("d", () => ["a.yml"], () => wf(SINGLE + "\n" + UI_AUDIT.replace("Upload the audit report", "Upload the audit bundle")), led({ [decidedKey]: { setting: "unset", paths: decidedPaths, reason: REASON } }));
	ok("renaming a declared step reports the new subject as undeclared", renamed.some((p) => /Upload the audit bundle.*has no recorded decision/.test(p)), JSON.stringify(renamed));
	ok("…and reports the old entry as stale in the same run", renamed.some((p) => /contains stale entry/.test(p)), JSON.stringify(renamed));
	ok("…and says both, not one of the two", renamed.length >= 2, JSON.stringify(renamed));

	// End to end: the refusal must carry the file, the step, and the paths, or the next person
	// cannot act on it.
	const viaCheck = check("d", () => ["ci.yml"], () => wf(SITE1) + "\n");
	ok("the merged step is refused through check()", viaCheck.some((p) => /d\/ci\.yml:\d+:/.test(p)), JSON.stringify(viaCheck));
	ok("...and the refusal names the step", viaCheck.some((p) => /Upload compliance evidence/.test(p)));
	ok("...and prints both paths", viaCheck.some((p) => /dist\/compliance/.test(p) && /dist\/community-source/.test(p)));
	ok("...and states the mechanism, not just the verdict", viaCheck.some((p) => /filesToUpload\.length === 0/.test(p) && /AGGREGATE/.test(p)));
	ok("...and names the fix", viaCheck.some((p) => /its own `actions\/upload-artifact` step/.test(p)));

	if (fails > 0) {
		console.error(`\ncheck-upload-aggregate self-test: ${fails} failure(s)`);
		process.exit(1);
	}
	console.log("\nself-test: all passed");
}

// ── entry ─────────────────────────────────────────────────────────────────────────────────────
//
// Guarded on being the process's OWN entry point. Without it, `import`ing any export of this file
// runs the CLI as a side effect and can `process.exit(1)` inside the importer. Nothing in the repo
// imports it today — the mutation harness beside it shells out rather than importing — so this is
// a guard on the exports being usable at all, which is what a differential test against a real YAML
// parser needs.
//
// `import.meta.url` differs from `process.argv[1]` in TWO ways, and both have to be undone or this
// file silently does nothing. It is percent-ENCODED — a checkout path with a space or a non-ASCII
// character diverges — and it is symlink-RESOLVED, which argv is not. The original
// `import.meta.url === \`file://${process.argv[1]}\`` handled neither.
//
// `path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)` — the form seven other scripts
// here use — closes the ENCODING half only. It still returns false whenever any path component is a
// symlink, which on macOS includes every temp directory (`/var` → `/private/var`). Measured, not
// assumed: the R3 self-test case below was written to pin the encoding fix and FAILED on that form,
// which is how the second half was found. So both sides go through `realpathSync`.
//
// The unknown case RUNS rather than staying silent. A spurious run is loud and gets fixed; a
// spurious silence is a guard reporting green having never executed, which is the precise shape
// this file's first page argues against.
//
// `check-pr-scope.mjs` carries the original fragile idiom and seven scripts carry the half-fix;
// both are follow-ups, not this change.
function invokedDirectly() {
	if (process.argv[1] === undefined) return false;
	const here = fileURLToPath(import.meta.url);
	const argv = path.resolve(process.argv[1]);
	if (argv === here) return true;
	try {
		return fs.realpathSync(argv) === fs.realpathSync(here);
	} catch {
		return true;
	}
}

if (!invokedDirectly()) {
	// imported as a module: export only
} else if (process.argv.includes("--self-test")) {
	selfTest();
} else {
	const problems = check();
	for (const p of problems) console.error(`::error::upload-aggregate: ${p}`);
	if (problems.length > 0) {
		// Each problem carries its own mechanism; this closer says what the two FAMILIES are, and
		// says it in the plural on purpose. It used to attribute every finding to the aggregate
		// defect, which is false for a ledger finding and read as though the guard had one rule.
		console.error(
			`\n${problems.length} problem(s), in two families. An upload that CANNOT fail the way it reads: ` +
				"`if-no-files-found: error` is aggregate, so one path matching lets every other path produce nothing and the step " +
				"still reports success. And an upload that asserts NOTHING — `warn`, `ignore`, or no key at all — with no entry in " +
				"NON_ASSERTING_UPLOADS saying why an empty capture is legitimate, or in ASSERTION_DEBT naming the issue that will " +
				"make it assert. A stale entry in either is the same failure read backwards, and is reported the same way.",
		);
		process.exit(1);
	}
	const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
	let uploads = 0;
	let guarded = 0;
	let multi = 0;
	for (const f of files) {
		const scan = scanUploads(fs.readFileSync(path.join(DIR, f), "utf8"));
		uploads += scan.uploads;
		guarded += scan.guarded;
		multi += scan.multi;
	}
	// The quantities are printed because a green line that names none is indistinguishable from a
	// green line produced by a scanner that matched nothing.
	const decided = Object.keys(NON_ASSERTING_UPLOADS).length;
	const owed = Object.keys(ASSERTION_DEBT).length;
	console.log(
		`upload-aggregate: ${files.length} workflow(s), ${uploads} \`actions/upload-artifact\` step(s), ` +
			`${guarded} of them asserting \`if-no-files-found: error\`, ${multi} listing more than one path — ` +
			"and no step is in both sets, so no `error` in this tree is satisfiable by a path other than the one it guards.\n" +
			`upload-aggregate: the remaining ${uploads - guarded} assert nothing, and every one of them is declared — ` +
			`${decided} as decisions (an empty capture is a legitimate state) and ${owed} as debt against a board issue. ` +
			"Both ledgers are checked in both directions, so this line cannot be produced by an entry that outlived its upload.",
	);
}
