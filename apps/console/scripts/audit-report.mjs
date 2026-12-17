#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The console UI conformance scoreboard — `apps/console/docs/ui-conformance/RUBRIC.md`'s STATIC
// families, scored over the derived private route set and rendered into two generated artifacts:
//
//   apps/console/docs/ui-conformance/scoreboard.md   the report a person reads (marker-spliced)
//   apps/console/ui-conformance-baseline.json        the same view, machine-readable
//
//   pnpm -C apps/console run audit:report            check both are in sync with the tree; exit 2 if not
//   pnpm -C apps/console run audit:report --write    regenerate them
//
//   WHO COMMITS THEM (#7594): not feature PRs. Both carry aggregate totals, which N PRs' independent
//   regenerations merge cleanly and wrongly. ci.yml REPORTS a PR's diff against them and fails only
//   on exit 1 (a refusal); .github/workflows/ui-conformance-scoreboard.yml regenerates them on every
//   push to dev into ONE bot PR, and goes red if dev stays stale for more than 24 hours.
//   pnpm -C apps/console run audit:report --json     print the derived view, write nothing
//   pnpm -C apps/console run audit:report --self-test
//
//   node apps/console/scripts/audit-report.mjs --import-live=<dir> --run=<url> --commit=<sha>
//                                           refresh apps/console/ui-conformance-live.json from a
//                                           CI run's `ui-audit` artifact. See THE LIVE HALF below.
//
// Do NOT pipe it. `node scripts/audit-report.mjs | tail` reports TAIL's exit code.
//
// ── THIS IS A REPORT, NOT A THIRD BASELINE ───────────────────────────────────────────────────
//
// Two files in this repo are the source of truth for console conformance, and this is neither of
// them: `apps/console/route-states-baseline.yaml` (the S1–S4 / T1–T4 ratchet) and
// `apps/console/shared-surface-allowlist.yaml` (the H-family ledgers). Every number below is
// DERIVED from those two plus the tree. If you find yourself wanting to record a fact here that
// neither of them holds, that fact belongs in one of them.
//
// What the two generated files buy that the two ledgers do not: the ledgers are per-FILE and
// per-PREDICATE, and nothing joined them to a ROUTE. "Which pages are worst" was an impression.
// The rebuild lanes are supposed to be ranked by it.
//
// ── THE ORDERING THIS UNIT EXISTS FOR ────────────────────────────────────────────────────────
//
// The numbers committed alongside this file were measured on an unmodified `dev`, before any
// conformance lane changed a component. A guard shipped in the same commit as its fix is
// tautological, and this repo has paid for that more than once.
//
// ── WHAT IS SCORED, AND WHAT IS EXPLICITLY NOT ───────────────────────────────────────────────
//
// The rubric defines 47 predicates in six families. This file scores 45 of them — every one but B6,
// which waits for the real-time bus (#6115) and is declared un-instrumented below, and R10, which is
// measured from the console's BUILD by `scripts/bundle-budget.mjs` in CI and declared `kind: "build"`
// (a report over committed files has no build to read). R9 and R11 (#9379) are LIVE, in the `vitals`
// section. The PUBLIC routes are a block of their own, `PUBLIC_SECTION`, scored signed out on six of
// the R predicates:
//
//   S1–S4, T1–T4     STATIC, `scripts/check-route-states.mjs`.
//   H1–H9            STATIC, `scripts/check-shared-surface.mjs`. All nine H rows. H3 was the
//                    last to get an instrument (#3797): this header used to say "there is no
//                    matcher and there cannot easily be one — a page that should have shown a
//                    status pill and showed a `<Badge>` has no negative form to grep for". Half
//                    of that stands — the ABSENCE is still not a grep, and the guard's header
//                    says so — but the drift has two shapes that ARE token shapes: the
//                    `.vx-status` class rebuilt by hand, and a second definition of the status
//                    vocabulary, an object keyed on the words `@repo/ui/status-badge` already
//                    maps. The `status_badge` rule reads both, and H3 is scored from it.
//   F1–F7            STATIC, `scripts/check-filter-standard.mjs` — #3796. Six matchers over the
//                    console's filter SURFACES, plus F7, whose verdict is the join between a
//                    route's closure and the builders
//                    `apps/console/tests/lib/queries/filter-standard-facets.test.ts` drives.
//   T5–T7, R1–R8,    LIVE. The Playwright `audit` and `audit-interaction` projects measure them
//   F8–F10           in CI; this file joins their committed records to the same route set.
//                    Fourteen predicates — #3634, plus R8 in #4277 and F8–F10 in #4278. Family F
//                    is therefore SPLIT: its static rows are scored here and its live rows are
//                    joined, and `buildView()` takes the static F ids as the rubric's F rows MINUS
//                    the ones `NOT_SCORED_STATICALLY` declares live — never "every F row".
//   B1–B5            LIVE, `e2e/audit/behaviour.spec.ts` (#6116) — what the user experiences while a
//                    route loads, in an organisation of the spec's own. Their debt is held PER ROUTE
//                    in `BEHAVIOUR_LEDGER`, not per predicate in `LIVE_DEBT`.
//
// NOTHING is left un-instrumented. The `kind: "none"` bucket, the table it renders and the
// partition check that refuses a predicate in no bucket all STAY: the next rubric row lands in
// that bucket with its owner, rendered `—` and never as a pass, until somebody builds its
// instrument — which is how H3 and F1–F7 were carried.
//
// What this file said about F1–F7 until #3796 was WRONG, and the correction is worth stating
// because it is the finding that unit started from: "nothing in the tree implements this family
// at all". The console has FIFTEEN filter surfaces on `createFilterStore`, a shared
// `useFilterUrlSync`, a shared `@repo/ui` bar vocabulary and a documented server half. The
// standard was implemented and UNMEASURED — which is a different thing, and reads identically
// from a report whose un-instrumented cell and its empty cell are the same dash.
//
// A report whose "nothing found" branch is indistinguishable from "nothing measured" is the
// dominant defect class in this repo, so the classification above is CHECKED rather than
// documented: `partitionPredicates()` raises unless every predicate the rubric defines is in
// exactly one of {scored statically, live, declared un-instrumented}, and unless every entry
// in the declared tables is a predicate the rubric actually defines. Add a row to the rubric and
// this file refuses to run until somebody says which of the three it is.
//
// ── THE RULE-ID → PREDICATE MAPPING, AND THE RULE THAT USED TO MAP TO NOTHING (#3798) ────────
//
// `check-shared-surface.mjs` names its rules after CLAUDE.md §6's table rows, not after the
// rubric: `format`, `page_title`, `section_header`, `type_scale`, `empty_state`, `stat_strip`,
// `layer_token`, `data_table`. Seven of those eight were an H row. `empty_state` was not — the
// rubric's H table had no empty-state row, because it files the empty state as **T5**, which it
// declares LIVE ("driven against an empty org, the rendered empty region resolves to
// `@repo/ui/empty`"). Its 18 occurrences were counted in the reconciliation and scored nowhere.
//
// #3798 asked for a decision, not a mechanical fix, and this is it: **the rubric gains H9** —
// "the empty state renders through `EmptyState`, statically" — and `empty_state` maps to it. The
// alternative was to fold the matcher into T5, and that is exactly what this file's reconciliation
// section refused to do: the static matcher asks "does this file hand-roll a centred empty
// region?" and T5 asks "against an empty org, what did the empty region resolve to?". They are two
// questions with two answers, and a page can fail either one while passing the other — it can
// import `EmptyState` and still render a blank region when the list is empty, and it can hand-roll
// a centred div that the audit's empty org never reaches. One predicate per question is the
// rubric's own structure, so the count moved 33 → 34 rather than one instrument being reported as
// another.
//
// `RULES_WITHOUT_A_PREDICATE` therefore stood EMPTY, and was kept rather than deleted precisely
// because it is the table a later matcher lands in. #4309 is that matcher: `ink_alpha` is in it
// today, and the paragraph above is the argument for why `empty_state` did NOT land there while
// `ink_alpha` does. The difference is what the two rules measure. `empty_state` asked a question
// the rubric simply had no row for, so the rubric gained one. `ink_alpha` asks a question the
// rubric already scores — CONTRAST, which is R5 — but asks it of a class string rather than of a
// rendered node: it fires whether or not the element ever paints, and R5 only ever sees what
// painted. Mapping it to R5 would score one predicate with two instruments that disagree by
// construction, and would make a route's R5 depend on whether its dead code was linted. A static
// hit is a WARNING that R5 will fail; it is not R5's verdict. The entry itself carries the same
// reasoning, and so does the scoreboard's table.
//
// `buildView()` still raises on a rule id that is in neither this table nor `RULE_PREDICATE`.
//
// ── HOW AN H FINDING BECOMES A ROUTE'S VERDICT ───────────────────────────────────────────────
//
// The shared-surface guard is per FILE. A route is a page file. The join is the page's own module
// closure: every `@/…` or relative import reachable from `page.tsx`, transitively.
//
// The LAYOUT CHAIN IS DELIBERATELY NOT IN IT, and the reason is measured. Adding the layouts
// pulls in `AppShell` → the sidebar → the org switcher → very nearly the whole console: every
// route's closure lands between 477 and 563 files and the H column stops discriminating between
// pages entirely. Page-only closures run from 1 to 383. The S family already measures the shell,
// which is the half a layout owns.
//
// The cost of that choice, stated rather than left for a reader to discover: a defect that lives
// ONLY in the shared chrome is in no route's H column. It is not invisible — the reconciliation
// counts it under "reachable only from the shared layout chain" and names every file — but it is
// not scored, because attributing the sidebar's drift to all 40 routes would say the console is
// 40 times worse than it is and would move all 40 numbers when one file is fixed.
//
// An occurrence is a defect unless a `reason:` entry in the allowlist covers it. A `lifts:` entry
// does NOT excuse it: `lifts:` is measured drift a named lane will remove, and RUBRIC.md says so
// for H8 in as many words — "a page scores FAIL on H8 today and the number can only shrink". The
// two ledgers being different things is CLAUDE.md §6's own rule; this is that rule, applied.
//
// ── THE STATIC H HALF EMITS NO N/A AT ALL ────────────────────────────────────────────────────
//
// The rubric declares content-derived N/A reasons for four H rows — `renders-no-table`,
// `renders-no-formatted-value`, `declares-no-z-index`, `renders-no-status`. A static matcher
// cannot produce any of them: "this page has no table" and "this page's table is correct" are the
// same observation, zero findings. Claiming the N/A would shrink the denominator on evidence that
// does not bear on it, which is precisely the escape RUBRIC.md's rule 2 exists to close.
//
// So the static H half emits PASS or FAIL and nothing else. A page with no table PASSES H4 — it
// does not hand-roll a table. That widens the denominator, which is the conservative direction: it
// can only lower a score, never raise one. The four redirect-only routes therefore pass every H
// row trivially, on a closure of one file that renders nothing; the totals row separates them out.
//
// ── WHY check-shared-surface.mjs IS READ THROUGH A CHILD PROCESS ─────────────────────────────
//
// That module has no entrypoint guard: importing it RUNS the whole guard at import time and can
// `process.exit(1)` before a single line of this file executes. `scripts/lib/console-routes.mjs`
// records the same obstacle in its own header. So it is imported in a child, with `process.argv`
// arranged so the module takes its `--self-test` branch — which returns normally instead of
// scanning — and the child then calls the exported `scan()` and `parseAllowlist()` itself and
// prints JSON after a sentinel.
//
// That shape is worth more than a workaround: it makes the shared-surface guard's own fixture
// suite a PRECONDITION of this report. Two instruments, two positive controls, both run before
// anything is scored — `positiveControl()` from `check-route-states.mjs` is called directly for
// the same reason.
//
// It is a shim, and it has an owner: **#3788 / PR #3794** adds that entrypoint guard. It was open
// and unmerged when this landed — `dev` was still at 5b48fbc4 — which is why the shim is here and
// not a plain `import`. The moment #3794 lands, `readSharedSurface()` collapses to
// `import { scan, parseAllowlist } from "…/check-shared-surface.mjs"` and everything else in this
// file stays as it is.
//
// The argv line is written so that landing #3794 changes nothing about CORRECTNESS in the
// meantime: with an entrypoint guard, `argv[1]` does not resolve to that module, so it runs
// NOTHING at import and the child still reaches the exported `scan()`. What is lost in that world
// is the self-test precondition, and the vacuity assertions below — which this file computes for
// itself out of `scan()`'s own census — are what still refuse a scan that read nothing. Neither
// control is load-bearing alone, which is the point of having both.
//
// `check()` is deliberately NOT the export used. It returns `{problems, census, perRule, allowed,
// entries, decisions, debt}` and no findings, so it cannot answer "which occurrence is in which
// file" — which is the entire join this report is built on. `scan()` and `parseAllowlist()` are
// exported both before and after #3794.
//
// ── THE LIVE HALF — THREE ARTIFACTS, THREE QUESTIONS, NEVER POOLED (#3634, #4277) ────────────
//
// The live predicates are measured by two Playwright projects, which write THREE files:
//
//   test-results/ui-audit.json              routes.spec.ts       T5, T6, R1–R7 · the run's owner,
//                                                                in a fresh EMPTY organisation
//   test-results/ui-audit-permissions.json  permissions.spec.ts  T7 · the `member` persona, in a
//                                                                SECOND organisation of its own
//   test-results/ui-audit-interaction.json  inert.spec.ts        R8 · the run's owner again, but
//                                           filters.spec.ts      F8–F10 · from the `audit-interaction`
//                                                                project, which ACTIVATES controls
//                                                                rather than reading rendered state
//
// The third file has TWO writers, and that is a merge on the run key, not a pool. `report.ts`'s
// `write()` merges only records carrying the same `runKey` — the run's org slug — and keys each on
// (route, predicate), and the two specs own disjoint predicates (R8 and F8–F10). What pooling cost
// the first time was one BUFFER shared across two questions; here each spec keeps its own
// `createReport()` and the file is the union of two disjoint answers about one organisation.
//
// THE THIRD SECTION WAS DECLARED BEFORE IT WAS MEASURED, and that temporary state ENDED in #4901.
// It was carried by `awaitingFirstImport` on the section below: R8's instrument landed in #4277 and
// F8–F10's in #4278, and the artifact exists only once the `audit-interaction` leg has run and
// somebody has imported it. The dishonest alternatives were both available and both refused —
// leaving the predicates out of the rubric would have shipped instruments scored by nothing (this
// file's own header calls that "implemented and UNMEASURED"), and hand-writing plausible records
// would have poisoned a ledger with numbers no run produced. So all 160 cells joined as NOT
// MEASURED carrying the marker's reason and the four predicates scored `null` rather than 1.
//
// WHAT THE MARKER COULD NOT DO IS MAKE ANYBODY IMPORT THE ARTIFACT, and that is the lesson #4901
// paid for. The leg ran in the release gate on every audit-touching PR for weeks, writing a
// complete `ui-audit-interaction.json` each time; the marker sat in this file saying so, correctly,
// in the both-directions form this repo asks for. Nothing was wrong and nothing was red. The board
// simply read 174 NOT MEASURED against 1029 PASS / 32 FAIL, and a score that leaves 160 cells out
// of its denominator is an answer to a smaller question than it looks like. The first import (run
// 35713083980 @ `c776a4d15`) resolved 141 of them and found seven FAILs. A declared gap still has
// to be CLOSED by somebody; declaring it is what keeps it visible, not what ends it.
//
// **They are joined, never pooled**, and `apps/console/e2e/audit/report.ts`'s header records what
// pooling them cost: both specs load into one process under `workers: 1`, and one module-level
// array meant `permissions.spec` recorded ~35 T7 verdicts which `routes.spec` then appended 360 of
// its own to, writing all 395 into `ui-audit.json` — the primary scoreboard silently gaining a T7
// column measured in a different organisation. `LIVE_SECTIONS` makes that failure structural here
// too: each section declares the predicates it may carry, the two lists must be disjoint and must
// together be the whole live set, and a record whose predicate is not its section's RAISES.
//
// **The records are COMMITTED, in `apps/console/ui-conformance-live.json`.** They have to be: a
// file that appears only after somebody ran Playwright locally would make the generated files
// disagree between two clean checkouts, which is the same objection this header raised before the
// live half existed. `--import-live=<dir>` produces it from a CI run's `ui-audit` artifact, and
// requires `--run=` and `--commit=` — a baseline nobody can cite the provenance of is not one.
//
// **THE IMPORT STRIPS EVERY RUN-DEPENDENT BYTE.** `generatedAt` is a wall clock; `url` carries the
// run's own org slug; `evidence` carries timestamps, `localhost` URLs, base-ui element ids and
// millisecond timings, every one of which changes on a re-run of an unchanged tree. What survives
// is `{route, predicate, verdict, reason?, detail?}`, where `detail` is a per-predicate summary
// built by `summariseLiveEvidence()` out of the parts that are properties of the PAGE rather than
// of the run — an axe rule id, a count of overlapping pairs, the widths a defect appears at. That
// function RAISES on an evidence shape it does not recognise, so a new one is loud rather than
// silently summarised as nothing.
//
// **A gap is NOT MEASURED, never N/A and never a pass.** `permissions.spec` drives only the
// org-only routes — 27 of 40 — so T7 has no record for the 13 parameterised ones. An N/A there
// would be a claim about the PAGE ("this predicate does not apply"), and RUBRIC.md's rule 2 says
// an N/A must be derivable from the route record. "The instrument did not reach this route" is a
// claim about the INSTRUMENT, which is exactly what #3854 built `NOT MEASURED` for. It renders as
// its own column and is never folded into N/A, and `score` stays PASS ÷ (PASS + FAIL) — a withheld
// predicate leaves the denominator and scores `null`, never 1.
//
// **Nothing may be suppressed.** R5, R6 and R7 declare NO N/A reason at all (RUBRIC.md:199,
// mirrored in `report.ts`), so an N/A on one of them is a parse error here, not a verdict. And a
// live predicate that FAILS must name the issue that owns the failure in `LIVE_DEBT` — checked in
// both directions, so a debt row that stops being true fails the build as loudly as a missing one.
//
// ── NO WALL CLOCK, AND NO UNCOMMITTED INPUT ──────────────────────────────────────────────────
//
// Two constraints inherited from `scripts/programme-rollup.mjs`, which learned both the hard way:
//
//   · nothing time-dependent may be rendered into a diff-gated region, or every PR is stale on
//     arrival. `--self-test` asserts the rendered text carries no date;
//   · the only inputs are COMMITTED files — the tree, the two ledgers, and now the imported live
//     records. `test-results/ui-audit*.json` is still never read by `--write` or by the bare
//     check; it is read once, explicitly, by `--import-live`.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
	fsIo as filterStandardIo,
	ownedSurfaces,
	positiveControl as filterStandardControl,
	scan as scanFilterStandard,
	scoreRoutes as scoreFilterRoutes,
} from "../../../scripts/check-filter-standard.mjs";
import { collectConsoleRoutes, stripCommentLines } from "../../../scripts/lib/console-routes.mjs";
import {
	NA_REASONS as ROUTE_STATE_NA_REASONS,
	PREDICATES as ROUTE_STATE_PREDICATES,
	positiveControl,
	runOver,
} from "../../../scripts/check-route-states.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(CONSOLE_DIR, "..", "..");

/**
 * The console app, repo-relative and posix-separated — the boundary the module closure can speak
 * about. A shared-surface finding outside it is reached through a bare `@repo/*` specifier that
 * `resolveSpecifier` deliberately does not follow, so no closure can say whether a page imports it.
 */
const CONSOLE_REL = "apps/console";

const RUBRIC = "apps/console/docs/ui-conformance/RUBRIC.md";
const SCOREBOARD = "apps/console/docs/ui-conformance/scoreboard.md";
const BASELINE_JSON = "apps/console/ui-conformance-baseline.json";
const LIVE_JSON = "apps/console/ui-conformance-live.json";
const LIVE_REPORT_TS = "apps/console/e2e/audit/report.ts";
const ALLOWLIST = "apps/console/shared-surface-allowlist.yaml";
const ROUTE_STATES_BASELINE = "apps/console/route-states-baseline.yaml";
const SHARED_SURFACE = "scripts/check-shared-surface.mjs";
/** Named here only for the source table the scoreboard renders; the join itself is F7's own. */
const F7_TEST_PATH = "apps/console/tests/lib/queries/filter-standard-facets.test.ts";
/** Read ONLY by `--self-test`, to catch `CL_GAP_PX` drifting away from the token it names. */
const BRAND_TOKENS = "packages/brand/src/tokens.css";

const BEGIN = "<!-- BEGIN GENERATED: audit-report · tree-derived · DO NOT EDIT BELOW -->";
const END = "<!-- END GENERATED: audit-report -->";

/**
 * The joiner for this file's own composite map keys (`rule` + `file`). Written as an escape rather
 * than as a literal, because a raw NUL byte in a source file makes `rg` and `grep -r` report
 * "binary file matches" and print nothing — `check-shared-surface.mjs` carries that incident in its
 * own self-test.
 */
const KEY = "\u0000";

/** Any control character, for splitting a separator another module owns and does not export. */
const CONTROL_CHAR = /[\u0000-\u001f]/;

/** The rubric's five families, in the order it declares them. */
export const FAMILIES = /** @type {const} */ ({
	S: "shell & width",
	T: "states",
	H: "shared surface",
	F: "filter standard",
	R: "rendered integrity",
	B: "behaviour",
});

/**
 * `check-shared-surface.mjs`'s rule ids → the RUBRIC.md predicate each one measures.
 *
 * Written out rather than inferred, because the two vocabularies genuinely differ: the guard is
 * named after CLAUDE.md §6's table rows and the rubric after its own families, and the H table
 * lists them in the order H1, H2, H8, H3…H7. `--self-test` pins every pair.
 */
export const RULE_PREDICATE = /** @type {const} */ ({
	page_title: "H1",
	section_header: "H2",
	status_badge: "H3",
	data_table: "H4",
	format: "H5",
	stat_strip: "H6",
	layer_token: "H7",
	type_scale: "H8",
	empty_state: "H9",
});

/**
 * The guard rules that map to NO rubric predicate, each with the reason and the issue that owns
 * it. A rule id observed in the tree that is in neither this table nor `RULE_PREDICATE` RAISES —
 * a matcher whose findings fall out of the report must not be able to do so quietly.
 *
 * It stood EMPTY between #3798 and #4309, and was kept rather than deleted for exactly the case it
 * now holds. `empty_state` was its only earlier entry; #3798 gave the rubric its H9 row and the
 * mapping above absorbed it. A matcher that measures something the rubric has no row for — or
 * measures a row's subject in a way that is not that row's verdict — lands here, with its owning
 * issue, rather than falling silently out of the reconciliation.
 */
export const RULES_WITHOUT_A_PREDICATE = /** @type {const} */ ({
	// The ink-alpha rule (#4309) is the first entry this table has had since #3798 emptied it, and
	// it is here rather than mapped to R5 for a reason worth stating: it measures the SAME thing R5
	// does — contrast — but statically and preventively, while R5 is a live axe measurement of what
	// a browser actually painted. Mapping it to R5 would score one predicate with two instruments
	// that disagree by construction: this rule fires on a class string whether or not the element
	// renders, and R5 only ever sees what rendered. A static hit here is a WARNING that R5 will
	// fail; it is not R5's verdict.
	ink_alpha: {
		owner: "#4309",
		why: "a static, preventive guard for the contrast R5 measures live — a class-string finding is not a rendered verdict, and scoring one predicate with both would make a route's R5 depend on whether its dead code was linted",
	},
});

/**
 * Every rubric predicate the STATIC half of this file does not score, and where its verdict comes
 * from instead. Checked against the rubric in both directions by `partitionPredicates()`.
 *
 * `kind: "live"` — measured by the Playwright `audit` project and joined in from
 *                  `apps/console/ui-conformance-live.json`. `section` names which of the two
 *                  artifacts carries it; see `LIVE_SECTIONS`.
 * `kind: "none"` — nothing measures this predicate anywhere, today. `owner` is the issue that
 *                  will build the instrument. EMPTY since #3797 gave H3 the `status_badge` rule,
 *                  and kept: it is the bucket a new rubric row lands in, rendered `—` with its
 *                  owner rather than falling out of the report or reading as a pass.
 */
export const NOT_SCORED_STATICALLY = /** @type {const} */ ({
	T5: { kind: "live", section: "routes", why: "the empty state as RENDERED, against a seeded empty org." },
	T6: { kind: "live", section: "routes", why: "the error state as RENDERED, under fault injection." },
	T7: { kind: "live", section: "permissions", why: "permission-denied as RENDERED, as the `member` persona, in an organisation of its own." },
	R1: { kind: "live", section: "routes", why: "horizontal overflow at four viewport widths." },
	R2: { kind: "live", section: "routes", why: "overlay stacking, by hit-testing — a class name is a rendering of the intent, not the stacking." },
	R3: { kind: "live", section: "routes", why: "exactly one scroll container, and it is the shell's." },
	R4: { kind: "live", section: "routes", why: "no two interactive elements overlap." },
	R5: { kind: "live", section: "routes", why: "axe, at wcag2a/wcag2aa." },
	R6: { kind: "live", section: "routes", why: "console errors and failed requests." },
	R7: { kind: "live", section: "routes", why: "interactive within the route's budget." },
	// R9 and R11 (#9379, the product exercise's PX-L1). Their own section and artifact, because they are
	// measured by their own spec (`e2e/audit/vitals.spec.ts`) — ten-plus loads a route, too many to ride
	// inside a `routes.spec.ts` test's budget — in the same organisation, after the same seeding.
	R9: { kind: "live", section: "vitals", why: "lab Web Vitals at 4x CPU, both themes, median of three loads: LCP within the route class's `lab-lcp-*` ceiling in `apps/console/perf-budgets.yaml`." },
	R11: { kind: "live", section: "vitals", why: "four shots a route — light and dark at 1280 and 768 — each within 0.2% of its committed baseline under `e2e/audit/__screenshots__/`." },
	// R10 is measured, per route, from the BUILD — not from a browser and not from the tree this report
	// reads. `scripts/bundle-budget.mjs` sums each route's first-load JS (gzip) out of Next's
	// `.next/diagnostics/route-bundle-stats.json` on every console PR (ci.yml, ts-build). This report
	// reads committed files only, so it carries no per-route R10 verdict, and says where the verdict is
	// instead of rendering the row as un-instrumented.
	R10: { kind: "build", owner: "apps/console/scripts/bundle-budget.mjs (ci.yml · ts-build)", why: "first-load JS per route, gzip, within its class's `bundle-first-load-*` ceiling in `apps/console/perf-budgets.yaml`." },
	F8: { kind: "live", section: "interaction", why: "the URL round-trip, DRIVEN: a facet applied reaches the URL, survives a reload, and Reset clears it — only a browser knows the hydration order." },
	F9: { kind: "live", section: "interaction", why: "facet counts that do not move under a filter — F7's unfiltered facet pass, observed end to end on the rendered bar." },
	F10: { kind: "live", section: "interaction", why: "a debounce you can count requests against, and a nonsense search that lands in the shared empty state." },
	R8: { kind: "live", section: "interaction", why: "every enabled control, ACTIVATED — a rendered control is not a working one, and only a click knows." },
	// Family B (#6116, ADR 0005) — what the user experiences while a route loads. Measured in an
	// organisation of the spec's own, SEEDED, because an answered empty state is the one render a
	// held-or-failed comparison cannot read (see `e2e/audit/behaviour.ts`).
	B1: { kind: "live", section: "behaviour", why: "no client data fetch before first paint — with every read HELD, the region already renders what it renders answered." },
	B2: { kind: "live", section: "behaviour", why: "the route's own skeleton, painted by a soft navigation whose data is held, against the page it becomes." },
	B3: { kind: "live", section: "behaviour", why: "no empty copy while every read is held that the answered render does not show." },
	B4: { kind: "live", section: "behaviour", why: "every read answered 500 — cold, and on the stale refetch a prefetched region makes later — never a skeleton, empty copy or silent loss." },
	B5: { kind: "live", section: "behaviour", why: "each of the page's own reads failed ALONE; none may blank every region." },
	// B6 is the bus's predicate. Its static half is `scripts/check-no-polling.mjs` and its live half
	// ("a change made elsewhere appears without reload") needs the stream #6115 builds; neither is on
	// dev, so it is declared here rather than left out of the report.
	B6: { kind: "none", owner: "#6115", why: "live by default — a change made elsewhere appears without reload, and no data poll remains; the instrument is the real-time bus and `check:no-polling`." },
});

// ── the live half: two artifacts, two personas, two organisations ────────────────────────────

/**
 * The two files the Playwright `audit` project writes, and the predicates each one may carry.
 *
 * The split is not a detail of how the specs happen to be organised — it is the correctness
 * property. `apps/console/e2e/audit/report.ts` records what pooling them cost: `permissions.spec`
 * measures the `member` persona in an organisation of its OWN, and its records once ended up in
 * `ui-audit.json` alongside `routes.spec`'s, giving the primary scoreboard a T7 column measured in
 * a different org and reporting every T7 verdict twice.
 *
 * So the `predicates` lists are CHECKED, by `livePredicateSections()`: they must be disjoint, and
 * together they must be exactly the live set `NOT_SCORED_STATICALLY` declares. A record whose
 * predicate is not its section's raises at parse time.
 */
export const LIVE_SECTIONS = /** @type {const} */ ({
	routes: {
		artifact: "test-results/ui-audit.json",
		spec: "apps/console/e2e/audit/routes.spec.ts",
		persona: "the run's own owner",
		org: "a fresh, empty organisation created for the run",
		covers: "every route the manifest names",
	},
	permissions: {
		artifact: "test-results/ui-audit-permissions.json",
		spec: "apps/console/e2e/audit/permissions.spec.ts",
		persona: "the `member` persona, compared against the owner of the same org",
		org: "a SECOND organisation, created by that spec and never touched by the primary run",
		covers: "only the org-only routes; the parameterised ones need a project the persona cannot be given",
	},
	interaction: {
		artifact: "test-results/ui-audit-interaction.json",
		spec: "apps/console/e2e/audit/inert.spec.ts + apps/console/e2e/audit/filters.spec.ts",
		persona: "the run's own owner, in the `audit-interaction` project — which ACTIVATES controls and never presses a confirm",
		org: "a fresh, empty organisation created for the run",
		covers: "every route the manifest names, plus the shell chrome once under `/[org]`; only what the empty org RENDERS",
		// ── THE MARKER IS GONE, AND THAT IS THE MEASUREMENT (#4901) ───────────────────────
		// It read `awaitingFirstImport: { since: "#4277", … }` from #4277 until run 35713083980
		// @ `c776a4d15` imported 160 interaction records — 40 routes × F8/F9/F10/R8, the section's
		// whole key set. `parseLive()` raises the moment a marked section carries a record, so the
		// marker had to go in the SAME commit as the import; that check is why this comment is a
		// history note rather than a live exception.
		//
		// What it was hiding is worth keeping in view, because the number moved a long way: while
		// it was set, `runs.interaction.records` was legally EMPTY and all 160 cells joined as NOT
		// MEASURED carrying one instrument-level reason. That is 160 of the 174 withheld cells this
		// file used to report, and none of them was a claim about a PAGE. Now 141 carry a real
		// verdict and 19 stay withheld — each with a reason the RUN produced, not this table.
	},
	behaviour: {
		artifact: "test-results/ui-audit-behaviour.json",
		spec: "apps/console/e2e/audit/behaviour.spec.ts",
		persona: "the owner of an organisation the spec signs up itself",
		org: "a THIRD organisation, on the default plan, seeded with two rows in every list `seedFilterFixtures` reaches",
		covers: "every route the manifest names",
		// Imported in the same PR that built it (#6116): run 39438241593 @ `ce9a5fdaf`, the first run
		// on which the jobs slice passed all five. The marker it carried until then is gone with the
		// import, which `parseLive()` enforces.
	},
	vitals: {
		artifact: "test-results/ui-audit-vitals.json",
		spec: "apps/console/e2e/audit/vitals.spec.ts",
		persona: "the run's own owner",
		org: "the `routes` section's organisation, after its seeding step",
		covers: "every route the manifest names",
		// PENDING, and declared rather than hidden (#9379): the spec lands with this unit, and its leg
		// runs only in the release gate. Until a run is imported, every R9/R11 cell joins as NOT
		// MEASURED carrying this reason, and the section may be absent from the committed file. The
		// import that brings its first records deletes this marker in the same commit — `parseLive()`
		// refuses the file otherwise.
		awaitingFirstImport: {
			since: "#9379",
			why: "R9 and R11 landed with vitals.spec.ts, which runs in the release gate's `audit` leg; no run of it has been imported yet",
		},
	},
});

/**
 * THE PUBLIC SURFACE (#9379) — the routes OUTSIDE the private group, measured SIGNED OUT.
 *
 * Not a `LIVE_SECTIONS` entry, on purpose. A live section owns its predicates for the PRIVATE route set:
 * `livePredicateSections()` maps each predicate to exactly one section, and that one-owner rule is what
 * stops two personas being pooled. The public pass scores R1, R5, R6, R7, R9 and R11 — predicates the
 * `routes` and `vitals` sections already own — over a DIFFERENT route set, with no persona and no
 * organisation at all. Folding it in would either break the one-owner rule or put signed-out verdicts in
 * a signed-in column. So it is its own block: its own artifact, its own route set (`console-routes.mjs
 * --scope public`), its own join and its own table, and its failures answer to `LIVE_DEBT` like any.
 *
 * The S/T/H/F/B families are not asked of a public page here, and that is a statement about this report,
 * not a set of N/A verdicts: no cell is invented for them.
 */
export const PUBLIC_SECTION = /** @type {const} */ ({
	artifact: "test-results/ui-audit-public.json",
	spec: "apps/console/e2e/audit/public.spec.ts",
	persona: "nobody — a browser with no session",
	org: "none",
	covers: "every route `scripts/lib/console-routes.mjs --scope public` names",
	predicates: ["R1", "R5", "R6", "R7", "R9", "R11"],
	awaitingFirstImport: {
		since: "#9379",
		why: "the signed-out pass landed with public.spec.ts, which runs in the release gate's `audit` leg; no run of it has been imported yet",
	},
});

/**
 * The N/A reasons each live predicate declares, mirrored from `apps/console/e2e/audit/report.ts`.
 *
 * A DECISION MUST MIRROR ITS EMITTER. This table is the reader's half of the recorder's rule, and
 * a hand-written copy of somebody else's list is exactly the thing that stops matching silently —
 * so `--self-test` parses `report.ts`'s own `NA_REASONS` out of the file and asserts the two are
 * identical, key for key and reason for reason.
 *
 * The three empty lists are the point of the table. R5, R6 and R7 are "never N/A" in RUBRIC.md,
 * which means an N/A on one of them is a PARSE ERROR here rather than a verdict: the rubric's whole
 * warning is that escaping a predicate makes a page's score go up with nothing red anywhere.
 */
export const LIVE_NA_REASONS = /** @type {const} */ ({
	R1: ["redirect-only"],
	R2: ["opens-no-overlay"],
	R3: ["redirect-only"],
	R4: ["redirect-only"],
	R5: [],
	R6: [],
	R7: [],
	R8: ["redirect-only", "no-enabled-controls"],
	R9: [],
	R11: ["redirect-only"],
	T5: ["no-empty-state"],
	T6: ["redirect-only"],
	T7: ["no-restricted-surface"],
	F8: ["not-a-list-page"],
	F9: ["not-a-list-page"],
	F10: ["not-a-list-page", "no-search-field"],
	B1: ["redirect-only"],
	B2: ["redirect-only", "no-loading-boundary"],
	B3: ["redirect-only"],
	B4: ["redirect-only"],
	B5: ["redirect-only"],
});

/**
 * Every live predicate that FAILS somewhere, and the issue that owns the failure.
 *
 * RUBRIC.md's bargain for the live half is that nothing gets suppressed: what still fails when the
 * baseline lands becomes recorded debt naming its owner. `buildView()` checks this table in BOTH
 * directions — a live predicate with a FAIL and no row here raises, and a row here for a predicate
 * that no longer fails raises too. The second direction is the one that matters over time: a debt
 * ledger nobody is forced to shrink is a ledger that stops being true.
 *
 * IT WAS EMPTY, AND EMPTY WAS A MEASUREMENT of the two sections that had been imported — never of
 * the third. Run 34851361970 @ `e48ff5213` measured all 387 `routes` + `permissions` records with
 * ZERO failures, and the four rows that used to live here (R3 #3885 · R4, R5, R6 #3805) were
 * deleted in the same commit as the import that cleared them, which is what the second direction
 * of the check forces. What the empty table could not say anything about was F8/F9/F10 and R8: the
 * `interaction` section carried no records at all, so their 160 cells were NOT MEASURED and a
 * predicate that is never measured cannot FAIL, cannot earn a row here, and reads exactly like one
 * that passes everywhere (#4901).
 *
 * THE FIRST `audit-interaction` IMPORT FILLED IT AGAIN — run 35713083980 @ `c776a4d15`, dev, all
 * seven release-gate legs green. 160 interaction records over the same 40 routes: 141 verdicts,
 * 19 still withheld with a per-run reason, and SEVEN FAILs on five routes. #4939 owns all three
 * rows; the per-route evidence is in that issue, summarised here only far enough to say what each
 * predicate is red ABOUT.
 *
 * The evidence that this import is a measurement and not a recount is the other two sections: they
 * came from a DIFFERENT run at a DIFFERENT commit and reproduced 387 verdicts key-for-key, nothing
 * added and nothing dropped. A withheld measurement would have arrived as `NOT MEASURED`, which is
 * never a pass, rather than as silence.
 *
 * THE SECOND IMPORT — run 35851828028 @ `6bcf7425b`, the `audit` and `audit-interaction` legs of
 * ONE run, so all three sections share one `source`. All seven cells #4939 named now PASS, and
 * F10 fails nowhere, so its row is gone. The `routes` and `permissions` sections reproduced all
 * 387 verdicts key-for-key again. Three NEW FAILs arrived, and none of them is one of the seven.
 * The F8 and R8 rows below now describe those three and nothing else. Each of the three
 * reversed verdict between runs on UNCHANGED code (see each row), so each row records a timing
 * question the instrument cannot yet settle, not a proven product defect. They moved to #4980,
 * which fixed both halves (the routes prefetch a filtered link's list and mark it `aria-busy`;
 * `settle()` refuses a busy read; the roles rail says `aria-current`; R8 reads a control already in
 * the state it selects as `already-current`). The rows stay, owned by #4980, until an imported run
 * proves the cells — the import that clears them deletes them in the same commit.
 *
 * THE THIRD IMPORT — run 35867789835 @ `d69e62699`, `audit` + `audit-interaction` of ONE run
 * again, on #4980's branch. The `routes` and `permissions` sections reproduced all 387 verdicts
 * key-for-key. All three #4980 cells are proven: F8 PASSES on `~/alerts` and `~/runners`, which
 * leaves F8 failing nowhere, so its row is gone. `owner39` on `~/settings/roles` PASSES. R8's N/A
 * `no-enabled-controls` fell from 9 routes to 1 (`/cli/login`), because the enumeration now waits
 * for the page instead of reading its skeleton. The seven R8 FAILs below are what those newly
 * measured pages show, and what a settled page no longer hides. None of them is a #4980 cell.
 *
 * THE FOURTH IMPORT — run 35872640708 @ `b417c13e1`, `audit` + `audit-interaction` of ONE run, the
 * second on #4980's branch. `routes` and `permissions` reproduced all 387 verdicts key-for-key again,
 * and all three #4980 cells PASSED a second time (F8 `~/alerts`, F8 `~/runners`, R8
 * `~/settings/roles`), which is the issue's stability condition. The three pick-one buttons
 * `6c70a6b62` excuses now PASS (`/[org]`, `~/usage`, `[project]/usage`), so the R8 row below names
 * only the four routes still red, and moves to #4996. One NEW F8 FAIL arrived on
 * `~/settings/members`, a cell that PASSED in the third import on an unchanged table: the #4980
 * class on a page #4980 did not touch, so it gets its own row and its own issue (#4999).
 * `[project]/jobs` F8/F9 read NOT MEASURED (the list rendered 0 rows), a withheld measurement that
 * never scores as a pass.
 *
 * THE FIFTH IMPORT — run 35896826914 @ `633ca6efa`, `audit` + `audit-interaction` of ONE run, on
 * #4996's branch. `routes` and `permissions` reproduced all 387 verdicts key-for-key. R8 PASSES on
 * all four routes the row named: `Fit view`, the three `Link` buttons, `Transfer` now render disabled
 * with a reason, `Design with the agent` counts its sonner toast. R8 fails nowhere, so its row is
 * gone. F8 on `~/settings/members` FAILED again, on the reload half only (#4999).
 *
 * THE SIXTH IMPORT — run 39438241593 @ `ce9a5fdaf`, all four sections of ONE run, on #6116's branch
 * (the first to carry family B). F8 on `~/settings/members` PASSED, so its row (#4999) is gone; that
 * cell has reversed verdict between runs before on an unchanged table, so a later import may need
 * the row back. Family B's debt is NOT here: it is per route, in `BEHAVIOUR_LEDGER` below.
 *
 * Do NOT read a row here as permanent, and do not read the table's size as the console's health.
 * The next import can empty it or refill it, and a FAIL with no row here still raises.
 */
export const LIVE_DEBT = /** @type {const} */ ({
	// THE EIGHTH IMPORT (family B's fifth, see BEHAVIOUR_LEDGER) — run 40822681524 @ `440e6dd66` (dev after #6333, #6339, #6341 and #6340). The
	// T5 row the seventh import added (#6119, the canvas's hand-rolled empty region) is gone: T5 fails
	// nowhere. The table is empty, and a FAIL with no row here still raises.
});


/**
 * Family B's debt, held PER ROUTE (#6116) — CLAUDE.md §6's two-ledger rule, applied to a live family.
 *
 * `LIVE_DEBT` above is per PREDICATE, and that grain is too coarse for B: every page lane in epic
 * #6112 fixes B1–B5 on its own routes, so "B1 fails, owned by …" would name one owner for twenty
 * pages and could never shrink one lane at a time. So a B FAIL is held to a (route, predicate) row,
 * and the row is one of exactly two kinds:
 *
 *   `lifts: "#n"`   MEASURED DEBT. The named issue's lane removes it, and deletes the row in the same
 *                   commit as the import that shows the cell passing.
 *   `reason: "…"`   A DECISION — this route is built this way on purpose and will keep failing.
 *                   Never "not yet": a reason that means "we haven't got to it" is what the split
 *                   exists to prevent.
 *
 * Checked in BOTH directions by `behaviourLedgerProblems()`: a B FAIL with no row raises, and so does
 * a row whose cell no longer FAILS — a debt ledger nobody is forced to shrink stops being true. An
 * entry naming a cell that is NOT MEASURED is stale too: the ledger records findings, not gaps.
 *
 * WHAT THE CHECK DOES NOT DO, stated: it does not ask GitHub whether a `lifts:` issue is still OPEN.
 * This generator runs offline by contract — the bare check gates every console PR and the only inputs
 * are committed files (see the header) — so a network read here would make a report a function of the
 * day it ran. A row whose issue has CLOSED with the cell still failing therefore reads as owned until
 * the next import; `scripts/claim-work.sh` and the board are where a closed-but-unfixed lane surfaces.
 *
 * @type {Readonly<Record<string, Readonly<Record<string, {lifts?: string, reason?: string}>>>>}
 */
export const BEHAVIOUR_LEDGER = {
	// SIXTH IMPORT — run 41638462487 @ `8ba282454`, dev after the #6347–#6355 wave (#6359 #6360 #6362
	// #6364 #6372 #6374 #6376 #6381 #6384 #6390) and #6388 (#6378: B1 withholds an empty region, not the
	// route around it). All 14 of the fifth import's rows are gone: no family-B cell FAILS on this run.
	// Thirteen now PASS; `/[org]/[project]/architecture` B1 reads NOT MEASURED `answered-empty` (the
	// seeded project's canvas is its own unregioned empty state), explained at import time (#6395's PR).
	// The ledger is empty, not retired: the next B FAIL needs a row here, `lifts:` naming an open issue.
};

/** Family B's predicate ids — the ones `BEHAVIOUR_LEDGER` owns instead of `LIVE_DEBT`. */
const LEDGERED = new Set(["B1", "B2", "B3", "B4", "B5"]);

/**
 * Every way the family-B ledger disagrees with the verdicts, in both directions.
 *
 * @param {{route: string, predicate: string, verdict: string}[]} verdicts
 * @param {typeof BEHAVIOUR_LEDGER} [ledger]  injectable so `--self-test` drives both directions
 * @returns {string[]}
 */
export function behaviourLedgerProblems(verdicts, ledger = BEHAVIOUR_LEDGER) {
	/** @type {string[]} */
	const problems = [];
	const fails = new Set(verdicts.filter((v) => LEDGERED.has(v.predicate) && v.verdict === "FAIL").map((v) => `${v.route}${KEY}${v.predicate}`));
	for (const key of [...fails].sort()) {
		const [route, id] = key.split(KEY);
		if (ledger[route]?.[id] === undefined) {
			problems.push(
				`${id} FAILS on \`${route}\` and BEHAVIOUR_LEDGER has no row for it. Add \`lifts: "#<issue>"\` naming the lane ` +
					`that fixes it, or \`reason:\` if the route is built this way on purpose.`,
			);
		}
	}
	for (const [route, rows] of Object.entries(ledger)) {
		for (const [id, row] of Object.entries(rows)) {
			if (!LEDGERED.has(id)) {
				problems.push(`BEHAVIOUR_LEDGER names ${id} on \`${route}\`; it holds family B only (${[...LEDGERED].join(", ")}).`);
				continue;
			}
			const hasLift = typeof row.lifts === "string";
			const hasReason = typeof row.reason === "string";
			if (hasLift === hasReason) problems.push(`BEHAVIOUR_LEDGER ${id} on \`${route}\` must carry exactly one of \`lifts\` or \`reason\`.`);
			if (hasLift && !/^#\d+$/.test(row.lifts ?? "")) problems.push(`BEHAVIOUR_LEDGER ${id} on \`${route}\`: \`lifts\` must name an issue as \`#<n>\`, got ${JSON.stringify(row.lifts)}.`);
			if (hasReason && !(row.reason ?? "").trim()) problems.push(`BEHAVIOUR_LEDGER ${id} on \`${route}\`: an empty \`reason\` records no decision.`);
			if (!fails.has(`${route}${KEY}${id}`)) {
				problems.push(
					`BEHAVIOUR_LEDGER has a row for ${id} on \`${route}\` and that cell no longer FAILS. Delete the row in the same ` +
						`commit as the import that shows it — a debt ledger nobody is forced to shrink stops being true.`,
				);
			}
		}
	}
	return problems;
}

/**
 * Which section owns which live predicate, checked in both directions.
 *
 * @returns {Map<string, string>} predicate id → section key
 */
export function livePredicateSections(notScored = NOT_SCORED_STATICALLY, sections = LIVE_SECTIONS) {
	/** @type {Map<string, string>} */
	const owned = new Map();
	/** @type {string[]} */
	const problems = [];
	for (const [id, meta] of Object.entries(notScored)) {
		if (meta.kind !== "live") continue;
		if (!(meta.section in sections)) {
			problems.push(`${id} declares section \`${meta.section}\`, which LIVE_SECTIONS does not define.`);
			continue;
		}
		owned.set(id, meta.section);
	}
	if (owned.size === 0) {
		problems.push("no predicate is declared live at all — the live half would score nothing and say nothing.");
	}
	for (const key of Object.keys(sections)) {
		if ([...owned.values()].includes(key)) continue;
		problems.push(
			`the \`${key}\` section (${sections[key].artifact}) owns NO predicate. An artifact nothing ` +
				`reads is an artifact whose absence looks exactly like a clean run.`,
		);
	}
	if (problems.length > 0) throw new Error(`the live section map is broken:\n  - ${problems.join("\n  - ")}`);
	return owned;
}

/** Any ISO date, any clock time, any absolute URL — the shapes that must never reach a detail. */
const RUN_DEPENDENT = /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}|https?:\/\//;

/**
 * `--cl-gap` — the distance `.vx-clamp` draws its four corner marks OUTSIDE its own box
 * (`packages/brand/src/tokens.css`: `--cl-gap: 4px`, `2px` under `.vx-clamp--tight`, painted at
 * `inset: calc(-1 * var(--cl-gap))`). A scroll container measures that decoration as content, so a
 * clamped child flush against the container's block end contributes `--cl-gap` of phantom vertical
 * scroll — a scrollable region with nothing in it, which R3 then reports as a foreign scroll
 * container for a reason that has nothing to do with the page's own layout (#3934).
 *
 * **HARDCODED, NOT READ FROM `tokens.css`, and the drift is guarded elsewhere.**
 * `summariseLiveEvidence` is a pure function of one record's evidence — it is called inside
 * `--import-live`, and its self-tests are hand-built shapes. Giving it a filesystem read of a
 * package it does not otherwise know would put repo layout on the import path and couple it to
 * whichever branch happens to own `tokens.css` at the time. The cost of a hardcode is silent
 * drift, so `--self-test` reads the real file and fails if either number moves: loud, and off the
 * import path entirely.
 *
 * **The ±1 is the recorder's own tolerance, not a threshold picked to fit.**
 * `e2e/audit/predicates.ts` counts an element as scrolling only at `scrollHeight > clientHeight + 1`,
 * and the two instances #3885 measured came in at 4px for a 4px gap and 3px for a 2px one. A
 * distance inside this band is therefore the clamp's SIGNATURE and is reported as such — not as a
 * proof, and never as a licence to ignore the overflow. #3930 rejected a pixel threshold that
 * excuses small overflows, and this is the opposite move: name the cause, keep the FAIL.
 */
const CL_GAP_PX = /** @type {const} */ ({ base: 4, tight: 2, tolerance: 1 });

/**
 * One line of diagnosis for a FAILing live verdict, out of the parts of its evidence that are
 * properties of the PAGE rather than of the run.
 *
 * The evidence a Playwright record carries is mostly run-dependent: `at` timestamps, `localhost`
 * URLs, base-ui's generated element ids (`base-ui-_r_2_`), and millisecond timings that differ on
 * every runner. Committing any of it would make the generated files churn on a re-run of an
 * unchanged tree, which is the same objection that keeps a wall clock out of the diff-gated region.
 *
 * THE COUNTS ARE OF WHAT THE RECORDER KEPT, not of what it saw: `routes.spec.ts` caps R4's
 * evidence at 8 pairs and R6's at 10 signals, and `predicates.ts` caps T5's hand-rolled regions at
 * 4. A count at one of those numbers is a floor. R6 says so in as many words because it is the one
 * that reaches its cap on a real route today.
 *
 * So each shape gets an explicit summary, and **an unrecognised shape RAISES**. The alternative —
 * falling back to "see the artifact" — is the failure mode this repo names most often: a new
 * evidence shape would summarise as nothing and read exactly like a page with no diagnosis to give.
 *
 * @param {string} predicate
 * @param {unknown} evidence
 * @returns {string}
 */
/**
 * R5's colour diagnosis — the half of the record #4099 exists to restore.
 *
 * `e2e/helpers/a11y.ts` groups a violation's nodes by their axe check data and keeps up to
 * `A11Y_GROUP_CAP` of those groups, so `color-contrast` arrives here carrying `fgColor`, `bgColor`,
 * `contrastRatio` and `expectedContrastRatio`. This renders them, because "color-contrast (serious)
 * ×9" is a fact about the page that names nothing a person could act on, and every tokens.css change
 * aimed at R5 was a guess for as long as that was the whole record.
 *
 * IT REFUSES TWO WAYS, and both are the same rule this file states elsewhere — a summary that
 * re-derives nothing must refuse rather than render a confident blank:
 *
 *   - a violation with no `groups` array at all: the recorder has been re-narrowed, and the ONE
 *     thing this issue closed has been reopened somewhere upstream;
 *   - a `color-contrast` violation whose groups yield no colour pair: it was measured, and the
 *     measurement was withheld. That reads identically to a page with nothing to say, which is the
 *     failure class the repo names most often.
 *
 * A non-contrast rule legitimately carries no colour pair and renders its count alone.
 *
 * @param {Record<string, unknown>} v one violation row
 * @returns {string} a bracketed diagnosis, or "" when the rule has no colour to name
 */
function r5Diagnosis(v) {
	const groups = v.groups;
	if (!Array.isArray(groups)) {
		throw new Error(
			`R5: violation \`${String(v.id)}\` carries no \`groups\` array, so no node's check data ` +
				"reached this summary. e2e/helpers/a11y.ts has been re-narrowed and #4099 is reopen: a " +
				"contrast FAIL would once again name a count and nothing actionable.",
		);
	}
	/** @type {string[]} */
	const pairs = [];
	for (const group of groups) {
		for (const check of Array.isArray(group?.checks) ? group.checks : []) {
			const d = check?.data;
			if (check?.id !== "color-contrast" || typeof d !== "object" || d === null) continue;
			const fg = "fgColor" in d ? String(d.fgColor) : "";
			const bg = "bgColor" in d ? String(d.bgColor) : "";
			const got = "contrastRatio" in d ? Number(d.contrastRatio) : Number.NaN;
			const want = "expectedContrastRatio" in d ? String(d.expectedContrastRatio) : "";
			if (!fg || !bg || !Number.isFinite(got)) continue;
			// `expectedContrastRatio` is already a string like "4.5:1"; the measured one is a number.
			const line = `${fg} on ${bg} — ${got.toFixed(2)}:1${want ? `, wants ${want}` : ""}`;
			if (!pairs.includes(line)) pairs.push(line);
		}
	}
	if (v.id === "color-contrast" && pairs.length === 0) {
		throw new Error(
			"R5: a `color-contrast` FAIL whose evidence names no colour pair. It was measured and the " +
				"measurement was withheld — which is what #4099 was filed for. Expected `fgColor`, " +
				"`bgColor` and `contrastRatio` on a `color-contrast` check under one of the node groups.",
		);
	}
	// The cap is reported wherever it BIT, and a MISSING count is refused rather than coerced.
	// `Number(undefined) || 0` would read "the producer stopped telling us" as "nothing was
	// withheld" — the same substitution of silence for a measurement that this whole unit is about.
	if (typeof v.omittedNodes !== "number" || !Number.isFinite(v.omittedNodes)) {
		throw new Error(
			`R5: violation \`${String(v.id)}\` carries no numeric \`omittedNodes\`, so how much the ` +
				"group cap withheld is unknown. An absent count is not a count of zero.",
		);
	}
	const omitted = v.omittedNodes;
	const tail = omitted > 0 ? `, +${omitted} node(s) beyond the group cap` : "";
	if (pairs.length === 0) return tail ? ` [${tail.slice(2)}]` : "";
	return ` [${pairs.join("; ")}${tail}]`;
}

/**
 * The paints an R5 record was measured in, rendered so a reader can tell a two-theme verdict from a
 * one-theme one.
 *
 * REFUSED rather than coerced when absent. An R5 record with no `themes` came from an instrument
 * that did not report them, and rendering that as "the themes were fine" is the same substitution
 * of silence for a measurement that `nonEmpty` and `r5Diagnosis` above already refuse.
 *
 * @param {unknown} themes one record's `evidence.themes`
 * @param {string} predicate named in the error
 * @returns {string} e.g. `themes dark, light` or `themes dark DID NOT APPLY, light`
 */
function renderR5Themes(themes, predicate) {
	if (!Array.isArray(themes) || themes.length === 0) {
		throw new Error(
			`${predicate}: evidence carries no \`themes\` array, so which paints were scanned is unknown. ` +
				"An R5 verdict that cannot name its themes is the light-only verdict #4195 retired, published " +
				"as though it covered both.",
		);
	}
	const names = themes.map((t) => `${String(t?.theme)}${t?.applied === false ? " DID NOT APPLY" : ""}`);
	const backgrounds = new Set(themes.map((t) => String(t?.background)));
	// Fewer distinct backgrounds than themes means one paint was measured twice.
	const sameBackground = backgrounds.size < themes.length;
	const unapplied = themes.some((t) => t?.applied === false);
	return {
		text: `themes ${names.join(", ")}${sameBackground ? ", both painted the same background" : ""}`,
		// The two ways R5 fails WITHOUT producing an axe violation. Reported as structure rather than
		// re-derived from the sentence above: a caller that greps its own rendering is a guard that
		// matches a rendering instead of the thing.
		anomalous: sameBackground || unapplied,
	};
}

export function summariseLiveEvidence(predicate, evidence, verdict = "FAIL") {
	const at = (widths) => ` at ${widths.map((w) => `${w}w`).join(", ")}`;
	const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
	const isAre = (n) => (n === 1 ? "is" : "are");
	/**
	 * THE SUMMARY MUST MIRROR THE VERDICT. Every branch below re-derives, from the same evidence,
	 * the thing the recorder said was wrong; if it re-derives NOTHING then this file and
	 * `routes.spec.ts` disagree about the threshold, and the honest output is a refusal rather than
	 * "0 overlapping pairs" — a diagnosis that contradicts the verdict it is attached to.
	 */
	const nonEmpty = (n, what) => {
		if (n > 0) return n;
		throw new Error(
			`${predicate}: the record is a FAIL and this summary finds no ${what} in its evidence. The ` +
				`recorder and this file have come apart on what the predicate measures.`,
		);
	};
	const detail = (() => {
		if (predicate === "R1") {
			const bad = asArray(evidence, predicate).filter((m) => Number(m.scrollWidth) > Number(m.clientWidth) + 1);
			nonEmpty(bad.length, "overflowing width");
			return `the body overflows horizontally${at(bad.map((m) => m.width))}`;
		}
		if (predicate === "R3") {
			const rows = asArray(evidence, predicate);
			const bad = rows.filter(
				(m) => m.containers.length > 1 || (m.containers.length === 1 && m.containers[0].isShellScroller !== true),
			);
			nonEmpty(bad.length, "width with a scroll container that is not the shell's");
			// R3 fails two distinct ways and the summary must not conflate them. `most` is the TOTAL
			// container count in the worst row; `foreign` is how many of those are not the shell's.
			// In the ordinary shape — `<main>` overflows AND a nested box overflows — those are 2 and
			// 1, so phrasing the total as "…that are not the shell's" overstates by one and names a
			// count nothing measured. Say which defect it is instead.
			const most = Math.max(...bad.map((m) => m.containers.length));
			const foreign = Math.max(
				...bad.map((m) => m.containers.filter((c) => c.isShellScroller !== true).length),
			);
			const widths = at(bad.map((m) => m.width));
			const verdict =
				most > 1
					? `${plural(most, "scroll container")} where only the shell's is allowed${widths}`
					: `${plural(foreign, "scroll container")} that ${isAre(foreign)} not the shell's${widths}`;
			// …and then HOW FAR they scroll, because that distance is what tells a layout defect
			// apart from `--cl-gap`. Without it a 3px phantom scroll reads as a padding bug, which
			// is the wrong fix twice over (#3934).
			return `${verdict}${clampGapClause(bad)}`;
		}
		if (predicate === "R4") {
			const rows = asArray(evidence, predicate);
			nonEmpty(rows.length, "overlapping pair");
			const widths = [...new Set(rows.map((o) => o.width))];
			return `${plural(rows.length, "overlapping pair")} of interactive elements${at(widths)}`;
		}
		if (predicate === "R2") {
			// MIRRORS `overlays.ts`, which publishes each probe's own `misses` and counts a probe as a
			// defect only when it was actually `measured` — a `did-not-open` or `off-screen` probe has
			// no points and proves nothing. Re-deriving that from `points` would be a second definition
			// of the same verdict, and this file's whole subject is what happens when there are two.
			const probes = asArray(evidence, predicate);
			const missed = probes.filter((pr) => pr.status === "measured" && (pr.misses ?? []).length > 0);
			nonEmpty(missed.length, "measured overlay whose hit-test landed outside it");
			const kinds = [...new Set(missed.map((pr) => pr.kind))].sort();
			return `${plural(missed.length, "overlay")} hit-tested below the chrome — ${kinds.join(", ")}`;
		}
		if (predicate === "R5") {
			// `{ themes, violations }` since #4195. The themes are part of the EVIDENCE, not a note
			// beside it: without them a PASS here is byte-identical to the light-only PASS the
			// two-theme scan replaced, and an edit that quietly stopped scanning dark would import as
			// the same clean record. `renderR5Themes` is therefore rendered for PASS as well as FAIL.
			const e = asObject(evidence, predicate);
			const violations = asArray(e.violations, predicate);
			const themes = renderR5Themes(e.themes, predicate);
			if (violations.length === 0) {
				// A FAIL has to be explained by SOMETHING. Before #4195 that was `nonEmpty(violations)`;
				// now an R5 FAIL can legitimately carry no axe violation — a theme that never applied, or
				// two themes that painted the same background, are failures of the scan rather than of
				// the page. So the refusal moves rather than disappearing: a FAIL whose evidence holds
				// neither a violation NOR a theme anomaly is a summary that contradicts its own verdict,
				// which is worse than no summary.
				if (verdict === "FAIL" && !themes.anomalous) {
					throw new Error(
						"R5: a FAIL whose evidence holds no axe violation and names no theme anomaly — every " +
							"theme applied and each painted differently, so nothing in it explains the verdict. " +
							"The recorder and this summary disagree about what R5 measures.",
					);
				}
				return themes.text;
			}
			const rows = violations
				// The THEME is rendered on every row. Two `color-contrast` violations for the same
				// colour pair, one per theme, are two facts; without this they read as one record
				// duplicated, which is how a dark-only regression hides behind a known light one.
				.map((v) => `${v.theme ?? "theme?"}: ${v.id} (${v.impact}) ×${v.nodes}${r5Diagnosis(v)}`)
				.sort()
				.join(", ");
			return `${rows} [${themes.text}]`;
		}
		if (predicate === "R6") {
			const signals = asArray(evidence, predicate);
			nonEmpty(signals.length, "console error or failed request");
			const consoles = signals.filter((g) => g.kind === "console").length;
			const responses = signals.filter((g) => g.kind === "response");
			// `pageerror` is the THIRD kind the recorder emits (e2e/audit/signals.ts: `page.on("pageerror")`),
			// and cross-cutting.spec.ts calls it the FATAL subset. Counting only the other two rendered
			// "0 console errors, 0 failed requests" for a FAIL made entirely of page errors — a summary
			// contradicting its own verdict, which is what nonEmpty above exists to refuse. It could not
			// catch this one: the signal list was non-empty, only the RENDERING dropped them.
			const pageErrors = signals.filter((g) => g.kind === "pageerror").length;
			const statuses = [...new Set(responses.map((g) => g.status))].sort((a, b) => a - b);
			// A kind the recorder gains and this file does not is the same defect again, so refuse it
			// rather than let it read as zero of everything.
			const known = new Set(["console", "response", "pageerror"]);
			const unknown = [...new Set(signals.map((g) => g.kind).filter((k) => !known.has(k)))];
			if (unknown.length > 0) {
				throw new Error(
					`R6: the recorder emitted kind(s) [${unknown.join(", ")}] this summary does not render. ` +
						`Add them here — a kind counted by nothing reads as zero of everything.`,
				);
			}
			// The record is capped at 10 by routes.spec.ts, so these are counts of what was KEPT.
			return (
				`${plural(pageErrors, "uncaught page error")}, ${plural(consoles, "console error")}, ` +
				`${plural(responses.length, "failed request")}` +
				`${statuses.length > 0 ? ` (${statuses.join(", ")})` : ""}, of the first 10 recorded`
			);
		}
		if (predicate === "R7") {
			// The p95 itself is a property of the runner, not of the page. The BUDGET is a constant.
			const e = asObject(evidence, predicate);
			nonEmpty(Number(e.budgetMs) || 0, "budget");
			return `p95 over the route's ${e.budgetMs}ms budget`;
		}
		if (predicate === "R9") {
			// Like R7: the LCP itself is a property of the runner; the class and its ceiling are not.
			const e = asObject(evidence, predicate);
			nonEmpty(Number(e.ceilingMs) || 0, "ceiling");
			return `lab LCP (4x CPU, worse theme's median) over the \`${e.class}\` class's ${e.ceilingMs}ms ceiling, ${e.budget}`;
		}
		if (predicate === "R11") {
			const bad = asArray(evidence, predicate).filter((shot) => shot?.status !== "match");
			nonEmpty(bad.length, "shot that differs from its baseline");
			return `${plural(bad.length, "shot")} no longer match${bad.length === 1 ? "es" : ""} the committed baseline — ${bad.map((shot) => `${shot.file} ${shot.status}`).join(", ")}`;
		}
		if (predicate === "R8") {
			// `inert.spec.ts` caps nothing — a route over the control budget is NOT MEASURED, not
			// truncated — so these counts are of everything enumerated. What they are NOT counts of
			// is everything that EXISTS: a control in a subtree the empty org never renders is
			// invisible to a live pass, which is why the summary names what was enumerated rather
			// than implying a denominator it does not have.
			const e = asObject(evidence, predicate);
			const inert = Array.isArray(e.inert) ? e.inert : [];
			const undeclared = (Array.isArray(e.notActivated) ? e.notActivated : []).filter((n) => n?.why === "unregistered-destructive");
			nonEmpty(inert.length + undeclared.length, "inert control and no undeclared destructive one");
			const parts = [];
			if (inert.length > 0) parts.push(`${plural(inert.length, "enabled control")} did nothing within 1000ms`);
			if (undeclared.length > 0) parts.push(`${plural(undeclared.length, "control")} named a destructive verb the ledger does not declare`);
			return `${parts.join(", ")} — of ${plural(Number(e.enumerated) || 0, "control")} enumerated on this route`;
		}
		if (predicate === "F8") {
			// `filters.spec.ts` records the round-trip as five STEPS, driven in this order. A step is
			// `true` or `false` when it was asked and `null` when an earlier failure meant it could not
			// be — and `null` is rendered as NOT REACHED, never as a pass. Counts and option labels are
			// left out on purpose: labels carry seeded names, and the steps alone say what broke.
			const e = asObject(evidence, predicate);
			const steps = asObject(e.steps, predicate);
			const order = [
				["applied", "applying the first facet option never put a param this surface writes into the URL"],
				["survivedReload", "reload() dropped the filter param from the URL"],
				["restoredList", "reload() kept the param but not the narrowed list"],
				["resetUrl", "Reset left a filter param in the URL"],
				["resetCount", "Reset did not return the count to the full count"],
			];
			const failed = order.filter(([k]) => steps[k] === false);
			nonEmpty(failed.length, "failed round-trip step");
			const unreached = order.filter(([k]) => steps[k] === null).length;
			return (
				failed.map(([, why]) => why).join("; ") +
				(unreached > 0 ? ` — ${plural(unreached, "later step")} not reached` : "")
			);
		}
		if (predicate === "F9") {
			const e = asObject(evidence, predicate);
			const moved = Array.isArray(e.moved) ? e.moved.length : 0;
			const vanished = Array.isArray(e.vanished) ? e.vanished.length : 0;
			nonEmpty(moved + vanished, "facet option whose count moved or that vanished");
			const parts = [];
			if (moved > 0) parts.push(`${plural(moved, "facet option count")} moved`);
			if (vanished > 0) parts.push(`${plural(vanished, "facet option")} vanished`);
			return `${parts.join(" and ")} when the first option was applied — of ${plural(Number(e.compared) || 0, "option")} compared`;
		}
		if (predicate === "F10") {
			const e = asObject(evidence, predicate);
			const debounce = asObject(e.debounce, predicate);
			const empty = asObject(e.empty, predicate);
			const data = Number(debounce.dataRequests);
			const outside = Number(empty.handRolledOutside) || 0;
			const parts = [];
			if (Number.isFinite(data) && data > 1) parts.push(`${plural(data, "data request")} carried the search within 500ms of six keystrokes (at most 1)`);
			if (empty.rendered !== true) parts.push("a nonsense search rendered no `[data-slot=\"empty\"]` inside `main`");
			if (outside > 0) parts.push(`${plural(outside, "hand-rolled \"no results\" message")} outside the shared empty state`);
			nonEmpty(parts.length, "undebounced request, missing empty state or hand-rolled message");
			return parts.join("; ");
		}
		if (predicate === "T5") {
			const e = asObject(evidence, predicate);
			nonEmpty((e.handRolled ?? []).length, "hand-rolled empty region");
			return `${plural(e.handRolled.length, "hand-rolled empty region")}, none resolving to @repo/ui/empty`;
		}
		if (predicate === "T6") {
			const e = asObject(evidence, predicate);
			return `the injected fault did not render @repo/ui/error-state${e.shellSurvived === true ? " (the shell survived)" : ""}`;
		}
		if (predicate === "T7") {
			const e = asObject(evidence, predicate);
			return e.redirectedAway === true
				? "the member is refused and is redirected away rather than shown a state"
				: "the member is refused and the page renders a blank, not a deliberate state";
		}
		// ── family B (#6116). Each branch re-derives the defect from the evidence `e2e/audit/behaviour.ts`
		// recorded, and refuses — through `nonEmpty` — a FAIL whose evidence shows nothing wrong.
		if (predicate === "B1") {
			const e = asObject(evidence, predicate);
			const differs = asArray(e.differs, predicate).map(String);
			nonEmpty(differs.length, "signal that separates the held render from the answered one");
			return `with every read held, the region differs from its answered render in: ${differs.join(", ")}`;
		}
		if (predicate === "B2") {
			// `judgeB2Worst` wraps the worst swap's evidence as `{ worst, swaps }`; a bare one is read as is.
			const outer = asObject(evidence, predicate);
			const e = "worst" in outer ? asObject(outer.worst, predicate) : outer;
			const columns = asObject(e.columns, predicate);
			const score = Number(e.score);
			const budget = Number(e.budget);
			const parts = [];
			if (score > budget) {
				const block = e.worstBlock && typeof e.worstBlock === "object" ? e.worstBlock : null;
				const blockClause =
					block && Number(block.score) >= score && block.skeleton && typeof block.skeleton === "object"
						? ` — a ${Math.round(Number(block.skeleton.h))}px skeleton block became ${
								block.region && typeof block.region === "object"
									? `${Math.round(Number(block.region.h))}px${(() => {
											const dy = Math.round(Number(block.region.y) - Number(block.skeleton.y));
											return dy === 0 ? "" : `, ${Math.abs(dy)}px ${dy > 0 ? "lower" : "higher"}`;
										})()}`
									: "nothing"
							}`
						: "";
				parts.push(`the skeleton moves ${score.toFixed(3)} against the page (budget ${budget})${blockClause}`);
			}
			if (columns.skeleton !== columns.final) {
				const sk = Number(columns.skeleton);
				const fin = Number(columns.final);
				// "0 blocks side by side" read as a layout that sets blocks in a row and has none; it is a
				// skeleton of bars, which draws no block-sized frame at all (#6180 re-review).
				const skeletonSide = sk === 0 ? "the skeleton draws no block-sized frame" : `the skeleton sets ${plural(sk, "block")} side by side`;
				const pageSide = fin === 0 ? "the page draws none" : `the page ${fin}`;
				parts.push(`${skeletonSide} and ${pageSide}`);
			}
			nonEmpty(parts.length, "shift over budget or column mismatch");
			return parts.join("; ");
		}
		if (predicate === "B3") {
			const e = asObject(evidence, predicate);
			const held = Number(e.heldEmpty);
			const answered = Number(e.answeredEmpty);
			nonEmpty(held > answered ? 1 : 0, "empty copy beyond the answered render's");
			return `${plural(held, "empty-copy region")} while every read was held, against ${answered} once answered`;
		}
		if (predicate === "B4") {
			const e = asObject(evidence, predicate);
			const bad = asArray(e.phases, predicate)
				.map((p) => asObject(p, predicate))
				.filter((p) => asArray(p.problems, predicate).length > 0);
			nonEmpty(bad.length, "failed phase with a problem");
			return bad.map((p) => `${String(p.phase)}: ${asArray(p.problems, predicate).map(String).join(", ")}`).join("; ");
		}
		if (predicate === "B5") {
			const e = asObject(evidence, predicate);
			const blanked = asArray(e.blanked, predicate).map(String);
			nonEmpty(blanked.length, "read whose failure blanked every region");
			return `one read failing alone blanked every region — ${blanked.join(", ")}`;
		}
		throw new Error(`${predicate}: no evidence summariser. Every live predicate needs one, or its FAILs land with no diagnosis.`);
	})();
	if (RUN_DEPENDENT.test(detail)) {
		throw new Error(
			`${predicate}: the summary ${JSON.stringify(detail)} carries a timestamp or a URL. A ` +
				`run-dependent byte in a committed record makes every later PR stale on arrival.`,
		);
	}
	return detail;
}

/**
 * The `--cl-gap` clause of an R3 summary: how far the offending containers actually scroll, and
 * whether that distance is the clamp's decoration rather than the page's content.
 *
 * Everything here is derived from `ScrollContainer` as `e2e/audit/predicates.ts` already publishes
 * it — `scrollHeight`, `clientHeight` and `overflowY` are recorded per container, so no new
 * measurement plumbing is involved and no re-import is needed to start reading it.
 *
 * **FOUR OUTCOMES, AND THEY MUST READ DIFFERENTLY.** The dominant defect class in this repo is a
 * "nothing found" branch that is indistinguishable from "nothing wrong", and a diagnosis clause has
 * exactly that shape if it is allowed to fall silent:
 *
 *   · the distance is constant across widths AND inside the clamp's band → name `--cl-gap`. A
 *     fixed-px decoration cannot be responsive, so a distance that does NOT vary with the viewport
 *     is half the signature and the band is the other half;
 *   · the distance is measurable but is not the clamp's → say the number and say it is NOT
 *     `--cl-gap`, so the next reader stops looking there;
 *   · the fields are missing → say the overflow is UNMEASURED. Treating a missing field as 0 would
 *     silently rule the clamp out, which is the confident-wrong-number failure;
 *   · every container in the record IS a shell scroller (`<main>` and the document can both scroll,
 *     which is two containers and so still a FAIL) → say there was no foreign container to weigh.
 *
 * @param {{width: number, containers: {isShellScroller?: boolean, scrollHeight?: unknown, clientHeight?: unknown}[]}[]} bad
 *   the rows the R3 verdict was built from — those with a foreign container, or with more than one.
 * @returns {string} a clause to append to the verdict, opening with an em dash.
 */
function clampGapClause(bad) {
	const foreign = bad.flatMap((m) => m.containers.filter((c) => c.isShellScroller !== true));
	if (foreign.length === 0) {
		return (
			" — every container in the record IS a shell scroller (`<main>` and the document can both " +
			"scroll), so there is no foreign overflow to weigh against `--cl-gap`"
		);
	}
	const overflows = foreign.map((c) =>
		Number.isFinite(c.scrollHeight) && Number.isFinite(c.clientHeight) ? Number(c.scrollHeight) - Number(c.clientHeight) : null,
	);
	if (overflows.some((v) => v === null)) {
		return (
			" — how far they scroll is UNMEASURED, not zero: at least one container carries no numeric " +
			"`scrollHeight`/`clientHeight`, so `--cl-gap` can be neither named nor ruled out"
		);
	}
	const distinct = [...new Set(overflows)].sort((a, b) => a - b);
	const constant = distinct.length === 1;
	const span = constant ? `${distinct[0]}px` : `${distinct[0]}–${distinct[distinct.length - 1]}px`;
	if (!constant) {
		return ` — scrolling by ${span}, a distance that VARIES with width and so is not \`--cl-gap\`, which is fixed px`;
	}
	const isGap = (v) =>
		Math.abs(v - CL_GAP_PX.base) <= CL_GAP_PX.tolerance || Math.abs(v - CL_GAP_PX.tight) <= CL_GAP_PX.tolerance;
	if (!isGap(distinct[0])) {
		return ` — scrolling by ${span} at every width, which is not \`--cl-gap\`'s ${CL_GAP_PX.tight}–${CL_GAP_PX.base}px`;
	}
	return (
		` — scrolling by exactly ${span} at every width, which is \`--cl-gap\`: a \`.vx-clamp\` child ` +
		`flush against the container draws its corner marks OUTSIDE its box (${CL_GAP_PX.base}px, ` +
		`${CL_GAP_PX.tight}px under \`--tight\`) and the container measures the decoration as content. #3934`
	);
}

/** @param {unknown} e @param {string} predicate */
function asArray(e, predicate) {
	if (!Array.isArray(e)) {
		throw new Error(`${predicate}: expected an array of evidence rows and got ${describe(e)}. The recorder's shape changed.`);
	}
	return e;
}

/** @param {unknown} e @param {string} predicate */
function asObject(e, predicate) {
	if (typeof e !== "object" || e === null || Array.isArray(e)) {
		throw new Error(`${predicate}: expected an evidence object and got ${describe(e)}. The recorder's shape changed.`);
	}
	return e;
}

/** @param {unknown} v */
const describe = (v) => (v === null ? "null" : Array.isArray(v) ? "an array" : typeof v);

/**
 * Reduce the two raw Playwright artifacts to the committed record set. `--import-live`.
 *
 * @param {{routes: unknown, permissions: unknown}} raw parsed `test-results/ui-audit*.json`
 * @param {{run: string, commit: string}} provenance
 */
/**
 * Every cell the PREVIOUS import scored (PASS or FAIL) that this one does not — it reads NOT
 * MEASURED, or has no record at all — and that `explained` does not account for.
 *
 * A floor on how many routes a predicate scored cannot see a cell that quietly stopped being
 * measured: the count can stay above it while the cells under it change. So an import compares cell
 * by cell against the committed records, and a scored cell that becomes withheld refuses the import
 * unless `--explain=<file>` names it (`{"<route> <predicate>": "<why>"}`) — an instrument change, a
 * route that genuinely cannot be reached any more. An explanation for a cell that did NOT become
 * withheld is refused too, so the file cannot carry stale excuses forward.
 *
 * @param {Record<string, {records: {route: string, predicate: string, verdict: string}[]}>} previous  the committed `runs`
 * @param {Record<string, {records: {route: string, predicate: string, verdict: string}[]}>} next      the imported `runs`
 * @param {Record<string, string>} explained
 * @returns {string[]}
 */
export function newlyWithheldProblems(previous, next, explained = {}) {
	/** @type {Map<string, string>} */
	const now = new Map();
	for (const sec of Object.values(next ?? {})) for (const r of sec.records ?? []) now.set(`${r.route} ${r.predicate}`, r.verdict);
	/** @type {string[]} */
	const problems = [];
	const used = new Set();
	for (const sec of Object.values(previous ?? {})) {
		for (const r of sec.records ?? []) {
			if (r.verdict !== "PASS" && r.verdict !== "FAIL") continue;
			const key = `${r.route} ${r.predicate}`;
			const verdict = now.get(key);
			if (verdict === "PASS" || verdict === "FAIL" || verdict === "N/A") continue;
			if (typeof explained[key] === "string" && explained[key].trim()) {
				used.add(key);
				continue;
			}
			problems.push(`${key} was ${r.verdict} and is now ${verdict ?? "absent"} — explain it with --explain, or find out why the run stopped measuring it.`);
		}
	}
	for (const key of Object.keys(explained)) {
		if (!used.has(key)) problems.push(`--explain names ${key}, which did not stop being measured — an excuse for nothing is refused.`);
	}
	return problems;
}

export function importLive(raw, provenance, previous = null, explained = {}) {
	const owned = livePredicateSections();
	if (!provenance.run || !provenance.commit) {
		throw new Error("--import-live needs both --run=<url or id> and --commit=<sha>: a baseline nobody can cite is not one.");
	}
	/** @type {Record<string, {runKey: string, records: object[]}>} */
	const runs = {};
	for (const [key, section] of Object.entries(LIVE_SECTIONS)) {
		const body = raw[key];
		// A PENDING section whose artifact is not in the download is still pending — it is imported
		// as the empty, declared section it already is. That keeps `--import-live` usable for the
		// OTHER sections while R8's leg has not run yet; refusing would block every live refresh in
		// the repo on one predicate's first measurement. An artifact that IS present is imported
		// normally, and `parseLive` then refuses the stale marker (see it, for both directions).
		if (body === undefined && section.awaitingFirstImport !== undefined) {
			runs[key] = { runKey: "", records: [] };
			continue;
		}
		if (typeof body !== "object" || body === null || !Array.isArray(body.records)) {
			throw new Error(`${section.artifact}: no \`records\` array. That is a missing or truncated artifact, not an empty run.`);
		}
		if (body.records.length === 0) {
			throw new Error(`${section.artifact}: ZERO records. A run that measured nothing must not import as a clean board.`);
		}
		if (typeof body.runKey !== "string" || body.runKey.length === 0) {
			throw new Error(`${section.artifact}: no \`runKey\`. Without it there is nothing to tell two runs apart.`);
		}
		const records = body.records
			.map((r) => {
				if (owned.get(r.predicate) !== key) {
					throw new Error(
						`${section.artifact} carries a ${r.predicate} record for ${r.route}, and ${r.predicate} ` +
							`belongs to the \`${owned.get(r.predicate) ?? "(unknown)"}\` section. This is the pooling ` +
							`failure e2e/audit/report.ts records — two personas in two organisations, one file.`,
					);
				}
				return reduceLiveRecord(r);
			})
			.sort((a, b) => a.route.localeCompare(b.route) || a.predicate.localeCompare(b.predicate));
		runs[key] = { runKey: body.runKey, records };
	}
	// The public block (#9379): the same refusals, its own predicate list instead of a section owner.
	/** @type {{runKey: string, records: object[]}} */
	let publicRun = { runKey: "", records: [] };
	if (raw.public !== undefined || PUBLIC_SECTION.awaitingFirstImport === undefined) {
		const body = raw.public;
		if (typeof body !== "object" || body === null || !Array.isArray(body.records)) {
			throw new Error(`${PUBLIC_SECTION.artifact}: no \`records\` array. That is a missing or truncated artifact, not an empty run.`);
		}
		if (body.records.length === 0) throw new Error(`${PUBLIC_SECTION.artifact}: ZERO records. A run that measured nothing must not import as a clean board.`);
		if (typeof body.runKey !== "string" || body.runKey.length === 0) throw new Error(`${PUBLIC_SECTION.artifact}: no \`runKey\`.`);
		/** @type {readonly string[]} */
		const allowed = PUBLIC_SECTION.predicates;
		const records = body.records
			.map((r) => {
				if (!allowed.includes(r.predicate)) {
					throw new Error(`${PUBLIC_SECTION.artifact} carries a ${r.predicate} record for ${r.route}; the signed-out pass scores ${allowed.join(", ")} only.`);
				}
				return reduceLiveRecord(r);
			})
			.sort((a, b) => a.route.localeCompare(b.route) || a.predicate.localeCompare(b.predicate));
		publicRun = { runKey: body.runKey, records };
	}
	if (previous !== null) {
		const withheld = newlyWithheldProblems(previous, runs, explained);
		if (withheld.length > 0) {
			throw new Error(`the import stops measuring cells the committed records scored:\n  - ${withheld.join("\n  - ")}`);
		}
	}
	const body = {
		$comment: [
			`IMPORTED — the live half of ${RUBRIC}, measured by the Playwright \`audit\` project in CI.`,
			`Refresh with \`node apps/console/scripts/audit-report.mjs --import-live=<dir> --run=<url> --commit=<sha>\`,`,
			"then regenerate the two derived files with `pnpm -C apps/console run audit:report --write`.",
			"Apart from `source`, which cites the run: no wall clock, no run-local URL, no per-run org slug and no",
			"generated element id. Every record below is a property of the TREE that was measured, so re-importing an",
			"unchanged tree produces the same bytes.",
		],
		version: 1,
		source: { run: provenance.run, commit: provenance.commit },
		runs: Object.fromEntries(
			Object.entries(LIVE_SECTIONS).map(([key, section]) => [
				key,
				{
					artifact: section.artifact,
					spec: section.spec,
					persona: section.persona,
					org: section.org,
					covers: section.covers,
					runKey: runs[key].runKey,
					records: runs[key].records,
				},
			]),
		),
		public: {
			artifact: PUBLIC_SECTION.artifact,
			spec: PUBLIC_SECTION.spec,
			persona: PUBLIC_SECTION.persona,
			org: PUBLIC_SECTION.org,
			covers: PUBLIC_SECTION.covers,
			runKey: publicRun.runKey,
			records: publicRun.records,
		},
	};
	return `${JSON.stringify(body, null, "\t")}\n`;
}

/**
 * One artifact record reduced to what the committed file keeps: the verdict, the reason an N/A or a
 * NOT MEASURED carries, and a one-line detail for a FAIL. Evidence itself is never committed.
 *
 * @param {{route: string, predicate: string, verdict: string, reason?: string, evidence?: unknown}} r
 * @returns {{route: string, predicate: string, verdict: string, reason?: string, detail?: string}}
 */
function reduceLiveRecord(r) {
	/** @type {{route: string, predicate: string, verdict: string, reason?: string, detail?: string}} */
	const out = { route: r.route, predicate: r.predicate, verdict: r.verdict };
	if (r.verdict === "N/A" || r.verdict === "NOT MEASURED") out.reason = r.reason;
	if (r.verdict === "FAIL") out.detail = summariseLiveEvidence(r.predicate, r.evidence, "FAIL");
	// R5 is the one predicate whose PASS also carries a detail. `--import-live` strips
	// `evidence`, so without this the committed baseline holds an R5 PASS that cannot say
	// whether it covered one theme or two — byte-identical to every light-only PASS before
	// #4195, and identical again the day someone drops the dark scan. The themes are the
	// verdict's SCOPE, and a verdict nobody can scope is not reviewable.
	else if (r.verdict === "PASS" && r.predicate === "R5") {
		out.detail = summariseLiveEvidence(r.predicate, r.evidence, "PASS");
	}
	return out;
}

/** The four verdicts, in the order RUBRIC.md and `e2e/audit/report.ts` declare them. */
const VERDICTS = ["PASS", "FAIL", "N/A", "NOT MEASURED"];

/**
 * Has a section's `awaitingFirstImport` marker OUTLIVED ITS SUBJECT?
 *
 * The marker is how a live predicate whose INSTRUMENT has landed but whose LEG has not yet run gets
 * DECLARED rather than hidden: its section is allowed to be empty, every cell it owns joins as NOT
 * MEASURED carrying the marker's reason, and the predicate scores `null` rather than 1. R8 is the
 * first (#4277). The alternatives were both worse and both available — leaving the predicate out of
 * the rubric ships an instrument scored by nothing, and hand-writing plausible records poisons a
 * ledger with numbers no run produced.
 *
 * THIS IS THE DIRECTION THAT FAILS SILENTLY, so it is the one that gets a function. An undeclared
 * hit is loud; an entry that outlives its subject is not, and here it would be worse than noise: a
 * stale marker makes a LATER EMPTY import read as "still pending" instead of as the vacuous
 * artifact it is, suppressing forever the finding `liveVacuityProblems()` exists to raise.
 *
 * The forward direction — a section with no marker and no records — stays where it already lives,
 * in `liveVacuityProblems()`, which is the vacuity control for the whole live half. Both directions
 * are driven in `--self-test`; neither is checked only by the other.
 *
 * Pulled out of `parseLive()` so it can be driven against HAND-BUILT sections: the real
 * `LIVE_SECTIONS` is one state of the world at a time, and a check that can only exercise today's
 * state stops exercising anything the day the marker is deleted.
 *
 * @param {string} key section key
 * @param {{artifact: string, awaitingFirstImport?: {since: string, why: string}}} section
 * @param {number} records how many records the committed file carries for it
 * @returns {string|null} the problem, or null
 */
export function staleImportMarkerProblem(key, section, records) {
	if (section.awaitingFirstImport === undefined || records === 0) return null;
	return (
		`\`runs.${key}\` carries ${records} record(s), and LIVE_SECTIONS still marks the section ` +
		`\`awaitingFirstImport\` (${section.awaitingFirstImport.since}). The import has landed: delete that marker ` +
		`from LIVE_SECTIONS. Leaving it would let a later EMPTY import read as "still pending".`
	);
}

/**
 * Read and validate `apps/console/ui-conformance-live.json`.
 *
 * Every rule the recorder enforces at the point a verdict is written is enforced again here, at the
 * point one is read — because the file in between is committed, hand-editable, and the thing a
 * reader will be tempted to "fix" when a number is inconvenient.
 *
 * @param {string} text
 */
export function parseLive(text) {
	const owned = livePredicateSections();
	/** @type {unknown} */
	let body;
	try {
		body = JSON.parse(text);
	} catch (err) {
		throw new Error(`${LIVE_JSON}: not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
	}
	if (typeof body !== "object" || body === null || body.version !== 1) {
		throw new Error(`${LIVE_JSON}: expected \`version: 1\`. Refusing to read an artifact of an unknown shape.`);
	}
	if (typeof body.source?.run !== "string" || typeof body.source?.commit !== "string") {
		throw new Error(`${LIVE_JSON}: \`source.run\` and \`source.commit\` are required — a baseline nobody can cite is not one.`);
	}
	/** @type {Record<string, {runKey: string, records: {route: string, predicate: string, verdict: string, reason?: string, detail?: string}[]}>} */
	const sections = {};
	/** @type {Set<string>} */
	const seen = new Set();
	for (const [key, section] of Object.entries(LIVE_SECTIONS)) {
		const run = body.runs?.[key];
		// A PENDING section may be absent from the file altogether: it was declared after the last
		// import, and it is the empty, declared section `importLive` would have written (#9379).
		if (run === undefined && section.awaitingFirstImport !== undefined) {
			sections[key] = { runKey: "", records: [] };
			continue;
		}
		if (typeof run !== "object" || run === null || !Array.isArray(run.records)) {
			throw new Error(`${LIVE_JSON}: \`runs.${key}\` is missing or has no records. ${section.artifact} was never imported.`);
		}
		const stale = staleImportMarkerProblem(key, section, run.records.length);
		if (stale !== null) throw new Error(`${LIVE_JSON}: ${stale}`);
		// The file restates what its section is — which artifact, which persona, which organisation —
		// so that a reader of the JSON alone knows. A restatement that can drift is worse than none,
		// so it is CHECKED against LIVE_SECTIONS rather than trusted: change the constant and the
		// committed file must be re-imported in the same commit.
		for (const field of ["artifact", "spec", "persona", "org", "covers"]) {
			if (run[field] !== section[field]) {
				throw new Error(
					`${LIVE_JSON}: \`runs.${key}.${field}\` says ${JSON.stringify(run[field])} and LIVE_SECTIONS says ` +
						`${JSON.stringify(section[field])}. Re-import: the committed records describe a section that has moved.`,
				);
			}
		}
		for (const r of run.records) {
			if (owned.get(r.predicate) !== key) {
				throw new Error(
					`${LIVE_JSON}: \`runs.${key}\` carries a ${r.predicate} record (${r.route}); ${r.predicate} belongs ` +
						`to \`${owned.get(r.predicate) ?? "(no section)"}\`. The two personas must not be pooled.`,
				);
			}
			if (!VERDICTS.includes(r.verdict)) {
				throw new Error(`${LIVE_JSON}: ${r.predicate} on ${r.route} has verdict ${JSON.stringify(r.verdict)}, which is not one of ${VERDICTS.join(", ")}.`);
			}
			const declared = LIVE_NA_REASONS[r.predicate];
			if (r.verdict === "N/A") {
				if (!r.reason) throw new Error(`${LIVE_JSON}: ${r.predicate} on ${r.route}: an N/A with no reason is not an N/A.`);
				if (!declared.includes(r.reason)) {
					throw new Error(
						`${LIVE_JSON}: ${r.predicate} on ${r.route}: "${r.reason}" is not a declared N/A reason for ` +
							`${r.predicate} (declared: ${declared.length > 0 ? declared.join(", ") : "none — this predicate is NEVER N/A"}). ` +
							`Change the rubric, or the verdict — not the reason.`,
					);
				}
			} else if (r.verdict === "NOT MEASURED") {
				if (!r.reason) throw new Error(`${LIVE_JSON}: ${r.predicate} on ${r.route}: NOT MEASURED with no reason says nothing about the instrument.`);
			} else if (r.reason) {
				throw new Error(`${LIVE_JSON}: ${r.predicate} on ${r.route}: a ${r.verdict} must not carry a reason.`);
			}
			const dupKey = `${r.route}${KEY}${r.predicate}`;
			if (seen.has(dupKey)) {
				throw new Error(`${LIVE_JSON}: ${r.predicate} on ${r.route} is recorded twice. Two verdicts for one cell is two answers.`);
			}
			seen.add(dupKey);
		}
		sections[key] = { runKey: String(run.runKey ?? ""), records: run.records };
	}
	return { source: body.source, sections, public: parsePublicRun(body.public) };
}

/**
 * Read the PUBLIC block of `apps/console/ui-conformance-live.json` (#9379) under the same rules
 * `parseLive()` holds a section to: the restated fields match `PUBLIC_SECTION`, every record names one
 * of its predicates with a real verdict, an N/A carries that predicate's declared reason, nothing is
 * recorded twice — and a marker that outlived its first import is refused.
 *
 * @param {unknown} run  `body.public`, or undefined when the file predates the block
 * @returns {{runKey: string, records: {route: string, predicate: string, verdict: string, reason?: string, detail?: string}[]}}
 */
export function parsePublicRun(run) {
	const where = `${LIVE_JSON}: \`public\``;
	if (run === undefined) {
		if (PUBLIC_SECTION.awaitingFirstImport !== undefined) return { runKey: "", records: [] };
		throw new Error(`${where} is missing. ${PUBLIC_SECTION.artifact} was never imported.`);
	}
	if (typeof run !== "object" || run === null || !Array.isArray(run.records)) {
		throw new Error(`${where} has no records array.`);
	}
	for (const f of ["artifact", "spec", "persona", "org", "covers"]) {
		if (run[f] !== PUBLIC_SECTION[f]) {
			throw new Error(`${where}.${f} says ${JSON.stringify(run[f])} and PUBLIC_SECTION says ${JSON.stringify(PUBLIC_SECTION[f])}. Re-import.`);
		}
	}
	/** @type {readonly string[]} */
	const allowed = PUBLIC_SECTION.predicates;
	const seen = new Set();
	for (const r of run.records) {
		if (!allowed.includes(r.predicate)) {
			throw new Error(`${where} carries a ${r.predicate} record (${r.route}); the signed-out pass scores ${allowed.join(", ")} only.`);
		}
		if (!VERDICTS.includes(r.verdict)) throw new Error(`${where}: ${r.predicate} on ${r.route} has verdict ${JSON.stringify(r.verdict)}.`);
		const declared = LIVE_NA_REASONS[r.predicate];
		if (r.verdict === "N/A" && !(typeof r.reason === "string" && declared.includes(r.reason))) {
			throw new Error(`${where}: ${r.predicate} on ${r.route}: N/A reason ${JSON.stringify(r.reason)} is not declared (declared: ${declared.join(", ") || "none"}).`);
		}
		if (r.verdict === "NOT MEASURED" && !r.reason) throw new Error(`${where}: ${r.predicate} on ${r.route}: NOT MEASURED with no reason.`);
		if ((r.verdict === "PASS" || r.verdict === "FAIL") && r.reason) throw new Error(`${where}: ${r.predicate} on ${r.route}: a ${r.verdict} must not carry a reason.`);
		const key = `${r.route}${KEY}${r.predicate}`;
		if (seen.has(key)) throw new Error(`${where}: ${r.predicate} on ${r.route} is recorded twice.`);
		seen.add(key);
	}
	// After the records are read, so a malformed record is named for what it is first.
	const stale = staleImportMarkerProblem("public", PUBLIC_SECTION, run.records.length);
	if (stale !== null) throw new Error(`${LIVE_JSON}: ${stale.replace("LIVE_SECTIONS", "PUBLIC_SECTION")}`);
	return { runKey: String(run.runKey ?? ""), records: run.records };
}

/**
 * The public routes × the signed-out pass's predicates, every gap NOT MEASURED — `joinLive()` for the
 * public block. A public route the artifact does not name raises: the artifact and the tree drifted.
 *
 * @param {{runKey: string, records: {route: string, predicate: string, verdict: string, reason?: string, detail?: string}[]}} run
 * @param {string[]} publicRoutes
 */
export function joinPublic(run, publicRoutes) {
	const known = new Set(publicRoutes);
	/** @type {Map<string, {route: string, predicate: string, verdict: string, reason?: string, detail?: string}>} */
	const byCell = new Map();
	for (const r of run.records) {
		if (!known.has(r.route)) {
			throw new Error(`the \`public\` block names route \`${r.route}\`, which \`console-routes.mjs --scope public\` does not — the artifact and the tree have drifted apart.`);
		}
		byCell.set(`${r.route}${KEY}${r.predicate}`, r);
	}
	if (run.records.length === 0 && PUBLIC_SECTION.awaitingFirstImport === undefined) {
		throw new Error(`the \`public\` block (${PUBLIC_SECTION.artifact}) holds ZERO records — it measured nothing, which is not the same as finding nothing.`);
	}
	/** @type {{route: string, predicate: string, verdict: string, reason?: string, detail?: string}[]} */
	const out = [];
	for (const route of publicRoutes) {
		for (const id of PUBLIC_SECTION.predicates) {
			const hit = byCell.get(`${route}${KEY}${id}`);
			if (hit !== undefined) {
				out.push({ route, predicate: id, verdict: hit.verdict, ...(hit.reason === undefined ? {} : { reason: hit.reason }), ...(hit.detail === undefined ? {} : { detail: hit.detail }) });
				continue;
			}
			out.push({
				route,
				predicate: id,
				verdict: "NOT MEASURED",
				reason:
					PUBLIC_SECTION.awaitingFirstImport === undefined
						? `the signed-out run did not reach this route — it covers ${PUBLIC_SECTION.covers}`
						: `the \`public\` block has never been imported (${PUBLIC_SECTION.awaitingFirstImport.since}): ${PUBLIC_SECTION.awaitingFirstImport.why}`,
			});
		}
	}
	return out;
}

/**
 * The vacuity controls for the live half — the same job `scanVacuityProblems()` does for the
 * static one. An empty artifact must RAISE, not score every route N/A.
 *
 * @param {ReturnType<typeof parseLive>} live
 * @param {string[]} routeOrder
 * @param {typeof LIVE_SECTIONS} [sections]  injectable so `--self-test` can drive the
 *   `awaitingFirstImport` branch below. NO REAL SECTION CARRIES THE MARKER any more (#4901 imported
 *   the last one), and a branch that no fixture can reach is a branch that rots until the next
 *   predicate lands ahead of its leg and needs it. The parameter is the only way to keep both
 *   directions of the marker under test once the table is clean.
 * @returns {string[]}
 */
export function liveVacuityProblems(live, routeOrder, sections = LIVE_SECTIONS) {
	/** @type {string[]} */
	const problems = [];
	const known = new Set(routeOrder);
	const measured = new Set();
	/** Predicates whose section has not been measured yet — declared, not silently absent. */
	const pending = new Set();
	for (const [key, section] of Object.entries(sections)) {
		// A section absent from a hand-built `live` reads as empty, and is judged as one below.
		const rows = live.sections[key]?.records ?? [];
		if (rows.length === 0) {
			// A PENDING section is empty BY DECLARATION — `sectionRecordsProblem()` owns that rule
			// and refuses the other direction. Every cell it owns still joins as NOT MEASURED, so
			// nothing here scores as a pass; what it must not do is read as "the artifact is gone".
			if (section.awaitingFirstImport !== undefined) {
				for (const [id, owner] of livePredicateSections(NOT_SCORED_STATICALLY, sections)) if (owner === key) pending.add(id);
				continue;
			}
			problems.push(`the \`${key}\` section (${section.artifact}) holds ZERO records — it measured nothing, which is not the same as finding nothing.`);
			continue;
		}
		const routes = new Set(rows.map((r) => r.route));
		for (const route of routes) {
			if (!known.has(route)) {
				problems.push(`the \`${key}\` section names route \`${route}\`, which the route manifest does not define — the artifact and the tree have drifted apart.`);
			}
		}
		for (const r of rows) measured.add(r.predicate);
	}
	for (const id of livePredicateSections(NOT_SCORED_STATICALLY, sections).keys()) {
		if (pending.has(id)) continue;
		if (!measured.has(id)) {
			problems.push(`${id} has NO record in any section — the predicate was never measured, and a report that scored it 0/0 would say so as \`—\`.`);
		}
	}
	return problems;
}

/**
 * Join the live records onto the manifest's route set, filling every gap with NOT MEASURED.
 *
 * A gap is real: `permissions.spec` drives only the org-only routes, so T7 has no record for the
 * parameterised ones. N/A would be a claim about the PAGE and RUBRIC.md's rule 2 forbids one that
 * is not derivable from the route record; PASS would be a verdict from a measurement that never
 * happened. NOT MEASURED is a claim about the INSTRUMENT, which is what it is for.
 *
 * @param {ReturnType<typeof parseLive>} live
 * @param {string[]} routeOrder
 * @param {typeof LIVE_SECTIONS} [sections]  injectable for the same reason `liveVacuityProblems`
 *   takes it: the `awaitingFirstImport` reason string below is now unreachable from the real table.
 */
export function joinLive(live, routeOrder, sections = LIVE_SECTIONS) {
	const owned = livePredicateSections(NOT_SCORED_STATICALLY, sections);
	/** @type {Map<string, {route: string, predicate: string, verdict: string, reason?: string, detail?: string}>} */
	const byCell = new Map();
	for (const key of Object.keys(sections)) {
		for (const r of live.sections[key]?.records ?? []) {
			byCell.set(`${r.route}${KEY}${r.predicate}`, {
				route: r.route,
				predicate: r.predicate,
				verdict: r.verdict,
				...(r.reason === undefined ? {} : { reason: r.reason }),
				...(r.detail === undefined ? {} : { detail: r.detail }),
			});
		}
	}
	/** @type {{route: string, predicate: string, verdict: string, reason?: string, detail?: string}[]} */
	const verdicts = [];
	for (const route of routeOrder) {
		for (const [id, key] of owned) {
			const hit = byCell.get(`${route}${KEY}${id}`);
			if (hit !== undefined) {
				verdicts.push(hit);
				continue;
			}
			const section = sections[key];
			verdicts.push({
				route,
				predicate: id,
				verdict: "NOT MEASURED",
				reason:
					section.awaitingFirstImport === undefined
						? `the \`${key}\` run did not reach this route — it covers ${section.covers}`
						: `the \`${key}\` section has never been imported (${section.awaitingFirstImport.since}): ${section.awaitingFirstImport.why}`,
			});
		}
	}
	return verdicts;
}

// ── the rubric is the predicate universe ─────────────────────────────────────────────────────

/**
 * The predicates RUBRIC.md defines, read out of its own tables.
 *
 * DERIVED, not typed. A hand-kept list of what a report covers stops covering silently, and this
 * file's whole subject is a rubric whose own stated count was wrong three different ways at once:
 * the header said twenty-six, the seeding commit said 25, and the tables define 33. Reading the
 * tables makes that class of drift impossible: add a row and the report's denominator moves.
 *
 * The stated count is checked against the rows for the same reason — it is the sentence a reader
 * quotes, so it is the one that must not be able to rot.
 *
 * @param {string} text RUBRIC.md
 * @returns {{stated: number, predicates: {id: string, family: string}[]}}
 */
export function parseRubric(text) {
	/** @type {{id: string, family: string}[]} */
	const predicates = [];
	/** @type {Set<string>} */
	const seen = new Set();
	for (const [i, line] of text.split("\n").entries()) {
		const m = line.match(/^\|\s*\*\*([STHFRB])(\d+)\*\*\s*\|/);
		if (m === null) continue;
		const id = `${m[1]}${m[2]}`;
		if (seen.has(id)) {
			throw new Error(`${RUBRIC}:${i + 1}: ${id} is defined twice. Two rows for one predicate is two verdict definitions.`);
		}
		seen.add(id);
		predicates.push({ id, family: m[1] });
	}
	if (predicates.length === 0) {
		throw new Error(
			`${RUBRIC}: no predicate rows (\`| **S1** | …\`) found. That is a broken read of the rubric, ` +
				`not a rubric with nothing in it — every score below would have an empty denominator.`,
		);
	}
	const count = text.match(/\*\*(\d+) predicates\*\*/);
	if (count === null) {
		throw new Error(
			`${RUBRIC}: does not state its own predicate count as \`**N predicates**\`. The count is the ` +
				`sentence readers quote; it is checked against the tables so that it cannot rot.`,
		);
	}
	const stated = Number(count[1]);
	if (stated !== predicates.length) {
		throw new Error(
			`${RUBRIC}: says **${stated} predicates** and its tables define ${predicates.length}. ` +
				`Fix the sentence, or the row that was added without one.`,
		);
	}
	return { stated, predicates };
}

/**
 * Split the rubric's predicates three ways, and refuse anything that does not land in exactly one.
 *
 * Both directions are checked. A rubric row missing from every table means a predicate silently
 * dropped out of the report; a table entry naming a predicate the rubric does not define means the
 * report is describing something that no longer exists.
 *
 * @param {{id: string, family: string}[]} rubricPredicates
 * @param {string[]} scoredHere
 * @param {Record<string, {kind: string, owner: string, why: string}>} notScored
 */
export function partitionPredicates(rubricPredicates, scoredHere, notScored) {
	const defined = new Set(rubricPredicates.map((p) => p.id));
	/** @type {string[]} */
	const problems = [];

	for (const id of scoredHere) {
		if (!defined.has(id)) problems.push(`${id} is scored by this report and RUBRIC.md does not define it.`);
		if (id in notScored) problems.push(`${id} is both scored here and declared not-scored. It cannot be both.`);
	}
	for (const id of Object.keys(notScored)) {
		if (!defined.has(id)) problems.push(`${id} is declared not-scored and RUBRIC.md does not define it.`);
	}
	const scored = new Set(scoredHere);
	for (const p of rubricPredicates) {
		if (scored.has(p.id) || p.id in notScored) continue;
		problems.push(
			`${p.id} is defined by RUBRIC.md and this report neither scores it nor declares why not. ` +
				`Add it to the scored set, or to NOT_SCORED_STATICALLY with its owner — a predicate that falls ` +
				`out of the report silently is the failure this table exists to prevent.`,
		);
	}
	if (problems.length > 0) {
		throw new Error(`the predicate partition is broken:\n  - ${problems.join("\n  - ")}`);
	}
	return {
		scored: [...scored],
		live: Object.keys(notScored).filter((k) => notScored[k].kind === "live"),
		build: Object.keys(notScored).filter((k) => notScored[k].kind === "build"),
		none: Object.keys(notScored).filter((k) => notScored[k].kind === "none"),
	};
}

// ── module closures ──────────────────────────────────────────────────────────────────────────

/** Extensions a module graph may traverse. A `.json` or `.css` import resolves and stops. */
const CODE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * One import specifier per match, over COMMENT-STRIPPED source.
 *
 * `import(` is included so `next/dynamic(() => import("@/components/x"))` is followed — a lazily
 * mounted panel is still something the page renders. `require(` is included for the same reason
 * and finds nothing in the console today.
 */
const SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/g;

/**
 * Resolve one specifier the way the console's `moduleResolution: "bundler"` + `@/*` alias does.
 *
 * Anything that is not `@/…` or relative is EXTERNAL and is not followed: `@repo/ui`, `react`,
 * `next/*` are outside the guard's scope by construction, so following them would add files no
 * matcher looks at.
 *
 * A `@/…` or relative specifier that resolves to nothing RAISES. That is the loud direction on
 * purpose — the alternative is a page whose closure quietly lost a subtree, which reads exactly
 * like a page with no findings in it. Measured on `dev`: 0 unresolvable specifiers over the union
 * of all 40 route closures and every layout chain.
 *
 * @param {string} spec
 * @param {string} fromFile absolute
 * @param {(p: string) => "file"|"dir"|null} kindOf
 * @returns {{kind: "external"} | {kind: "code", file: string} | {kind: "asset", file: string}}
 */
export function resolveSpecifier(spec, fromFile, kindOf, consoleDir = CONSOLE_DIR) {
	/** @type {string} */
	let base;
	if (spec.startsWith("@/")) base = path.join(consoleDir, spec.slice(2));
	else if (spec.startsWith("./") || spec.startsWith("../")) base = path.resolve(path.dirname(fromFile), spec);
	else return { kind: "external" };

	for (const ext of CODE_EXTS) if (kindOf(base + ext) === "file") return { kind: "code", file: base + ext };
	if (kindOf(base) === "dir") {
		for (const ext of CODE_EXTS) {
			const idx = path.join(base, `index${ext}`);
			if (kindOf(idx) === "file") return { kind: "code", file: idx };
		}
	}
	if (kindOf(base) === "file") return { kind: "asset", file: base };
	throw new Error(
		`${fromFile}: cannot resolve \`${spec}\`. A module graph that quietly loses a subtree reads ` +
			`exactly like a page with no findings in it, so this raises rather than skipping.`,
	);
}

/**
 * Every console module transitively reachable from `entries`, as repo-relative POSIX paths.
 *
 * @param {string[]} entries absolute paths
 * @param {{readFile: (p: string) => string, kindOf: (p: string) => "file"|"dir"|null, repoRoot?: string, consoleDir?: string}} io
 * @returns {Set<string>}
 */
export function moduleClosure(entries, io) {
	const repoRoot = io.repoRoot ?? REPO_ROOT;
	const consoleDir = io.consoleDir ?? CONSOLE_DIR;
	/** @type {Set<string>} */
	const seen = new Set();
	const stack = [...entries];
	while (stack.length > 0) {
		const file = stack.pop();
		if (seen.has(file)) continue;
		seen.add(file);
		const { lines, unterminated } = stripCommentLines(io.readFile(file));
		if (unterminated) {
			throw new Error(
				`${file}: a block comment is still open at EOF. Everything after the opener was blanked, ` +
					`so this module's imports have NOT been read — refusing rather than reporting a short closure.`,
			);
		}
		const src = lines.join("\n");
		SPECIFIER.lastIndex = 0;
		let m;
		while ((m = SPECIFIER.exec(src)) !== null) {
			const hit = resolveSpecifier(m[1], file, io.kindOf, consoleDir);
			if (hit.kind === "code" && !seen.has(hit.file)) stack.push(hit.file);
		}
	}
	return new Set([...seen].map((f) => path.relative(repoRoot, f).split(path.sep).join("/")).sort());
}

// ── the shared-surface guard, read through a child process ───────────────────────────────────

const SENTINEL = "---audit-report-json---";

/**
 * `scan()` and `parseAllowlist()` from `scripts/check-shared-surface.mjs`, without that module's
 * import-time guard running in this process. See the header for why this is a child.
 *
 * @param {string} repoRoot
 * @returns {{findings: {rule: string, file: string, line: number, text: string}[], census: [string, number][], unterminated: string[], baseline: number, debt: number, entries: {section: string, path: string, hits: number, kind: string|null}[]}}
 */
export function readSharedSurface(repoRoot) {
	const moduleUrl = pathToFileURL(path.join(repoRoot, SHARED_SURFACE)).href;
	const script = [
		// argv[1] is deliberately NOT this module's path: today `check-shared-surface.mjs` dispatches
		// on `argv.includes("--self-test")` and takes the self-test branch, which RETURNS instead of
		// scanning; if it ever gains the entrypoint guard every other script here has, argv[1] fails
		// to resolve to it and the module runs nothing at import. Both outcomes are safe. What is not
		// safe — the default branch running the real check and calling process.exit(1) — needs argv
		// to carry neither, which is the one shape this line rules out.
		`process.argv = [process.argv[0], "audit-report-child", "--self-test"];`,
		`const m = await import(${JSON.stringify(moduleUrl)});`,
		`const fs = await import("node:fs");`,
		`const p = await import("node:path");`,
		`const ROOT = ${JSON.stringify(repoRoot)};`,
		`const readFile = (f) => fs.readFileSync(p.join(ROOT, f), "utf8");`,
		`const listDir = (dir) => {`,
		`  let entries;`,
		`  try { entries = fs.readdirSync(p.join(ROOT, dir), { withFileTypes: true }); }`,
		`  catch (err) { if (err && err.code === "ENOTDIR") return []; throw err; }`,
		`  return entries.filter((e) => e.isDirectory() || e.isFile()).map((e) => e.name);`,
		`};`,
		`const scanned = m.scan(readFile, listDir);`,
		`const list = m.parseAllowlist(readFile(${JSON.stringify(ALLOWLIST)}));`,
		`process.stdout.write("\\n" + ${JSON.stringify(SENTINEL)} + "\\n" + JSON.stringify({`,
		`  findings: scanned.findings.map((f) => ({ rule: f.rule, file: f.file, line: f.line, text: f.text })),`,
		`  census: [...scanned.census],`,
		`  unterminated: [...scanned.unterminated],`,
		`  baseline: list.baseline,`,
		`  debt: list.debt,`,
		`  entries: list.entries.map((e) => ({ section: e.section, path: e.path, hits: e.hits, kind: e.kind })),`,
		`}));`,
	].join("\n");

	/** @type {string} */
	let out;
	try {
		out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: repoRoot,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (err) {
		throw new Error(
			`could not read ${SHARED_SURFACE}: the child exited ${err.status ?? "abnormally"}.\n` +
				`This is the shared-surface guard refusing to hand over a scan — its own fixture suite is ` +
				`the precondition of this report, and a scoreboard over a broken matcher is worse than none.\n` +
				`--- child stderr ---\n${String(err.stderr ?? "").trim()}\n${String(err.stdout ?? "").trim()}`,
		);
	}
	const at = out.indexOf(SENTINEL);
	if (at === -1) {
		throw new Error(
			`could not read ${SHARED_SURFACE}: the child exited 0 but emitted no \`${SENTINEL}\`. It has ` +
				`changed shape — the exported \`scan\`/\`parseAllowlist\` were not reached.\n--- child output ---\n${out.trim()}`,
		);
	}
	return JSON.parse(out.slice(at + SENTINEL.length));
}

/**
 * The vacuity controls this file computes for ITSELF, from the scan's own census.
 *
 * They duplicate what `check-shared-surface.mjs`'s `check()` asserts, on purpose: `check()` is not
 * what the child runs, and this report must not be able to conclude "no findings" from "read no
 * files" if the arrangement above ever stops running the guard's self-test.
 *
 * @param {[string, number][]} census keys are `scopeId SEP root SEP ext`
 * @param {string[]} unterminated
 * @returns {string[]} one line per problem
 */
export function scanVacuityProblems(census, unterminated) {
	/** @type {string[]} */
	const problems = [];
	if (census.length === 0) problems.push("the shared-surface scan reported an EMPTY census — it examined no scope at all.");
	/** @type {Map<string, Map<string, number>>} */
	const byScope = new Map();
	for (const [key, n] of census) {
		// The guard joins `scopeId`, `root` and `ext` with a control character it does not export.
		// Splitting on the CLASS, and refusing anything that is not three parts, means a change of
		// separator becomes the loud failure below rather than two silently mis-parsed axes — a
		// hand-copied constant that stopped matching would read as "every axis is fine".
		const parts = key.split(CONTROL_CHAR);
		if (parts.length !== 3) {
			problems.push(
				`the shared-surface census key ${JSON.stringify(key)} is not \`scope SEP root SEP ext\` — ` +
					"the scan's shape changed, so neither the root axis nor the extension axis can be read.",
			);
			continue;
		}
		const [scopeId, root, ext] = parts;
		if (!byScope.has(scopeId)) byScope.set(scopeId, new Map());
		const axes = byScope.get(scopeId);
		axes.set(`root ${root}`, (axes.get(`root ${root}`) ?? 0) + n);
		axes.set(`ext ${ext}`, (axes.get(`ext ${ext}`) ?? 0) + n);
	}
	for (const [scopeId, axes] of byScope) {
		for (const [axis, n] of axes) {
			if (n === 0) problems.push(`the \`${scopeId}\` scope examined ZERO files for \`${axis}\` — the scan is broken, not the tree.`);
		}
	}
	for (const f of unterminated) {
		problems.push(`${f}: an unterminated block comment — the guard blanked the rest of the file, so it has not read it.`);
	}
	return problems;
}

// ── the derived view ─────────────────────────────────────────────────────────────────────────

/** PASS ÷ (PASS + FAIL). N/A leaves the denominator — RUBRIC.md, "How a predicate is scored". */
export function scoreOf(pass, fail) {
	const denom = pass + fail;
	return denom === 0 ? null : pass / denom;
}

/**
 * Build everything both renderers need, from inputs that are all injectable so `--self-test` can
 * drive the whole pipeline over a fixture rather than over the console.
 *
 * @param {object} input
 * @param {{scored: Record<string, {pass: string[], fail: {route: string, detail: string}[], na: Record<string, string[]>}>, totals: {routes: number, redirectOnly: number, real: number}, manifest: {routes: object[]}}} input.run
 * @param {{id: string, family: string}[]} input.rubricPredicates
 * @param {{findings: {rule: string, file: string, line: number, text: string}[], entries: {section: string, path: string, hits: number, kind: string|null}[], baseline: number, debt: number}} input.surface
 * @param {Map<string, Set<string>>} input.pageClosures  route → repo-relative files
 * @param {Set<string>} input.chromeClosure  every file reachable from a layout chain
 * @param {ReturnType<typeof parseLive>} input.live  the committed live records, both sections
 * @param {{route: string, predicate: string, verdict: string, reason?: string, detail?: string}[]} input.filterVerdicts
 *   family F, from `scripts/check-filter-standard.mjs`. Passed in rather than computed here for
 *   the same reason every other input is: `--self-test` drives the whole pipeline over a fixture.
 * @param {typeof LIVE_DEBT} [input.liveDebt]  injectable so `--self-test` can drive both directions
 */
export function buildView({ run, rubricPredicates, surface, pageClosures, chromeClosure, live, filterVerdicts, liveDebt = LIVE_DEBT, behaviourLedger = BEHAVIOUR_LEDGER, publicRoutes = [] }) {
	// The F ids come from the RUBRIC, not from a constant. `check-filter-standard.mjs` exports its
	// own F1–F7 list and using it here would make this file agree with that one instead of with the
	// rubric — and the rubric is the predicate universe every other family is partitioned against.
	//
	// MINUS the live rows (#4278). F8–F10 are family F and are measured in a browser, so they are
	// joined from the live file like every other live predicate; taking "every F row" here would hand
	// them to the static join, which has no verdict for them and would refuse the whole report.
	const filterIds = rubricPredicates.filter((p) => p.family === "F" && !(p.id in NOT_SCORED_STATICALLY)).map((p) => p.id);
	const scoredIds = [...ROUTE_STATE_PREDICATES, ...Object.values(RULE_PREDICATE), ...filterIds];
	partitionPredicates(rubricPredicates, scoredIds, NOT_SCORED_STATICALLY);
	const liveIds = livePredicateSections();

	// Every rule id the tree or the allowlist actually names must be accounted for. A matcher whose
	// findings map to no predicate and are not declared unmapped would otherwise vanish.
	const known = new Set([...Object.keys(RULE_PREDICATE), ...Object.keys(RULES_WITHOUT_A_PREDICATE)]);
	const observed = new Set([...surface.findings.map((f) => f.rule), ...surface.entries.map((e) => e.section)]);
	const stray = [...observed].filter((id) => !known.has(id)).sort();
	if (stray.length > 0) {
		throw new Error(
			`shared-surface rule(s) ${stray.join(", ")} are neither mapped to a rubric predicate nor ` +
				`declared unmapped. Add each to RULE_PREDICATE or to RULES_WITHOUT_A_PREDICATE with its ` +
				`reason — a matcher whose findings fall out of this report must not be able to do so quietly.`,
		);
	}

	// ── which occurrences a `reason:` entry excuses ────────────────────────────────────────────
	// A `lifts:` (debt) entry excuses NOTHING: it is measured drift a named lane will remove, and
	// RUBRIC.md says a page scores FAIL on H8 today for exactly that reason.
	/** @type {Map<string, number>} rule + KEY + file → occurrences a recorded DECISION covers */
	const excused = new Map();
	for (const e of surface.entries) {
		if (e.kind !== "decision") continue;
		const key = `${e.section}${KEY}${e.path}`;
		excused.set(key, (excused.get(key) ?? 0) + e.hits);
	}
	/** @type {Map<string, {rule: string, file: string, hits: number}>} unexcused occurrences per rule+file */
	const unexcused = new Map();
	/** @type {Map<string, number>} */
	const perRuleTotal = new Map();
	/** @type {Map<string, number>} */
	const perRuleExcused = new Map();
	for (const f of surface.findings) {
		const key = `${f.rule}${KEY}${f.file}`;
		perRuleTotal.set(f.rule, (perRuleTotal.get(f.rule) ?? 0) + 1);
		const row = unexcused.get(key) ?? { rule: f.rule, file: f.file, hits: 0 };
		row.hits += 1;
		unexcused.set(key, row);
	}
	for (const [key, row] of unexcused) {
		const cover = Math.min(excused.get(key) ?? 0, row.hits);
		row.hits -= cover;
		perRuleExcused.set(row.rule, (perRuleExcused.get(row.rule) ?? 0) + cover);
		if (row.hits === 0) unexcused.delete(key);
	}

	// ── verdicts ──────────────────────────────────────────────────────────────────────────────
	/** @type {{route: string, predicate: string, verdict: "PASS"|"FAIL"|"N/A"|"NOT MEASURED", reason?: string, detail?: string}[]} */
	const verdicts = [];
	const routeOrder = run.manifest.routes.map((r) => r.route);

	// The live half, joined onto the same route set. A cell no artifact carries becomes NOT
	// MEASURED here rather than disappearing — see `joinLive()`.
	const liveVacuity = liveVacuityProblems(live, routeOrder);
	if (liveVacuity.length > 0) {
		throw new Error(
			`the live audit records did not measure the console:\n  - ${liveVacuity.join("\n  - ")}\n` +
				`Refresh them with \`--import-live\`. An empty live artifact must never score as a clean board.`,
		);
	}
	verdicts.push(...joinLive(live, routeOrder));

	// ── family F, joined on the same route set ────────────────────────────────────────────────
	// Checked to be TOTAL over (route × F predicate) before a single one is counted. A missing cell
	// would leave that predicate's denominator quietly short — the same page-shaped hole the live
	// half fills with NOT MEASURED — and a duplicate would count one verdict twice. Both are loud.
	/** @type {Set<string>} */
	const filterCells = new Set();
	for (const v of filterVerdicts) {
		const key = `${v.route}${KEY}${v.predicate}`;
		if (filterCells.has(key)) throw new Error(`the filter-standard verdicts carry ${v.predicate} on ${v.route} twice.`);
		filterCells.add(key);
		if (!filterIds.includes(v.predicate)) throw new Error(`the filter-standard verdicts carry ${v.predicate}, which RUBRIC.md's F family does not define.`);
		if (!routeOrder.includes(v.route)) throw new Error(`the filter-standard verdicts carry route ${v.route}, which the manifest does not.`);
	}
	for (const route of routeOrder) {
		for (const id of filterIds) {
			if (filterCells.has(`${route}${KEY}${id}`)) continue;
			throw new Error(
				`the filter-standard verdicts have no cell for ${id} on ${route}. A predicate with a hole in it ` +
					"scores a short denominator, which reads as a higher score rather than as a missing measurement.",
			);
		}
	}
	verdicts.push(...filterVerdicts);

	for (const id of ROUTE_STATE_PREDICATES) {
		const s = run.scored[id];
		for (const route of s.pass) verdicts.push({ route, predicate: id, verdict: "PASS" });
		for (const f of s.fail) verdicts.push({ route: f.route, predicate: id, verdict: "FAIL", detail: f.detail });
		for (const [reason, routes] of Object.entries(s.na)) {
			for (const route of routes) verdicts.push({ route, predicate: id, verdict: "N/A", reason });
		}
	}

	for (const route of routeOrder) {
		const surfaceFiles = pageClosures.get(route) ?? new Set();
		for (const [ruleId, predicate] of Object.entries(RULE_PREDICATE)) {
			/** @type {{file: string, hits: number}[]} */
			const hits = [];
			for (const file of surfaceFiles) {
				const row = unexcused.get(`${ruleId}${KEY}${file}`);
				if (row !== undefined) hits.push({ file, hits: row.hits });
			}
			hits.sort((a, b) => (b.hits - a.hits) || a.file.localeCompare(b.file));
			if (hits.length === 0) {
				verdicts.push({ route, predicate, verdict: "PASS" });
				continue;
			}
			const total = hits.reduce((n, h) => n + h.hits, 0);
			verdicts.push({
				route,
				predicate,
				verdict: "FAIL",
				detail: `${total} occurrence(s) in ${hits.length} file(s), worst ${hits[0].file} (${hits[0].hits})`,
			});
		}
	}
	verdicts.sort((a, b) => a.route.localeCompare(b.route) || a.predicate.localeCompare(b.predicate));

	// ── tallies ───────────────────────────────────────────────────────────────────────────────
	/** @type {Record<string, {family: string, instrument: string, section: string|null, owner: string|null, debt: string|null, pass: number, fail: number, na: number, notMeasured: number, naReasons: Record<string, number>, notMeasuredReasons: Record<string, number>, score: number|null}>} */
	const predicates = {};
	for (const p of rubricPredicates) {
		const notScored = NOT_SCORED_STATICALLY[p.id];
		predicates[p.id] = {
			family: p.family,
			instrument: notScored === undefined
				? ROUTE_STATE_PREDICATES.includes(p.id)
					? "check-route-states"
					: p.family === "F"
						? "check-filter-standard"
						: "check-shared-surface"
				: notScored.kind,
			section: notScored?.section ?? null,
			owner: notScored?.owner ?? null,
			debt: liveDebt[p.id]?.owner ?? null,
			pass: 0,
			fail: 0,
			na: 0,
			notMeasured: 0,
			naReasons: {},
			notMeasuredReasons: {},
			score: null,
		};
	}
	for (const v of verdicts) {
		const row = predicates[v.predicate];
		if (v.verdict === "PASS") row.pass += 1;
		else if (v.verdict === "FAIL") row.fail += 1;
		else if (v.verdict === "NOT MEASURED") {
			// NEVER folded into `na`. An N/A is a claim about the page; this is a claim about the
			// instrument, and a column that absorbed it would let a broken instrument read as a page
			// the predicate does not apply to — #3854's whole argument.
			row.notMeasured += 1;
			row.notMeasuredReasons[v.reason] = (row.notMeasuredReasons[v.reason] ?? 0) + 1;
		} else {
			row.na += 1;
			row.naReasons[v.reason] = (row.naReasons[v.reason] ?? 0) + 1;
		}
	}
	// `score = PASS / (PASS + FAIL)` — a withheld verdict leaves the denominator exactly as an N/A
	// does, so a predicate withheld everywhere scores null and never 1.
	for (const row of Object.values(predicates)) row.score = scoreOf(row.pass, row.fail);

	// ── the public routes, signed out (#9379) ─────────────────────────────────────────────────
	// Joined and tallied on their own: they are a different route set measured with no persona, so
	// they move no private route's score — but their FAILs answer to the same debt ledger below.
	const publicVerdicts = joinPublic(live.public ?? { runKey: "", records: [] }, publicRoutes);
	/** @type {Record<string, {pass: number, fail: number, na: number, notMeasured: number, notMeasuredReasons: Record<string, number>, score: number|null}>} */
	const publicPredicates = {};
	for (const id of PUBLIC_SECTION.predicates) publicPredicates[id] = { pass: 0, fail: 0, na: 0, notMeasured: 0, notMeasuredReasons: {}, score: null };
	for (const v of publicVerdicts) {
		const row = publicPredicates[v.predicate];
		if (v.verdict === "PASS") row.pass += 1;
		else if (v.verdict === "FAIL") row.fail += 1;
		else if (v.verdict === "NOT MEASURED") {
			row.notMeasured += 1;
			row.notMeasuredReasons[v.reason] = (row.notMeasuredReasons[v.reason] ?? 0) + 1;
		} else row.na += 1;
	}
	for (const row of Object.values(publicPredicates)) row.score = scoreOf(row.pass, row.fail);

	// ── the live debt ledger, checked in BOTH directions ──────────────────────────────────────
	/** @type {string[]} */
	const debtProblems = [];
	for (const id of liveIds.keys()) {
		// Family B is held per ROUTE, by `BEHAVIOUR_LEDGER` below — never here.
		if (LEDGERED.has(id)) continue;
		const fails = predicates[id].fail + (publicPredicates[id]?.fail ?? 0);
		if (fails > 0 && liveDebt[id] === undefined) {
			debtProblems.push(
				`${id} FAILS on ${fails} route(s) and no LIVE_DEBT row owns it. RUBRIC.md's bargain for ` +
					`the live half is that nothing is suppressed: what still fails becomes recorded debt naming its owner.`,
			);
		}
		if (fails === 0 && liveDebt[id] !== undefined) {
			debtProblems.push(
				`${id} has a LIVE_DEBT row (${liveDebt[id].owner}) and now FAILS nowhere. Delete the row in ` +
					`the same commit as the fix — a debt ledger nobody is forced to shrink stops being true.`,
			);
		}
	}
	for (const id of Object.keys(liveDebt)) {
		if (!liveIds.has(id)) debtProblems.push(`LIVE_DEBT names ${id}, which is not a live predicate.`);
		if (LEDGERED.has(id)) debtProblems.push(`LIVE_DEBT names ${id}; family B's debt is per route, in BEHAVIOUR_LEDGER.`);
	}
	debtProblems.push(...behaviourLedgerProblems(verdicts, behaviourLedger));
	if (debtProblems.length > 0) throw new Error(`the live debt ledger is out of date:\n  - ${debtProblems.join("\n  - ")}`);

	// ── per route, per family ─────────────────────────────────────────────────────────────────
	/** @type {Map<string, {route: string, redirectOnly: boolean, surfaceFiles: number, families: Record<string, {pass: number, fail: number, na: number, notMeasured: number, score: number|null, instrumented: number, of: number}>, overall: {pass: number, fail: number, na: number, notMeasured: number, score: number|null}}>} */
	const routes = new Map();
	const familyOf = Object.fromEntries(rubricPredicates.map((p) => [p.id, p.family]));
	const familySize = {};
	for (const p of rubricPredicates) familySize[p.family] = (familySize[p.family] ?? 0) + 1;
	// A LIVE predicate IS instrumented. Only `kind: "none"` is not — that distinction is the whole
	// point of the `—` cell, and counting the R family as un-instrumented after this unit landed
	// would render ten measured predicates as "nothing found".
	const familyInstrumented = {};
	for (const p of rubricPredicates) {
		const notScored = NOT_SCORED_STATICALLY[p.id];
		familyInstrumented[p.family] = (familyInstrumented[p.family] ?? 0) + (notScored === undefined || notScored.kind === "live" || notScored.kind === "build" ? 1 : 0);
	}
	for (const r of run.manifest.routes) {
		/** @type {Record<string, {pass: number, fail: number, na: number, notMeasured: number, score: number|null, instrumented: number, of: number}>} */
		const families = {};
		for (const key of Object.keys(FAMILIES)) {
			families[key] = { pass: 0, fail: 0, na: 0, notMeasured: 0, score: null, instrumented: familyInstrumented[key] ?? 0, of: familySize[key] ?? 0 };
		}
		routes.set(r.route, {
			route: r.route,
			redirectOnly: r.isRedirectOnly,
			surfaceFiles: (pageClosures.get(r.route) ?? new Set()).size,
			families,
			overall: { pass: 0, fail: 0, na: 0, notMeasured: 0, score: null },
		});
	}
	for (const v of verdicts) {
		const row = routes.get(v.route);
		const fam = row.families[familyOf[v.predicate]];
		const bucket =
			v.verdict === "PASS" ? "pass" : v.verdict === "FAIL" ? "fail" : v.verdict === "NOT MEASURED" ? "notMeasured" : "na";
		fam[bucket] += 1;
		row.overall[bucket] += 1;
	}
	for (const row of routes.values()) {
		for (const fam of Object.values(row.families)) fam.score = scoreOf(fam.pass, fam.fail);
		row.overall.score = scoreOf(row.overall.pass, row.overall.fail);
	}

	// ── reconciliation: every finding is accounted for, twice over ────────────────────────────
	const inSomePage = new Set();
	for (const files of pageClosures.values()) for (const f of files) inSomePage.add(f);
	// SEEDED WITH EVERY KNOWN RULE, not built from the findings. `data_table` and `stat_strip` find
	// nothing on this tree — #3717 and #3718 fixed the last of each — and a table built only from
	// findings would simply not have a row for them. "Found nothing" would then be rendered exactly
	// like "was not run", in the one section whose whole job is that they never look the same.
	/** @type {Record<string, {total: number, decision: number, debt: number, unlisted: number, inPageClosure: number, chromeOnly: number, sharedPackage: number, offTree: number, predicate: string|null, owner: string|null}>} */
	const byRule = {};
	for (const id of [...Object.keys(RULE_PREDICATE), ...Object.keys(RULES_WITHOUT_A_PREDICATE)]) {
		byRule[id] = {
			total: 0, decision: 0, debt: 0, unlisted: 0, inPageClosure: 0, chromeOnly: 0, sharedPackage: 0, offTree: 0,
			predicate: RULE_PREDICATE[id] ?? null,
			owner: RULES_WITHOUT_A_PREDICATE[id]?.owner ?? null,
		};
	}
	// PER OCCURRENCE, NOT PER FILE. The allowlist grants its exception per occurrence — an entry
	// says `hits: 2`, and a third occurrence in that file is new drift. Reading the ledger as "this
	// file is listed" would absorb that third one into `debt` and leave `unlisted` at 0, which is
	// the one column this section tells a reader to look at first. Verified by mutation: appending
	// one raw `<h2>` to an already-listed file must move `unlisted` from 0 to 1.
	/** @type {Map<string, {kind: string|null, left: number}>} */
	const listedBudget = new Map();
	for (const e of surface.entries) {
		const key = `${e.section}${KEY}${e.path}`;
		const prior = listedBudget.get(key);
		if (prior === undefined) listedBudget.set(key, { kind: e.kind, left: e.hits });
		else prior.left += e.hits;
	}
	/** @type {Map<string, number>} */
	const chromeFiles = new Map();
	/** @type {Map<string, number>} */
	const sharedPackageFiles = new Map();
	/** @type {Map<string, number>} */
	const offTreeFiles = new Map();
	for (const f of surface.findings) {
		const row = (byRule[f.rule] ??= {
			total: 0, decision: 0, debt: 0, unlisted: 0, inPageClosure: 0, chromeOnly: 0, sharedPackage: 0, offTree: 0,
			predicate: RULE_PREDICATE[f.rule] ?? null,
			owner: RULES_WITHOUT_A_PREDICATE[f.rule]?.owner ?? null,
		});
		row.total += 1;
		const budget = listedBudget.get(`${f.rule}${KEY}${f.file}`);
		if (budget !== undefined && budget.left > 0) {
			budget.left -= 1;
			if (budget.kind === "decision") row.decision += 1;
			else row.debt += 1;
		} else {
			row.unlisted += 1;
		}
		// A FINDING OUTSIDE `apps/console` IS ITS OWN BUCKET, AND IT IS TESTED FIRST.
		//
		// `offTree` carries a CLAIM — "no private page imports this" — and the closure earns that
		// claim by resolving every `@/…` and relative specifier from every `page.tsx`.
		// `resolveSpecifier` follows neither `@repo/*` nor any other bare specifier, by design and
		// with its own comment saying so, so no `packages/**` path can EVER land in `inSomePage` or
		// `chromeClosure` — and dropping one into `offTree` would assert unimportedness on evidence
		// the closure structurally cannot hold. Measured: `packages/ui/src/funnel-filter.tsx` is
		// imported by `components/evidence/evidence-filter-bar.tsx`, which a private evidence route
		// renders, and `packages/ui/src/field-help.tsx` by ten console components including every
		// `connectors/*-connection.tsx`. Both were being printed under "outside every private
		// route's module graph", alongside two genuinely dead design-project files — so a reader
		// triaging off that table would de-prioritise exactly the shared primitives the `shared_ui`
		// scope was added to reach, which is verbatim the outcome that scope exists to prevent.
		//
		// The `shared_ui` scope came in with #4309 and is the first time this guard reads a file
		// outside the console app; the test is the app boundary rather than a `packages/ui` literal,
		// so a second shared root does not silently re-open the hole.
		if (!f.file.startsWith(`${CONSOLE_REL}/`)) {
			row.sharedPackage += 1;
			sharedPackageFiles.set(f.file, (sharedPackageFiles.get(f.file) ?? 0) + 1);
		} else if (inSomePage.has(f.file)) row.inPageClosure += 1;
		else if (chromeClosure.has(f.file)) {
			row.chromeOnly += 1;
			chromeFiles.set(f.file, (chromeFiles.get(f.file) ?? 0) + 1);
		} else {
			row.offTree += 1;
			offTreeFiles.set(f.file, (offTreeFiles.get(f.file) ?? 0) + 1);
		}
	}

	return {
		totals: {
			...run.totals,
			predicates: rubricPredicates.length,
			scoredHere: scoredIds.length,
			live: liveIds.size,
			notInstrumented: Object.values(NOT_SCORED_STATICALLY).filter((v) => v.kind === "none").length,
			fromBuild: Object.values(NOT_SCORED_STATICALLY).filter((v) => v.kind === "build").length,
			publicRoutes: publicRoutes.length,
			findings: surface.findings.length,
			findingFiles: new Set(surface.findings.map((f) => f.file)).size,
			liveNotMeasured: verdicts.filter((v) => v.verdict === "NOT MEASURED").length,
		},
		ledgers: { baseline: surface.baseline, debt: surface.debt },
		live: {
			source: live.source,
			sections: Object.fromEntries(
				Object.entries(LIVE_SECTIONS).map(([key, section]) => [
					key,
					{
						artifact: section.artifact,
						spec: section.spec,
						persona: section.persona,
						org: section.org,
						covers: section.covers,
						predicates: [...liveIds].filter(([, k]) => k === key).map(([id]) => id),
						records: (live.sections[key]?.records ?? []).length,
						routes: new Set((live.sections[key]?.records ?? []).map((r) => r.route)).size,
					},
				]),
			),
			debt: Object.fromEntries(Object.entries(liveDebt).map(([id, d]) => [id, { owner: d.owner, why: d.why, fail: predicates[id].fail + (publicPredicates[id]?.fail ?? 0) }])),
			behaviourLedger: Object.entries(behaviourLedger)
				.flatMap(([route, rows]) =>
					Object.entries(rows).map(([predicate, row]) => ({
						route,
						predicate,
						...(row.lifts === undefined ? {} : { lifts: row.lifts }),
						...(row.reason === undefined ? {} : { reason: row.reason }),
						detail: verdicts.find((v) => v.route === route && v.predicate === predicate)?.detail ?? null,
					})),
				)
				.sort((a, b) => a.route.localeCompare(b.route) || a.predicate.localeCompare(b.predicate)),
		},
		predicates,
		routes: [...routes.values()].sort((a, b) => a.route.localeCompare(b.route)),
		verdicts,
		public: {
			artifact: PUBLIC_SECTION.artifact,
			spec: PUBLIC_SECTION.spec,
			persona: PUBLIC_SECTION.persona,
			covers: PUBLIC_SECTION.covers,
			predicates: [...PUBLIC_SECTION.predicates],
			records: (live.public?.records ?? []).length,
			routes: [...publicRoutes].sort(),
			tally: publicPredicates,
			verdicts: [...publicVerdicts].sort((a, b) => a.route.localeCompare(b.route) || a.predicate.localeCompare(b.predicate)),
		},
		reconciliation: {
			byRule,
			chromeOnlyFiles: [...chromeFiles].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0])).map(([file, hits]) => ({ file, hits })),
			sharedPackageFiles: [...sharedPackageFiles].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0])).map(([file, hits]) => ({ file, hits })),
			offTreeFiles: [...offTreeFiles].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0])).map(([file, hits]) => ({ file, hits })),
		},
	};
}

// ── rendering ────────────────────────────────────────────────────────────────────────────────

const pct = (v) => (v === null ? "—" : v.toFixed(2));
/**
 * One family cell.
 *
 * The states must not collapse into each other. A family with no instrument is `—`. A family whose
 * every predicate was N/A for this route is `all N/A` — a real answer, and not a zero. A family
 * whose every predicate was WITHHELD is `all withheld`, which is a statement about the instrument
 * and not about the page. Everything else is `PASS/scored · score`, with a `· n withheld` suffix
 * when some of the family's predicates were withheld and others were not — because a score over
 * three of seven predicates and a score over seven of seven must not read the same.
 */
const cell = (f) => {
	if (f.instrumented === 0) return "—";
	if (f.pass + f.fail === 0) {
		if (f.na === 0 && f.notMeasured === 0) return "—";
		if (f.na === 0) return `all withheld (${f.notMeasured})`;
		if (f.notMeasured === 0) return "all N/A";
		return `all N/A or withheld`;
	}
	return `${f.pass}/${f.pass + f.fail} · ${pct(f.score)}${f.notMeasured > 0 ? ` · ${f.notMeasured} withheld` : ""}`;
};

/**
 * A ROUTE's overall cell: the score, and ALWAYS how many of the 38 predicates were withheld.
 *
 * THE ZERO IS STATED, NOT LEFT AS AN ABSENCE, and that is the whole point of this function (#4901).
 * `cell()` above may omit its suffix, because a family cell already prints its own denominator —
 * `6/10` says outright that four predicates are not in the score. The overall column prints one
 * number and nothing else, so before this a `0.97` withholding four predicates and a `0.97`
 * withholding none rendered IDENTICALLY, and the reader had to notice a missing suffix to tell
 * them apart. A suffix that appears only when there is something to say is read as decoration the
 * day it is absent; this repo's recurring shape is that a withheld measurement looks exactly like
 * a clean one. So both states are spelled: `· 0 withheld of 38` is a measurement too.
 *
 * The denominator is the rubric's own predicate count rather than a literal, so adding a row to
 * RUBRIC.md moves it — the generator already refuses to run when that count and the tables
 * disagree.
 *
 * @param {{pass: number, fail: number, na: number, notMeasured: number, score: number|null}} o
 * @param {number} of the number of predicates the rubric defines
 */
const overallCell = (o, of) => `**${pct(o.score)}** · ${o.notMeasured} withheld of ${of}`;

/**
 * A `| file | occurrences |` table, or the sentence that says the bucket is empty.
 *
 * Both reconciliation buckets below are meant to reach zero, and both are introduced by a
 * paragraph ending in a colon — so a header row with no body under one reads as a rendering
 * failure rather than as the finished state.
 *
 * @param {{file: string, hits: number}[]} files
 * @returns {string[]} the markdown lines
 */
const tableOrNone = (files) =>
	files.length === 0
		? ["_None — every occurrence in this bucket has been lifted._"]
		: ["| file | occurrences |", "|---|---:|", ...files.map((f) => `| \`${f.file}\` | ${f.hits} |`)];

/** The generated region of `scoreboard.md`. No wall clock, no absolute path, no uncommitted input. */
export function renderScoreboard(view) {
	const L = [];
	const t = view.totals;

	L.push("## What this scored");
	L.push("");
	L.push(`**${t.routes} private routes** · ${t.redirectOnly} redirect-only · ${t.real} real pages.`);
	L.push(`**${t.publicRoutes ?? 0} public routes**, measured signed out — see *The public routes* below.`);
	L.push("");
	L.push(`RUBRIC.md defines **${t.predicates} predicates**. This report scores **${t.scoredHere + t.live}** of them —`);
	L.push(`${t.scoredHere} from the tree and ${t.live} from the committed live audit records.`);
	if ((t.fromBuild ?? 0) > 0) {
		L.push(`${t.fromBuild} ${t.fromBuild === 1 ? "is" : "are"} measured from the console's BUILD output in CI and not joined per route here (see the instrument table).`);
	}
	L.push(`${t.notInstrumented} ${t.notInstrumented === 1 ? "has" : "have"} no instrument anywhere today.`);
	L.push("");
	L.push("| source | what it contributes |");
	L.push("|---|---|");
	L.push("| `scripts/lib/console-routes.mjs` | the route set — the denominator of every number below |");
	L.push("| `scripts/check-route-states.mjs` | S1–S4, T1–T4, per route |");
	L.push(`| \`${ROUTE_STATES_BASELINE}\` | the ratchet those eight predicates are held to |`);
	L.push("| `scripts/check-shared-surface.mjs` | every H-family occurrence, per file |");
	L.push("| `scripts/check-filter-standard.mjs` | F1–F6 per filter SURFACE, joined to the routes whose closure reaches it |");
	L.push(`| \`${F7_TEST_PATH}\` | F7 — the behaviour RUBRIC.md says a matcher cannot answer |`);
	L.push(`| \`${ALLOWLIST}\` | which occurrences are a recorded decision (\`baseline: ${view.ledgers.baseline}\`) and which are measured drift (\`debt: ${view.ledgers.debt}\`) |`);
	L.push(`| \`${LIVE_JSON}\` | T5–T7, R1–R8, F8–F10 and B1–B5 as MEASURED, imported from a CI run of the Playwright \`audit\` and \`audit-interaction\` projects |`);
	L.push(`| \`${RUBRIC}\` | the predicate set itself, read out of its own tables |`);
	L.push("");

	// ── instrument inventory ──────────────────────────────────────────────────────────────────
	L.push("## Which predicates have an instrument");
	L.push("");
	L.push("An un-instrumented predicate is rendered `—` everywhere below, never as a pass and never");
	L.push("omitted. The generator refuses to run unless every rubric predicate lands in exactly one row");
	L.push("of this table. A **live** predicate is instrumented: it is measured in a browser by the");
	L.push("Playwright `audit` project and joined in from the committed records, not inferred from the tree.");
	L.push("");
	L.push("| family | predicates | static | live | build | no instrument |");
	L.push("|---|---:|---:|---:|---:|---:|");
	const famRows = Object.entries(FAMILIES).map(([key, label]) => {
		const ids = Object.entries(view.predicates).filter(([, p]) => p.family === key);
		return {
			key,
			label,
			all: ids.length,
			here: ids.filter(([, p]) => ["check-route-states", "check-shared-surface", "check-filter-standard"].includes(p.instrument)).length,
			live: ids.filter(([, p]) => p.instrument === "live").length,
			build: ids.filter(([, p]) => p.instrument === "build").length,
			none: ids.filter(([, p]) => p.instrument === "none").length,
		};
	});
	for (const r of famRows) L.push(`| **${r.key}** — ${r.label} | ${r.all} | ${r.here} | ${r.live} | ${r.build} | ${r.none} |`);
	L.push(`| **total** | ${t.predicates} | ${t.scoredHere} | ${t.live} | ${t.fromBuild ?? 0} | ${t.notInstrumented} |`);
	L.push("");
	for (const [id, meta] of Object.entries(NOT_SCORED_STATICALLY)) {
		if (meta.kind !== "build") continue;
		L.push(`**${id}** is measured from the build: ${meta.why} Its instrument is ${meta.owner}; the verdicts are in that job's summary.`);
		L.push("");
	}
	// The count is DERIVED. It read "the un-instrumented eight" while seven of those eight were
	// being instrumented in the very PR that changed the table above it — a sentence a reader
	// quotes must not be able to rot, which is the same rule `parseRubric` applies to the rubric's
	// own stated count.
	// ZERO has its own sentence and NO table: "The un-instrumented 0, each with the issue that owns
	// it:" over an empty table reads as a rendering defect, and a reader who meets one stops
	// trusting the sentences around it. The table comes back the moment a row lands in the bucket.
	if (t.notInstrumented === 0) {
		L.push("Every predicate has an instrument; nothing below is rendered `—` for want of one. H3 was the last without, until #3797.");
		L.push("");
	} else {
		L.push(
			t.notInstrumented === 1
				? "The un-instrumented one, with the issue that owns it:"
				: `The un-instrumented ${t.notInstrumented}, each with the issue that owns it:`,
		);
		L.push("");
		L.push("| id | owner | what is not being measured |");
		L.push("|---|---|---|");
		for (const [id, meta] of Object.entries(NOT_SCORED_STATICALLY)) {
			if (meta.kind !== "none") continue;
			L.push(`| **${id}** | ${meta.owner} | ${meta.why} |`);
		}
		L.push("");
	}

	// ── the live half ─────────────────────────────────────────────────────────────────────────
	const sectionCount = Object.keys(view.live.sections).length;
	L.push(`## The live half — ${sectionCount} artifacts, ${sectionCount} questions, never pooled`);
	L.push("");
	L.push("T5–T7, R1–R8, F8–F10 and B1–B5 are measured in a browser, not read off the tree. The records below were");
	L.push(`imported from **${view.live.source.run}** at commit \`${view.live.source.commit}\` and committed to`);
	L.push(`\`${LIVE_JSON}\`; refresh them with \`--import-live\`. They come from **${sectionCount} files, joined and never`);
	L.push("pooled** — `e2e/audit/report.ts` records what pooling them cost, and the split is checked here:");
	L.push("each section declares the predicates it may carry, and a record in the wrong one refuses to parse.");
	L.push("");
	L.push("| section | artifact | persona | organisation | predicates | records | routes |");
	L.push("|---|---|---|---|---|---:|---:|");
	for (const [key, sec] of Object.entries(view.live.sections)) {
		L.push(
			`| \`${key}\` | \`${sec.artifact}\` | ${sec.persona} | ${sec.org} | ${sec.predicates.join(", ")} | ` +
				`${sec.records} | ${sec.routes} |`,
		);
	}
	L.push("");
	L.push("**A cell no artifact carries is `NOT MEASURED`, never N/A and never a pass.** An N/A is a claim");
	L.push("about the page — RUBRIC.md's rule 2 requires it to be derivable from the route record — and");
	L.push("\"the instrument did not reach this route\" is a claim about the instrument. It gets its own column");
	L.push("below and is never folded into N/A; `score` stays `PASS ÷ (PASS + FAIL)`, so a withheld verdict");
	L.push("leaves the denominator and a predicate withheld everywhere scores `—`, never `1.00`.");
	L.push("");
	const withheld = Object.entries(view.predicates)
		.filter(([, p]) => p.instrument === "live" && p.notMeasured > 0)
		.flatMap(([id, p]) => Object.entries(p.notMeasuredReasons).map(([reason, n]) => ({ id, reason, n })))
		.sort((a, b) => a.id.localeCompare(b.id) || a.reason.localeCompare(b.reason));
	L.push("| withheld | routes | why the instrument did not answer |");
	L.push("|---|---:|---|");
	if (withheld.length === 0) {
		L.push("| — | 0 | every live predicate was measured on every route |");
	} else {
		for (const w of withheld) L.push(`| **${w.id}** | ${w.n} | ${w.reason} |`);
	}
	L.push("");
	L.push("**Nothing is suppressed.** R5, R6 and R7 declare no N/A reason at all, so an N/A on one of them");
	L.push("is a parse error rather than a verdict. What still fails is recorded debt with an owner, and the");
	L.push("generator checks that ledger in both directions — a row that stops being true fails the build as");
	L.push("loudly as a missing one:");
	L.push("");
	L.push("| predicate | FAIL | owner | what is failing |");
	L.push("|---|---:|---|---|");
	const debtRows = Object.entries(view.live.debt).sort(([a], [b]) => a.localeCompare(b));
	if (debtRows.length === 0) {
		L.push("| — | 0 | — | no live predicate fails on any route |");
	} else {
		for (const [id, d] of debtRows) L.push(`| **${id}** | ${d.fail} | ${d.owner} | ${d.why} |`);
	}
	L.push("");
	L.push("**Family B is held per ROUTE** (`BEHAVIOUR_LEDGER`), because every page lane fixes B1–B5 on its own");
	L.push("routes and a per-predicate row could never shrink one lane at a time. A row is either `lifts` — measured");
	L.push("debt the named issue removes — or `reason` — a decision that the route is built this way. Checked in both");
	L.push("directions, like the table above:");
	L.push("");
	L.push("| route | predicate | ledger | what fails |");
	L.push("|---|---|---|---|");
	if (view.live.behaviourLedger.length === 0) {
		L.push("| — | — | — | no family-B predicate fails on any route |");
	} else {
		for (const row of view.live.behaviourLedger) {
			const ledger = row.lifts !== undefined ? `lifts ${row.lifts}` : `reason: ${row.reason}`;
			L.push(`| \`${row.route}\` | **${row.predicate}** | ${ledger} | ${row.detail ?? "—"} |`);
		}
	}
	L.push("");

	// ── per predicate ─────────────────────────────────────────────────────────────────────────
	L.push("## Per predicate");
	L.push("");
	L.push("`score = PASS ÷ (PASS + FAIL)`. N/A leaves the denominator, so the N/A column is first-class:");
	L.push("a predicate whose N/A count grows is a predicate being escaped. `NOT MEASURED` leaves it too, and");
	L.push("has a column of its own for the same reason — it is a fact about the instrument, not about a page.");
	L.push("");
	L.push("| id | family | instrument | PASS | FAIL | N/A | NOT MEASURED | score | N/A reasons |");
	L.push("|---|---|---|---:|---:|---:|---:|---:|---|");
	const order = Object.keys(FAMILIES);
	const ids = Object.keys(view.predicates).sort((a, b) => {
		const fa = order.indexOf(view.predicates[a].family);
		const fb = order.indexOf(view.predicates[b].family);
		return fa - fb || Number(a.slice(1)) - Number(b.slice(1));
	});
	for (const id of ids) {
		const p = view.predicates[id];
		const instrument =
			p.instrument === "check-route-states" ? "`check-route-states`"
			: p.instrument === "check-shared-surface" ? "`check-shared-surface`"
			: p.instrument === "check-filter-standard" ? "`check-filter-standard`"
			: p.instrument === "live" ? `live — \`${p.section}\``
			: p.instrument === "build" ? `build — ${p.owner}`
			: `**none** — ${p.owner}`;
		const scored = p.instrument !== "none" && p.instrument !== "build";
		const reasons = Object.entries(p.naReasons).sort().map(([r, n]) => `\`${r}\` ${n}`).join(", ");
		L.push(
			`| **${id}** | ${p.family} | ${instrument} | ${scored ? p.pass : "—"} | ${scored ? p.fail : "—"} | ` +
				`${scored ? p.na : "—"} | ${scored ? p.notMeasured : "—"} | ${scored ? pct(p.score) : "—"} | ${reasons || "—"} |`,
		);
	}
	L.push("");
	L.push("The static H half emits **no N/A at all**, which is why those rows are empty rather than");
	L.push("carrying the rubric's `renders-no-table` / `renders-no-formatted-value` / `declares-no-z-index`.");
	L.push("A matcher cannot tell \"this page has no table\" from \"this page's table is correct\" — both are");
	L.push("zero findings — so claiming the N/A would shrink the denominator on evidence that does not bear");
	L.push("on it. Every page is asked, and a page with no table passes H4 by not hand-rolling one.");
	L.push("");

	// ── the public routes, signed out (#9379) ─────────────────────────────────────────────────
	if (view.public !== undefined) {
		const pub = view.public;
		L.push("## The public routes — signed out");
		L.push("");
		L.push(`**${pub.routes.length} routes** outside the private group (\`console-routes.mjs --scope public\`), visited with`);
		L.push(`no session by \`${pub.spec}\` and imported from \`${pub.artifact}\` (${pub.records} records).`);
		L.push(`Scored on ${pub.predicates.join(", ")} only — the rendered-integrity predicates that ask nothing of an`);
		L.push("organisation. The S/T/H/F/B families are not asked of these pages here, and no cell is invented for them.");
		L.push("A public FAIL answers to the same `LIVE_DEBT` ledger as a private one.");
		L.push("");
		L.push(`| route | ${pub.predicates.join(" | ")} |`);
		L.push(`|---|${pub.predicates.map(() => "---").join("|")}|`);
		const mark = (v) => (v === undefined ? "—" : v.verdict === "NOT MEASURED" ? "withheld" : v.verdict);
		for (const route of pub.routes) {
			const cells = pub.predicates.map((id) => mark(pub.verdicts.find((v) => v.route === route && v.predicate === id)));
			L.push(`| \`${route}\` | ${cells.join(" | ")} |`);
		}
		L.push("");
		const reasons = Object.entries(pub.tally)
			.flatMap(([id, row]) => Object.entries(row.notMeasuredReasons).map(([reason, n]) => ({ id, reason, n })))
			.sort((a, b) => a.id.localeCompare(b.id) || a.reason.localeCompare(b.reason));
		L.push("| withheld | routes | why the instrument did not answer |");
		L.push("|---|---:|---|");
		if (reasons.length === 0) L.push("| — | 0 | every public cell was measured |");
		for (const w of reasons) L.push(`| **${w.id}** | ${w.n} | ${w.reason} |`);
		L.push("");
	}

	// ── per route ─────────────────────────────────────────────────────────────────────────────
	/** The rubric's own predicate count — derived, so a new rubric row moves the denominator. */
	const predicateCount = t.predicates;
	L.push("## Per route");
	L.push("");
	L.push("Each cell is `PASS/scored · score` over that family's instrumented predicates —");
	L.push(
		`S ${famRows[0].here + famRows[0].live}/${famRows[0].all}, T ${famRows[1].here + famRows[1].live}/${famRows[1].all}, ` +
			`H ${famRows[2].here + famRows[2].live}/${famRows[2].all}, F ${famRows[3].here + famRows[3].live}/${famRows[3].all}, ` +
			`R ${famRows[4].here + famRows[4].live}/${famRows[4].all}, B ${famRows[5].here + famRows[5].live}/${famRows[5].all}.`,
	);
	L.push("");
	L.push("**The size of each page's module closure is deliberately not in this file.** It is the set the H");
	L.push("column was measured over, but it is not a predicate and scores nothing, and it moves by one on");
	L.push("every route that reaches a module somebody adds — so checked in, it made every console PR stale");
	L.push("against every other one without a single score changing (#5296). It is computed on every run and");
	L.push("printed in the CI step summary of the in-sync check, where it conflicts with nothing.");
	L.push("");
	L.push("A `· n withheld` suffix means n of that family's predicates were NOT MEASURED on this route: the");
	L.push("score is over the rest, and the cell says so rather than letting a narrower measurement read wider.");
	L.push("");
	L.push(`**The overall column carries its withheld count ALWAYS, including when it is zero.** A score is`);
	L.push("not comparable to another score until you know how many predicates each one is an answer to, and");
	L.push(`\`0.97 · 4 withheld of ${predicateCount}\` is a different claim from \`0.97 · 0 withheld of ${predicateCount}\` — the first is an`);
	L.push(`answer about ${predicateCount - 4} predicates wearing the shape of an answer about ${predicateCount}. The zero is printed rather than`);
	L.push("implied by a missing suffix, because a suffix that is usually absent is read as decoration.");
	L.push("");
	L.push("| route | S | T | H | F | R | B | overall |");
	L.push("|---|---|---|---|---|---|---|---|");
	for (const r of [...view.routes].sort((a, b) => (a.overall.score ?? 1) - (b.overall.score ?? 1) || a.route.localeCompare(b.route))) {
		L.push(
			`| \`${r.route}\`${r.redirectOnly ? " ·" : ""} | ${cell(r.families.S)} | ${cell(r.families.T)} | ` +
				`${cell(r.families.H)} | ${cell(r.families.F)} | ${cell(r.families.R)} | ${cell(r.families.B)} | ${overallCell(r.overall, predicateCount)} |`,
		);
	}
	L.push("");
	L.push("`·` marks a redirect-only route: no JSX, a `redirect()` call. It is N/A for six of the eight");
	L.push("route-state predicates and passes the H rows on a closure of one file that renders nothing. It is");
	L.push("**not** N/A for R5, R6 and R7: hitting one of those URLs is a navigation a person really makes, so");
	L.push("the console errors it produces and the time it takes to land are real and are measured.");
	L.push("");

	// ── reconciliation ────────────────────────────────────────────────────────────────────────
	L.push("## Where every shared-surface occurrence landed");
	L.push("");
	L.push(`\`check-shared-surface\` found **${t.findings} occurrences across ${t.findingFiles} files**. This section`);
	L.push("accounts for all of them twice — once by ledger, once by reach — so a rule or a file falling out");
	L.push("of the scoreboard cannot be quiet.");
	L.push("");
	L.push("| rule | predicate | total | recorded decision | measured drift | unlisted | in a page's surface | shared chrome only | shared package | outside the private tree |");
	L.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	const ruleIds = Object.keys(view.reconciliation.byRule).sort();
	const sum = { total: 0, decision: 0, debt: 0, unlisted: 0, inPageClosure: 0, chromeOnly: 0, sharedPackage: 0, offTree: 0 };
	for (const id of ruleIds) {
		const r = view.reconciliation.byRule[id];
		for (const k of Object.keys(sum)) sum[k] += r[k];
		L.push(
			`| \`${id}\` | ${r.predicate ?? `**none** — ${r.owner}`} | ${r.total} | ${r.decision} | ${r.debt} | ` +
				`${r.unlisted} | ${r.inPageClosure} | ${r.chromeOnly} | ${r.sharedPackage} | ${r.offTree} |`,
		);
	}
	L.push(
		`| **total** | | ${sum.total} | ${sum.decision} | ${sum.debt} | ${sum.unlisted} | ` +
			`${sum.inPageClosure} | ${sum.chromeOnly} | ${sum.sharedPackage} | ${sum.offTree} |`,
	);
	L.push("");
	L.push("**`unlisted` is the column to read first.** A non-zero value means the guard is red — an");
	L.push("occurrence neither a `reason:` nor a `lifts:` entry accounts for. It is not a defect of this");
	L.push("report; run `pnpm check:shared-surface`.");
	L.push("");
	// "Every rule maps to a predicate" and "the table was never consulted" must not render the same,
	// so the empty case is a sentence rather than an absent paragraph.
	const unmapped = Object.entries(RULES_WITHOUT_A_PREDICATE);
	if (unmapped.length > 0) {
		L.push("**Matchers that map to no rubric predicate**, each with the issue that owns it. A rule here is");
		L.push("not unscored by accident — it measures something the rubric has no row for, or measures a row's");
		L.push("subject in a way that is not that row's verdict.");
		L.push("");
		L.push("| rule | owner | why it maps to nothing |");
		L.push("| --- | --- | --- |");
		for (const [id, e] of unmapped) L.push(`| \`${id}\` | ${e.owner} | ${e.why} |`);
	} else {
		L.push("**Every matcher maps to a rubric predicate.** `empty_state` was the one that did not — it guarded");
		L.push("CLAUDE.md §6's `@repo/ui/empty` row and the rubric's H table had no row for it, so its occurrences");
		L.push("were counted here and scored nowhere. #3798 gave the rubric **H9**, and it is scored like any other");
		L.push("H row. The live T5 asks the other half of the question: what the empty region resolved to when a");
		L.push("browser actually rendered it against an empty org.");
	}
	L.push("");
	L.push(`**Reachable only from the shared layout chain** — ${view.reconciliation.chromeOnlyFiles.length} files. These are real`);
	L.push("occurrences in the sidebar, topbar, breadcrumbs and shells that every route renders. They are not");
	L.push("in any route's H column, because attributing the chrome's drift to all 40 routes would say the");
	L.push("console is 40 times worse than it is. The full list is in `ui-conformance-baseline.json`.");
	L.push("");
	L.push(`**In a shared package, where no console closure can see them** — ${view.reconciliation.sharedPackageFiles.length} files. These live`);
	L.push("outside `apps/console` and are reached through a bare `@repo/*` specifier, which the module closure");
	L.push("deliberately does not follow. **They are not unimported, and nothing here claims they are** — most");
	L.push("of them are primitives that many console pages render through. What is true is narrower: the");
	L.push("closure cannot say WHICH routes reach them, so they are counted here rather than attributed to a");
	L.push("route's H column or filed under the table below, whose whole claim is that no page imports the");
	L.push("file. Fixing one of these is worth more than its occurrence count suggests, not less:");
	L.push("");
	// A bucket that has been EMPTIED prints its emptiness rather than a header with no rows. Both
	// paragraphs above end in a colon, so a bare table under one reads as a rendering failure
	// instead of as the finished state — which is what #4309 made this bucket, by lifting the two
	// `packages/ui` occurrences that were the only members it ever had.
	L.push(...tableOrNone(view.reconciliation.sharedPackageFiles));
	L.push("");
	L.push(`**Outside every private route's module graph** — ${view.reconciliation.offTreeFiles.length} files, all under \`apps/console\`.`);
	L.push("Public routes (sign-in, onboarding, OAuth consent, accepting terms) and console modules no private");
	L.push("page imports. The route manifest is scoped to `app/(private)`, so these are outside the rubric's");
	L.push("stated subject and are listed here rather than scored. A file reached only through `@repo/*` is");
	L.push("**not** in this table — see the shared-package section above:");
	L.push("");
	L.push(...tableOrNone(view.reconciliation.offTreeFiles));
	L.push("");
	L.push(`_Generated by \`apps/console/scripts/audit-report.mjs\`. Do not edit below the marker — run \`pnpm -C apps/console run audit:report --write\`._`);
	return L.join("\n");
}

/** The machine-readable half. Fully generated, so a merge conflict is resolved by regenerating. */
export function renderJson(view) {
	const round = (v) => (v === null ? null : Number(v.toFixed(4)));
	const body = {
		$comment: [
			"DERIVED — a report, not a source of truth. Never hand-edit; run `pnpm -C apps/console run audit:report --write`.",
			`The two ledgers this view is derived from are ${ROUTE_STATES_BASELINE} and ${ALLOWLIST}.`,
			"A merge conflict in this file is resolved by taking either side and regenerating.",
		],
		version: 1,
		generator: "apps/console/scripts/audit-report.mjs",
		sources: {
			routes: "scripts/lib/console-routes.mjs",
			routeStates: `scripts/check-route-states.mjs · ${ROUTE_STATES_BASELINE}`,
			sharedSurface: `${SHARED_SURFACE} · ${ALLOWLIST}`,
			live: `${LIVE_JSON} · imported from the Playwright \`audit\` project`,
			rubric: RUBRIC,
		},
		totals: view.totals,
		ledgers: view.ledgers,
		live: view.live,
		predicates: Object.fromEntries(
			Object.entries(view.predicates).map(([id, p]) => [
				id,
				{
					family: p.family,
					instrument: p.instrument,
					...(p.instrument === "live" ? { section: p.section } : {}),
					owner: p.owner,
					...(p.debt === null ? {} : { debt: p.debt }),
					...(p.instrument === "none" || p.instrument === "build"
						? {}
						: {
								pass: p.pass,
								fail: p.fail,
								na: p.na,
								notMeasured: p.notMeasured,
								naReasons: p.naReasons,
								notMeasuredReasons: p.notMeasuredReasons,
								score: round(p.score),
							}),
				},
			]),
		),
		routes: view.routes.map((r) => ({
			route: r.route,
			redirectOnly: r.redirectOnly,
			// NO `surfaceFiles` here, on purpose (#5296): see `renderSurfaceSummary()`.
			families: Object.fromEntries(
				Object.entries(r.families).map(([k, f]) => [
					k,
					{ instrumented: f.instrumented, of: f.of, pass: f.pass, fail: f.fail, na: f.na, notMeasured: f.notMeasured, score: round(f.score) },
				]),
			),
			overall: { ...r.overall, score: round(r.overall.score) },
		})),
		verdicts: view.verdicts,
		public: view.public,
		reconciliation: view.reconciliation,
	};
	return `${JSON.stringify(body, null, "\t")}\n`;
}

/**
 * The per-route module-closure sizes, for the CI step summary ONLY — never for a checked-in file.
 *
 * WHY THIS IS NOT IN EITHER GENERATED FILE (#5296). The count is the size of the set the H column
 * was measured over. It is informative, but it is not a predicate and scores nothing, and it moves
 * by one on every route that reaches a module somebody adds: one new schema module moved 35 rows
 * at once. Checked in, that made every landing turn every other open console PR stale or DIRTY —
 * five PRs on 2026-10-01/02, each forced through a rebase, a regenerate and a full CI cycle, with
 * no score having changed. Nothing ever read it back: no ratchet, no "surface shrank" guard. The
 * closure itself still drives every H verdict at run time; only its SIZE stopped being stored.
 *
 * `--self-test` proves the renderers cannot see it: a view whose closures grew renders byte-for-byte
 * the same scoreboard and JSON, and a different summary.
 *
 * @param {ReturnType<typeof buildView>} view
 * @returns {string} markdown
 */
export function renderSurfaceSummary(view) {
	const L = ["### Console page module closures", ""];
	L.push("How many console modules each page's own import graph reaches — the set its H column was");
	L.push("measured over. Informational, and deliberately not checked in (#5296).");
	L.push("");
	L.push("| route | modules |");
	L.push("|---|---:|");
	for (const r of view.routes) L.push(`| \`${r.route}\`${r.redirectOnly ? " ·" : ""} | ${r.surfaceFiles} |`);
	return `${L.join("\n")}\n`;
}

/** Replace the generated region. Hard-errors on a missing or duplicated marker. */
export function splice(existing, generated) {
	const begins = existing.split(BEGIN).length - 1;
	const ends = existing.split(END).length - 1;
	if (begins === 0 || ends === 0) {
		throw new Error(`${SCOREBOARD}: missing the generated-region markers. Expected exactly one ${BEGIN} and one ${END}.`);
	}
	if (begins > 1 || ends > 1) {
		throw new Error(
			`${SCOREBOARD}: found ${begins} BEGIN and ${ends} END markers — expected exactly one of each. ` +
				`Splicing into the first of two silently orphans everything after the second; refusing to guess.`,
		);
	}
	const head = existing.slice(0, existing.indexOf(BEGIN) + BEGIN.length);
	const tail = existing.slice(existing.indexOf(END));
	return `${head}\n\n${generated}\n\n${tail}`;
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────

/**
 * The filesystem half of `moduleClosure()`'s io, rooted at one tree. Shared by `runReport()` and
 * `filterSurfaceRoutes()` so the live F8–F10 pass and the static F1–F6 join walk the same closures.
 *
 * @param {string} repoRoot
 */
function closureIo(repoRoot) {
	const readFile = (p) => readFileSync(p, "utf8");
	/** @param {string} p @returns {"file"|"dir"|null} */
	const kindOf = (p) => {
		try {
			const s = statSync(p);
			return s.isDirectory() ? "dir" : "file";
		} catch {
			return null;
		}
	};
	return { readFile, kindOf, repoRoot, consoleDir: path.join(repoRoot, "apps", "console") };
}

/**
 * The live F8–F10 pass's SUBJECT SET: for every manifest route, the filter surfaces it owns and the
 * URL params each one writes. `--filter-surfaces` prints it; `e2e/audit/filters.spec.ts` reads it.
 *
 * One join, not two. Ownership is `check-filter-standard.mjs`'s `ownedSurfaces()` over the same
 * page closures F1–F6 are scored through, so the live half cannot come to measure a different set of
 * list pages than the static half scores. It RAISES — through the filter scan's own problems, its
 * positive control, and the manifest's zero-route refusal — rather than printing an empty subject
 * set, which a spec would read as a console with no list pages.
 *
 * @param {string} repoRoot
 * @returns {{version: 1, surfaces: number, routes: {route: string, isRedirectOnly: boolean, surfaces: {symbol: string, params: {key: string, param: string, array: boolean}[], searchParam: string|null}[]}[]}}
 */
export function filterSurfaceRoutes(repoRoot) {
	const control = filterStandardControl();
	if (control.length > 0) {
		throw new Error(`the filter-standard positive control is BROKEN — refusing to name a subject set.\n  ${control.join("\n  ")}`);
	}
	const run = runOver(repoRoot);
	if (run.manifest.routes.length === 0) throw new Error("the route manifest returned zero routes — a broken scan, not an empty app.");
	const scanned = scanFilterStandard(filterStandardIo(repoRoot));
	if (scanned.problems.length > 0) {
		throw new Error(`the filter-standard scan did not read the console:\n  - ${scanned.problems.join("\n  - ")}`);
	}
	const io = closureIo(repoRoot);
	return {
		version: 1,
		surfaces: scanned.surfaces.length,
		routes: run.manifest.routes.map((r) => ({
			route: r.route,
			isRedirectOnly: r.isRedirectOnly === true,
			surfaces: ownedSurfaces(scanned.surfaces, moduleClosure([path.join(repoRoot, r.file)], io)).map((s) => ({
				symbol: s.symbol,
				params: scanned.urlParams[s.symbol]?.params ?? [],
				searchParam: scanned.urlParams[s.symbol]?.search ?? null,
			})),
		})),
	};
}

/**
 * Score one tree. Raises rather than reporting a clean board on any broken input — the manifest's
 * own zero-route raise passes straight through, and the four controls below are checked first.
 *
 * @param {string} repoRoot
 */
export function runReport(repoRoot) {
	const control = positiveControl();
	if (control.length > 0) {
		throw new Error(
			`the route-state positive control is BROKEN — refusing to score the tree.\n  ${control.join("\n  ")}\n` +
				`A predicate that no longer fires cannot tell a clean tree from a tree it stopped reading.`,
		);
	}
	// The THIRD instrument's control, called for the same reason and at the same point. The
	// shared-surface guard's own fixture suite is a precondition of this report because the child
	// process arranges for it to run; `check-filter-standard.mjs` is a plain import, so its control
	// has to be called here or it would not run at all.
	const filterControl = filterStandardControl();
	if (filterControl.length > 0) {
		throw new Error(
			`the filter-standard positive control is BROKEN — refusing to score the tree.\n  ${filterControl.join("\n  ")}\n` +
				`Seven predicates that cannot fire would score fifteen surfaces as conforming.`,
		);
	}

	const abs = (rel) => path.join(repoRoot, rel);
	const { readFile, kindOf, consoleDir } = closureIo(repoRoot);

	const rubric = parseRubric(readFile(abs(RUBRIC)));
	const run = runOver(repoRoot);
	if (run.manifest.routes.length === 0) {
		throw new Error("the route manifest returned zero routes — a broken scan, not an empty app.");
	}

	const surface = readSharedSurface(repoRoot);
	const vacuity = scanVacuityProblems(surface.census, surface.unterminated);
	if (vacuity.length > 0) {
		throw new Error(`the shared-surface scan did not read the console:\n  - ${vacuity.join("\n  - ")}`);
	}

	// The live half's committed records. A MISSING file raises here rather than defaulting to an
	// empty set — an absent artifact must never be reported as ten predicates nobody failed.
	/** @type {string} */
	let liveText;
	try {
		liveText = readFile(abs(LIVE_JSON));
	} catch {
		throw new Error(
			`${LIVE_JSON} is missing. The live half of RUBRIC.md is measured in CI and imported, not ` +
				`inferred: run \`node apps/console/scripts/audit-report.mjs --import-live=<dir> --run=<url> ` +
				`--commit=<sha>\` against a \`ui-audit\` artifact. Scoring without it would report ten ` +
				`predicates as un-measured that this report claims to measure.`,
		);
	}
	const live = parseLive(liveText);

	const io = { readFile, kindOf, repoRoot, consoleDir };
	/** @type {Map<string, Set<string>>} */
	const pageClosures = new Map();
	/** @type {Set<string>} */
	const chromeClosure = new Set();
	for (const r of run.manifest.routes) {
		pageClosures.set(r.route, moduleClosure([abs(r.file)], io));
		for (const f of moduleClosure(r.layoutChain.map(abs), io)) chromeClosure.add(f);
	}

	// Family F. Its scan RAISES on a broken derivation — no surfaces, a store nobody reads, a
	// facet-bearing builder the F7 test neither drives nor declares — and those are reported here
	// rather than scored, because every one of them means the F column would be a number nobody
	// can defend.
	const filterScan = scanFilterStandard(filterStandardIo(repoRoot));
	if (filterScan.problems.length > 0) {
		throw new Error(
			`the filter-standard scan did not read the console:\n  - ${filterScan.problems.join("\n  - ")}\n` +
				"Run `pnpm check:filter-standard` for the same list with its census.",
		);
	}
	const filterVerdicts = scoreFilterRoutes(filterScan, pageClosures, run.manifest.routes.map((r) => r.route));

	// The public surface (#9379): the seam's complement of the private set, scored by the signed-out
	// pass only. Its own raise on zero routes passes straight through, like the private manifest's.
	const publicRoutes = collectConsoleRoutes({ repoRoot, surface: "public" }).routes.map((r) => r.route);

	return buildView({ run, rubricPredicates: rubric.predicates, surface, pageClosures, chromeClosure, live, filterVerdicts, publicRoutes });
}

// ── self-test ────────────────────────────────────────────────────────────────────────────────

function selfTest() {
	let failures = 0;
	/** @param {string} what @param {boolean} cond */
	const ok = (what, cond) => {
		if (cond) {
			console.log(`ok   - ${what}`);
			return;
		}
		failures += 1;
		console.error(`FAIL - ${what}`);
	};
	/** @param {string} what @param {() => unknown} fn @param {string} needle */
	const raises = (what, fn, needle) => {
		try {
			fn();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			ok(`${what} (${needle})`, msg.includes(needle));
			return;
		}
		failures += 1;
		console.error(`FAIL - ${what}: it did not raise`);
	};

	// ── the step summary: a rendering, and its refusals ──────────────────────────────────────
	{
		const run = (recs) => ({ routes: { runKey: "k", records: recs } });
		const base = [
			{ route: "/a", predicate: "R4", verdict: "FAIL" },
			{ route: "/b", predicate: "R4", verdict: "FAIL" },
			{ route: "/c", predicate: "R3", verdict: "FAIL" },
			{ route: "/d", predicate: "R3", verdict: "PASS" },
		];
		// #3893's shape, which is the case the issue was filed over: one predicate goes to zero and
		// nothing else moves. A red total says the same thing before and after; this does not.
		const fixed = base.map((r) => (r.predicate === "R4" ? { ...r, verdict: "PASS" } : r));
		const out = renderStepSummary(run(fixed), run(base));
		ok("the step summary reports the predicate that moved, and its direction", /\*\*R4\*\* \| 0 \| 2 \| ▼2/.test(out), out);
		ok("...and says so in one line above the table", /Moved: \*\*R4\*\* 2 → 0/.test(out), out);
		ok("a predicate that did NOT move carries no delta", /\*\*R3\*\* \| 1 \| 1 \| {2}\|/.test(out), out);
		ok(
			"a run with nothing moved says so rather than printing an empty headline",
			renderStepSummary(run(base), run(base)).includes("No predicate moved against the recorded baseline."),
		);

		// COUNTS COME FROM RECORDS, NOT FROM A LOG. The function takes parsed records and has no
		// path to console output, so the over-counting the issue warns about (the assertion template
		// prints `${route.route}` beside the real failures, reading as 9 R4 routes where the artifact
		// says 7) cannot happen here. What IS worth pinning is that only FAIL is counted.
		ok(
			"only FAIL counts — a PASS and an N/A are not failures",
			renderStepSummary(
				run([
					{ route: "/a", predicate: "R5", verdict: "PASS" },
					{ route: "/b", predicate: "R5", verdict: "N/A" },
					{ route: "/c", predicate: "R5", verdict: "FAIL" },
				]),
				run(base),
			).includes("| **R5** | 1 | — | new predicate"),
		);
		// ...but a NOT MEASURED among them is NOT just "not a failure". It makes the 1 a floor, and
		// the row says so instead of printing a number a lane would act on.
		ok(
			"a NOT MEASURED alongside real verdicts makes the count a floor, not a total",
			renderStepSummary(
				run([
					{ route: "/a", predicate: "R5", verdict: "PASS" },
					{ route: "/b", predicate: "R5", verdict: "N/A" },
					{ route: "/c", predicate: "R5", verdict: "NOT MEASURED" },
					{ route: "/d", predicate: "R5", verdict: "FAIL" },
				]),
				run(base),
			).includes("| **R5** | 1+ | — | ⚠ 1 of 4 NOT MEASURED in this run — no comparison |"),
		);

		// ── THE WITHHELD MEASUREMENT ────────────────────────────────────────────────────────
		// The reported defect, reproduced as `withhold()` actually produces it: `record()` rewrites
		// EVERY verdict for the withheld predicate to `NOT MEASURED`, so the records are all still
		// there and only the verdicts changed. Before the fix this printed `▼2` for R4 — a broken
		// run wearing the exact shape of a lane that fixed something.
		{
			const withheld = base.map((r) => (r.predicate === "R4" ? { ...r, verdict: "NOT MEASURED" } : r));
			const out2 = renderStepSummary(run(withheld), run(base));
			ok("a wholly withheld predicate is NOT reported as a drop to zero", !/▼2/.test(out2), out2);
			ok("...its count is a floor, and the row names what was withheld", out2.includes("| **R4** | 0+ | 2 | ⚠ 2 of 2 NOT MEASURED in this run — no comparison |"), out2);
			ok("...it is excluded from the headline rather than counted as movement", out2.includes("No predicate moved against the recorded baseline."), out2);
			ok("...and the warning sits ABOVE the table, where it is read before the numbers", out2.indexOf("not fully measured") < out2.indexOf("| predicate |"), out2);
			ok("...naming the predicate", /⚠ \*\*R4\*\* was not fully measured/.test(out2), out2);
			// The measured predicate in the same run still compares normally — a withheld R4 must not
			// suppress R3's real movement, or the fix would trade one blind summary for another.
			const mixed = withheld.map((r) => (r.predicate === "R3" && r.verdict === "FAIL" ? { ...r, verdict: "PASS" } : r));
			const out3 = renderStepSummary(run(mixed), run(base));
			ok("...while a FULLY measured predicate in the same run still reports its movement", /Moved: \*\*R3\*\* 1 → 0/.test(out3), out3);
		}
		// And the same rewrite applied to EVERY record is the zero-records case wearing a full array.
		raises(
			"a section whose every record is NOT MEASURED RAISES — a full array that measured nothing",
			() => renderStepSummary(run(base.map((r) => ({ ...r, verdict: "NOT MEASURED" }))), run(base)),
			"EVERY one is NOT MEASURED",
		);

		// The remaining refusals. Each one is a way a summary could read as good news having measured
		// nothing, which is the failure this whole job exists to surface rather than commit.
		raises(
			"a section with no `records` array RAISES rather than rendering zero failures",
			() => renderStepSummary({ routes: { runKey: "k" } }, run(base)),
			"missing or truncated artifact",
		);
		raises(
			"a section with ZERO records RAISES — a run that measured nothing is not a clean board",
			() => renderStepSummary(run([]), run(base)),
			"must not summarise as a clean board",
		);
		raises(
			"no sections at all RAISES",
			() => renderStepSummary({}, run(base)),
			"broken input, not a clean board",
		);
		// And the baseline gets the same treatment: comparing against a truncated baseline would
		// report every predicate as newly broken.
		raises(
			"a truncated BASELINE raises too, and names itself",
			() => renderStepSummary(run(base), run([])),
			"the committed baseline",
		);

		// ── THE FOOTER IS DERIVED FROM `LIVE_DEBT`, NOT WRITTEN IN PROSE ─────────────────────
		// It used to be the literal sentence "R3, R5 and R6 carry debt `LIVE_DEBT` owns", which was
		// true when it was written and would have kept printing into every run summary after the
		// import that cleared all four rows. Nothing tests a sentence, so the sentence is gone and
		// both directions are pinned here: which ids it names, and what it says when there are none.
		ok(
			"the footer names the predicates the debt table actually carries",
			renderStepSummary(run(base), run(base), { R4: { owner: "#1", why: "x" }, R3: { owner: "#2", why: "y" } }).includes(
				"honestly red: **R3**, **R4** carry debt `LIVE_DEBT` owns.",
			),
			renderStepSummary(run(base), run(base), { R4: { owner: "#1", why: "x" }, R3: { owner: "#2", why: "y" } }),
		);
		ok(
			"...agreeing with itself for a single row",
			renderStepSummary(run(base), run(base), { R4: { owner: "#1", why: "x" } }).includes("**R4** carries debt"),
		);
		ok(
			"...and an EMPTY table says a FAIL would be a regression, not that the job is fine",
			renderStepSummary(run(base), run(base), {}).includes("`LIVE_DEBT` is empty — no live predicate carries recorded debt. A FAIL here is a REGRESSION"),
		);
		ok(
			"...naming no predicate at all when none carries debt",
			!/carry debt|carries debt/.test(renderStepSummary(run(base), run(base), {})),
		);
	}

	// ── the rubric is the predicate universe ─────────────────────────────────────────────────
	const RUBRIC_FIXTURE = [
		"# r",
		"**5 predicates** over every private route.",
		"| id | predicate | PASS when | N/A when |",
		"|---|---|---|---|",
		"| **S1** | a | b | c |",
		"| **T1** | a | b | c |",
		"| **H1** | a | b | c |",
		"| **F1** | a | b | c |",
		"| **R1** | a | b | c |",
		"| `/x` | not a predicate row | 1 | FAIL |",
	].join("\n");
	const parsed = parseRubric(RUBRIC_FIXTURE);
	ok("the rubric's tables are the predicate set", parsed.predicates.length === 5 && parsed.stated === 5);
	ok("...and a non-predicate table row is not mistaken for one", parsed.predicates.every((p) => /^[STHFR]\d+$/.test(p.id)));
	raises("a stated count that disagrees with the tables RAISES", () => parseRubric(RUBRIC_FIXTURE.replace("**5 predicates**", "**26 predicates**")), "and its tables define 5");
	raises("a rubric with no predicate rows RAISES rather than scoring 0/0", () => parseRubric("# r\n**5 predicates**\nno tables"), "no predicate rows");
	raises("a rubric that states no count RAISES", () => parseRubric(RUBRIC_FIXTURE.replace("**5 predicates**", "twenty-six predicates")), "does not state its own predicate count");
	raises("a predicate defined twice RAISES", () => parseRubric(RUBRIC_FIXTURE.replace("| **T1** |", "| **S1** |")), "S1 is defined twice");

	// THE REAL RUBRIC, because the fixture above proves the parser and not the file it will read.
	const realRubric = parseRubric(readFileSync(path.join(REPO_ROOT, RUBRIC), "utf8"));
	ok(
		`the real ${RUBRIC} defines 47 predicates, in six families`,
		realRubric.predicates.length === 47 &&
			[...new Set(realRubric.predicates.map((p) => p.family))].sort().join("") === "BFHRST",
	);
	const perFamily = {};
	for (const p of realRubric.predicates) perFamily[p.family] = (perFamily[p.family] ?? 0) + 1;
	ok(
		"...S1-S4 (4), T1-T7 (7), H1-H9 (9), F1-F10 (10), R1-R11 (11), B1-B6 (6)",
		perFamily.S === 4 && perFamily.T === 7 && perFamily.H === 9 && perFamily.F === 10 && perFamily.R === 11 && perFamily.B === 6,
	);
	ok("...including H9, the empty-state row #3798 asked for", realRubric.predicates.some((p) => p.id === "H9"));

	// ── the partition: every predicate lands in exactly one bucket ───────────────────────────
	// The static F rows only — the SAME expression `buildView()` uses, so the partition asserted here
	// is the partition the report runs on. F8–F10 are family F and live (#4278).
	const scoredIds = [...ROUTE_STATE_PREDICATES, ...Object.values(RULE_PREDICATE), ...realRubric.predicates.filter((p) => p.family === "F" && !(p.id in NOT_SCORED_STATICALLY)).map((p) => p.id)];
	const part = partitionPredicates(realRubric.predicates, scoredIds, NOT_SCORED_STATICALLY);
	ok("24 predicates are scored statically — S1-S4, T1-T4, all nine H rows and all seven F rows", part.scored.length === 24);
	ok("...and family F is one of them now (#3796), not a column of dashes", ["F1", "F2", "F3", "F4", "F5", "F6", "F7"].every((id) => part.scored.includes(id)));
	ok("...and so is H3 (#3797), which was the last predicate with no instrument", part.scored.includes("H3"));
	ok("21 are live", part.live.length === 21 && part.live.sort().join(",") === "B1,B2,B3,B4,B5,F10,F8,F9,R1,R11,R2,R3,R4,R5,R6,R7,R8,R9,T5,T6,T7");
	ok("1 is measured from the build — R10, by bundle-budget.mjs (#9379)", part.build.length === 1 && part.build[0] === "R10");
	ok("...and F8-F10 are family F AND live — the one family split across both halves (#4278)", ["F8", "F9", "F10"].every((id) => part.live.includes(id) && !part.scored.includes(id)));
	ok("1 has no instrument anywhere — B6, owned by the real-time bus (#6115)", part.none.length === 1 && part.none[0] === "B6" && NOT_SCORED_STATICALLY.B6.owner === "#6115");
	// The bucket's contract outlives its last occupant: a row that lands in it must name an owner.
	// Proved on a fixture rather than on the live table, which is empty.
	ok(
		"...and a row landing in it would carry an owning issue",
		partitionPredicates([...realRubric.predicates, { id: "S9", family: "S" }], scoredIds, { ...NOT_SCORED_STATICALLY, S9: { kind: "none", owner: "#1", why: "x" } }).none.every((id) => /^#\d+$/.test({ ...NOT_SCORED_STATICALLY, S9: { kind: "none", owner: "#1", why: "x" } }[id].owner)),
	);
	raises(
		"a rubric predicate in NEITHER table RAISES rather than vanishing from the report",
		() => partitionPredicates([...realRubric.predicates, { id: "S9", family: "S" }], scoredIds, NOT_SCORED_STATICALLY),
		"S9 is defined by RUBRIC.md and this report neither scores it",
	);
	raises(
		"a declared predicate the rubric does not define RAISES",
		() => partitionPredicates(realRubric.predicates, scoredIds, { ...NOT_SCORED_STATICALLY, Z1: { kind: "none", owner: "#1", why: "x" } }),
		"Z1 is declared not-scored and RUBRIC.md does not define it",
	);
	raises(
		"a predicate that is both scored and declared not-scored RAISES",
		() => partitionPredicates(realRubric.predicates, [...scoredIds, "T5"], NOT_SCORED_STATICALLY),
		"T5 is both scored here and declared not-scored",
	);

	// ── the rule-id → H-family mapping, pinned pair by pair ──────────────────────────────────
	ok("page_title → H1", RULE_PREDICATE.page_title === "H1");
	ok("section_header → H2", RULE_PREDICATE.section_header === "H2");
	ok("data_table → H4", RULE_PREDICATE.data_table === "H4");
	ok("format → H5", RULE_PREDICATE.format === "H5");
	ok("stat_strip → H6", RULE_PREDICATE.stat_strip === "H6");
	ok("layer_token → H7", RULE_PREDICATE.layer_token === "H7");
	ok("type_scale → H8", RULE_PREDICATE.type_scale === "H8");
	ok("status_badge → H3 — #3797, the last H row to get a matcher", RULE_PREDICATE.status_badge === "H3");
	ok("empty_state → H9 — #3798's decision, not a fold into the live T5", RULE_PREDICATE.empty_state === "H9");
	// The table stopped being empty with #4309. What is asserted now is the property it was empty
	// FOR: every entry names an owning issue and a reason, so a rule cannot land here as a way of
	// disappearing from the reconciliation.
	ok(
		"RULES_WITHOUT_A_PREDICATE carries ink_alpha, with an owner and a reason",
		RULES_WITHOUT_A_PREDICATE.ink_alpha?.owner === "#4309" && (RULES_WITHOUT_A_PREDICATE.ink_alpha?.why ?? "").length > 40,
	);
	ok(
		"...and every entry does, so the table cannot become a place rules go to vanish",
		Object.values(RULES_WITHOUT_A_PREDICATE).every((e) => typeof e?.owner === "string" && typeof e?.why === "string"),
	);
	ok(
		"...and ink_alpha is NOT also mapped to a predicate, which would score R5 twice",
		!(("ink_alpha") in RULE_PREDICATE),
	);
	ok(
		"the nine mapped rules are exactly the nine H rows — every one instrumented",
		[...new Set(Object.values(RULE_PREDICATE))].sort().join(",") === "H1,H2,H3,H4,H5,H6,H7,H8,H9",
	);
	ok("H9 and T5 are separate predicates — one static, one live", RULE_PREDICATE.empty_state === "H9" && NOT_SCORED_STATICALLY.T5.kind === "live");

	// ── import resolution ────────────────────────────────────────────────────────────────────
	/** A fake tree: paths → contents. Directories are inferred from the paths. */
	const tree = (files) => {
		const dirs = new Set();
		for (const p of Object.keys(files)) {
			const parts = p.split("/");
			for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
		}
		return {
			readFile: (p) => {
				const key = p.split(path.sep).join("/");
				if (!(key in files)) throw new Error(`fixture has no ${key}`);
				return files[key];
			},
			kindOf: (p) => {
				const key = p.split(path.sep).join("/");
				if (key in files) return "file";
				if (dirs.has(key)) return "dir";
				return null;
			},
			repoRoot: "/r",
			consoleDir: "/r/apps/console",
		};
	};

	const graph = tree({
		"/r/apps/console/app/(private)/x/page.tsx": 'import { A } from "@/components/a";\nimport { B } from "./local";\n',
		"/r/apps/console/components/a.tsx": 'import { C } from "@/lib/c";\nconst dyn = () => import("@/components/lazy");\n',
		"/r/apps/console/components/lazy.tsx": "export const L = 1;",
		"/r/apps/console/lib/c/index.ts": 'import { A } from "@/components/a";\n',
		"/r/apps/console/app/(private)/x/local.tsx": '// import { Ghost } from "@/components/ghost";\nexport const B = 1;',
	});
	const closed = moduleClosure(["/r/apps/console/app/(private)/x/page.tsx"], graph);
	ok(
		"a page's closure follows @/ and relative imports, and a directory index",
		closed.has("apps/console/components/a.tsx") && closed.has("apps/console/lib/c/index.ts") && closed.has("apps/console/app/(private)/x/local.tsx"),
	);
	ok("...and a dynamic import(), because a lazily mounted panel is still rendered", closed.has("apps/console/components/lazy.tsx"));
	ok("...and an import inside a COMMENT is not followed", !closed.has("apps/console/components/ghost.tsx"));
	ok("...and an import cycle terminates", closed.size === 5);
	raises(
		"an unresolvable @/ specifier RAISES rather than silently shortening the closure",
		() => moduleClosure(["/r/a.tsx"], tree({ "/r/a.tsx": 'import { X } from "@/components/gone";' })),
		"cannot resolve `@/components/gone`",
	);
	ok(
		"an external specifier is not followed and does not raise",
		moduleClosure(["/r/a.tsx"], tree({ "/r/a.tsx": 'import { Button } from "@repo/ui/button";\nimport React from "react";' })).size === 1,
	);
	raises(
		"a file whose block comment never closes RAISES rather than reporting no imports",
		() => moduleClosure(["/r/a.tsx"], tree({ "/r/a.tsx": '/* never closed\nimport { X } from "@/components/x";' })),
		"still open at EOF",
	);

	// ── vacuity ──────────────────────────────────────────────────────────────────────────────
	const NUL = "\u0000";
	ok("a healthy census is clean", scanVacuityProblems([[`s${NUL}apps/console/components${NUL}.tsx`, 10]], []).length === 0);
	ok("an EMPTY census is a problem, not a pass", scanVacuityProblems([], []).some((p) => p.includes("EMPTY census")));
	ok(
		"a root that examined zero files is a problem",
		scanVacuityProblems([[`s${NUL}apps/console/components${NUL}.tsx`, 10], [`s${NUL}apps/console/app${NUL}.tsx`, 0]], [])
			.some((p) => p.includes("root apps/console/app")),
	);
	ok(
		"...and so is an extension that examined zero files",
		scanVacuityProblems([[`s${NUL}apps/console/components${NUL}.tsx`, 10], [`s${NUL}apps/console/components${NUL}.ts`, 0]], [])
			.some((p) => p.includes("ext .ts")),
	);
	ok("an unterminated file is a problem", scanVacuityProblems([[`s${NUL}r${NUL}.tsx`, 1]], ["apps/console/x.tsx"]).some((p) => p.includes("has not read it")));
	// The separator belongs to a module that does not export it. If it ever stops being a control
	// character, the axes must become unreadable LOUDLY rather than parse into one bucket and read
	// as "every axis is fine" — which is the same green-over-nothing this whole function exists for.
	ok(
		"a census key that is no longer scope-SEP-root-SEP-ext is a problem, not a silent mis-parse",
		scanVacuityProblems([["s|apps/console/components|.tsx", 10]], []).some((p) => p.includes("the scan's shape changed")),
	);

	// ── the merge, on a fixture that separates every case ────────────────────────────────────
	const fixtureRubric = parseRubric(readFileSync(path.join(REPO_ROOT, RUBRIC), "utf8")).predicates;
	const fixtureRun = {
		totals: { routes: 3, redirectOnly: 1, real: 2 },
		manifest: {
			routes: [
				{ route: "/a", isRedirectOnly: false },
				{ route: "/b", isRedirectOnly: false },
				{ route: "/r", isRedirectOnly: true },
			],
		},
		scored: Object.fromEntries(
			ROUTE_STATE_PREDICATES.map((id) => [
				id,
				id === "S2"
					? { pass: ["/a"], fail: [{ route: "/b", detail: "two widths" }], na: { "redirect-only": ["/r"] } }
					: { pass: ["/a", "/b", "/r"], fail: [], na: {} },
			]),
		),
	};
	const fixtureSurface = {
		baseline: 2,
		debt: 2,
		findings: [
			// /a's own component: two type_scale hits, both recorded DEBT — still a FAIL.
			{ rule: "type_scale", file: "apps/console/components/a.tsx", line: 1, text: "text-[13px]" },
			{ rule: "type_scale", file: "apps/console/components/a.tsx", line: 2, text: "text-[13px]" },
			// /a again: a second definition of the status vocabulary — H3's instrument since #3797,
			// recorded DEBT, so still a FAIL.
			{ rule: "status_badge", file: "apps/console/components/a.tsx", line: 12, text: 'active: "bg-green",\n\tfailed:' },
			// /b's own component: one page_title, a recorded DECISION — excused, so PASS.
			{ rule: "page_title", file: "apps/console/components/b.tsx", line: 1, text: "<h1" },
			// a shared chrome file: in no page closure.
			{ rule: "format", file: "apps/console/components/shell/side.tsx", line: 1, text: ".toFixed(" },
			// outside the private tree entirely.
			{ rule: "format", file: "apps/console/components/auth/form.tsx", line: 1, text: ".toFixed(" },
			// mapped to no predicate: counted, scored nowhere.
			{ rule: "empty_state", file: "apps/console/components/a.tsx", line: 9, text: "text-center py-8" },
			// OUTSIDE `apps/console` ENTIRELY (#4309's `shared_ui` scope). It is in NO closure and
			// can never be — `resolveSpecifier` does not follow `@repo/*` — so filing it as
			// "outside every private route's module graph" would assert unimportedness the graph
			// cannot testify to. It gets its own bucket, and the reach assertion below sums it.
			{ rule: "ink_alpha", file: "packages/ui/src/funnel-filter.tsx", line: 1, text: "text-muted-foreground/70" },
		],
		entries: [
			{ section: "page_title", path: "apps/console/components/b.tsx", hits: 1, kind: "decision" },
			{ section: "type_scale", path: "apps/console/components/a.tsx", hits: 2, kind: "debt" },
			{ section: "empty_state", path: "apps/console/components/a.tsx", hits: 1, kind: "debt" },
			{ section: "status_badge", path: "apps/console/components/a.tsx", hits: 1, kind: "debt" },
			{ section: "ink_alpha", path: "packages/ui/src/funnel-filter.tsx", hits: 1, kind: "debt" },
		],
	};
	// ── the live half's fixture ──────────────────────────────────────────────────────────────
	// Hand-built, with hand-written expectations. Every case the join has to get right is separated:
	// a PASS, a FAIL, an N/A with a declared reason, a route the permissions run never reached, and
	// a route the primary run only partly covered.
	const liveRecord = (route, predicate, verdict, extra = {}) => ({ route, predicate, verdict, ...extra });
	const fixtureLive = {
		source: { run: "https://example.invalid/runs/1", commit: "0123456789abcdef0123456789abcdef01234567" },
		sections: {
			routes: {
				runKey: "fixture-org",
				records: [
					liveRecord("/a", "T5", "PASS"),
					liveRecord("/a", "T6", "PASS"),
					liveRecord("/a", "R1", "PASS"),
					liveRecord("/a", "R2", "N/A", { reason: "opens-no-overlay" }),
					liveRecord("/a", "R3", "PASS"),
					liveRecord("/a", "R4", "FAIL", { detail: "1 overlapping pair of interactive elements at 768w" }),
					liveRecord("/a", "R5", "FAIL", { detail: "color-contrast (serious) ×9" }),
					liveRecord("/a", "R6", "PASS"),
					liveRecord("/a", "R7", "PASS"),
					liveRecord("/b", "T5", "N/A", { reason: "no-empty-state" }),
					liveRecord("/b", "T6", "PASS"),
					liveRecord("/b", "R1", "PASS"),
					liveRecord("/b", "R2", "PASS"),
					liveRecord("/b", "R3", "PASS"),
					liveRecord("/b", "R4", "PASS"),
					liveRecord("/b", "R5", "PASS"),
					liveRecord("/b", "R6", "PASS"),
					liveRecord("/b", "R7", "PASS"),
					liveRecord("/r", "T5", "N/A", { reason: "no-empty-state" }),
					liveRecord("/r", "T6", "N/A", { reason: "redirect-only" }),
					liveRecord("/r", "R1", "N/A", { reason: "redirect-only" }),
					liveRecord("/r", "R2", "N/A", { reason: "opens-no-overlay" }),
					liveRecord("/r", "R3", "N/A", { reason: "redirect-only" }),
					liveRecord("/r", "R4", "N/A", { reason: "redirect-only" }),
					liveRecord("/r", "R5", "PASS"),
					liveRecord("/r", "R6", "PASS"),
					// R7 on /r is DELIBERATELY absent — the gap the join must fill with NOT MEASURED.
				],
			},
			permissions: {
				runKey: "fixture-member-org",
				records: [
					liveRecord("/a", "T7", "PASS"),
					liveRecord("/b", "T7", "FAIL", { detail: "the member is refused and the page renders a blank, not a deliberate state" }),
					// /r is absent: `permissions.spec` drives only the org-only routes.
				],
			},
			// POPULATED since #4901, and shaped like what the first real import brought back: a
			// PASS, a FAIL, an N/A on the redirect-only route, and — the case this section exists
			// to keep straight — an F8/F9 pair WITHHELD by the RUN rather than by the page. #4881
			// made that distinction deliberate: a bar whose list never narrowed cannot tell a
			// working filter from a broken one, so it reports NOT MEASURED and never a vacuous
			// PASS. The fixture therefore carries both kinds of withholding on one route.
			interaction: {
				runKey: "fixture-interaction-org",
				records: [
					liveRecord("/a", "F8", "PASS"),
					liveRecord("/a", "F9", "PASS"),
					liveRecord("/a", "F10", "FAIL", { detail: 'a nonsense search rendered no `[data-slot="empty"]` inside `main`' }),
					liveRecord("/a", "R8", "PASS"),
					liveRecord("/b", "F8", "NOT MEASURED", { reason: "the list rendered 1 row(s); a filter over fewer than 2 narrows nothing" }),
					liveRecord("/b", "F9", "NOT MEASURED", { reason: "the list rendered 1 row(s); a filter over fewer than 2 narrows nothing" }),
					liveRecord("/b", "F10", "PASS"),
					liveRecord("/b", "R8", "FAIL", { detail: "1 enabled control did nothing within 1000ms — of 4 controls enumerated on this route" }),
					liveRecord("/r", "F8", "N/A", { reason: "not-a-list-page" }),
					liveRecord("/r", "F9", "N/A", { reason: "not-a-list-page" }),
					liveRecord("/r", "F10", "N/A", { reason: "not-a-list-page" }),
					liveRecord("/r", "R8", "N/A", { reason: "redirect-only" }),
				],
			},
			// Family B (#6116). No FAIL here on purpose: a B FAIL is held to `BEHAVIOUR_LEDGER`, and the
			// ledger's two directions are driven on their own fixture below. What this section keeps
			// straight is the one NOT MEASURED family B is built to produce — an answered empty state —
			// and the structural N/A B2 declares for a route with no loading boundary.
			behaviour: {
				runKey: "fixture-behaviour-org",
				records: [
					...["B1", "B2", "B3", "B4", "B5"].map((id) => liveRecord("/a", id, "PASS")),
					liveRecord("/b", "B1", "NOT MEASURED", { reason: "answered-empty — the route's answered render is its empty state" }),
					liveRecord("/b", "B2", "N/A", { reason: "no-loading-boundary" }),
					...["B3", "B4", "B5"].map((id) => liveRecord("/b", id, "PASS")),
					...["B1", "B2", "B3", "B4", "B5"].map((id) => liveRecord("/r", id, "N/A", { reason: "redirect-only" })),
				],
			},
		},
	};
	// ── family F's fixture ───────────────────────────────────────────────────────────────────
	// Hand-written, and it separates every case the join has to get right: a list page that passes,
	// one predicate FAILING on it, a second list page whose F7 is WITHHELD because the only builder
	// it reaches is declared undriven, and a page with no filter store at all — N/A on all seven,
	// with the ONE reason RUBRIC.md declares for this family.
	// The STATIC F rows — the live ones (F8–F10, #4278) are joined from the live fixture below.
	const F_IDS = fixtureRubric.filter((p) => p.family === "F" && !(p.id in NOT_SCORED_STATICALLY)).map((p) => p.id);
	const fixtureFilter = [
		...F_IDS.map((id) =>
			id === "F3"
				? { route: "/a", predicate: id, verdict: "FAIL", detail: "useWidgetFilters: the normalized query object is not in the TanStack key" }
				: { route: "/a", predicate: id, verdict: "PASS" },
		),
		...F_IDS.map((id) =>
			id === "F7"
				? { route: "/b", predicate: id, verdict: "NOT MEASURED", reason: "the only facet-bearing builder this page reaches is declared undriven" }
				: { route: "/b", predicate: id, verdict: "PASS" },
		),
		...F_IDS.map((id) => ({ route: "/r", predicate: id, verdict: "N/A", reason: "not-a-list-page" })),
	];

	const fixtureDebt = {
		R4: { owner: "#1", why: "one shell defect" },
		R5: { owner: "#2", why: "the axe residue" },
		T7: { owner: "#3", why: "a blank where a state belongs" },
		F10: { owner: "#4", why: "a nonsense search that lands nowhere" },
		R8: { owner: "#5", why: "one inert control" },
	};

	const view = buildView({ behaviourLedger: {},
		run: fixtureRun,
		rubricPredicates: fixtureRubric,
		filterVerdicts: fixtureFilter,
		surface: fixtureSurface,
		live: fixtureLive,
		liveDebt: fixtureDebt,
		pageClosures: new Map([
			["/a", new Set(["apps/console/app/a/page.tsx", "apps/console/components/a.tsx"])],
			["/b", new Set(["apps/console/app/b/page.tsx", "apps/console/components/b.tsx"])],
			["/r", new Set(["apps/console/app/r/page.tsx"])],
		]),
		chromeClosure: new Set(["apps/console/components/shell/side.tsx"]),
	});
	const verdict = (route, predicate) => view.verdicts.find((v) => v.route === route && v.predicate === predicate);
	ok("a finding in a page's own surface FAILS that page", verdict("/a", "H8").verdict === "FAIL");
	ok("...and does NOT fail a page that does not import it", verdict("/b", "H8").verdict === "PASS");
	ok("a `lifts:` (debt) entry does NOT excuse the occurrence — RUBRIC.md's H8 rule", view.predicates.H8.fail === 1);
	ok("a `reason:` (decision) entry DOES excuse it", verdict("/b", "H1").verdict === "PASS" && view.predicates.H1.fail === 0);
	ok("a chrome-only finding fails NO route", verdict("/a", "H5").verdict === "PASS" && verdict("/b", "H5").verdict === "PASS");
	ok("a redirect-only route passes the H rows on an empty surface", verdict("/r", "H8").verdict === "PASS");
	ok(
		"the static H half emits no N/A at all",
		Object.values(RULE_PREDICATE).every((id) => view.predicates[id].na === 0 && Object.keys(view.predicates[id].naReasons).length === 0),
	);
	ok("a route-state N/A flows through with its reason", verdict("/r", "S2").verdict === "N/A" && verdict("/r", "S2").reason === "redirect-only");
	ok("...and N/A leaves the denominator: S2 is 1 PASS / 1 FAIL / 1 N/A = 0.50", view.predicates.S2.score === 0.5);
	ok("score is null, not 0, when nothing was measured", scoreOf(0, 0) === null);
	// #3797. H3 was the last predicate with no instrument; the `none` branch stays for the next one.
	ok(
		"only B6 is un-instrumented — it waits for the real-time bus (#6115) — and the total says so",
		Object.entries(view.predicates).filter(([, p]) => p.instrument === "none").map(([id]) => id).join(",") === "B6" && view.totals.notInstrumented === 1,
	);
	ok(
		"H3 is scored by `check-shared-surface`, and a second status map FAILS the page that imports it",
		view.predicates.H3.instrument === "check-shared-surface" && verdict("/a", "H3").verdict === "FAIL" && verdict("/b", "H3").verdict === "PASS" && view.predicates.H3.fail === 1,
	);
	// #3796. Before it, all seven of these were `kind: "none"` and every cell rendered `—`.
	ok(
		"family F is SCORED, by `check-filter-standard`",
		["F1", "F2", "F3", "F4", "F5", "F6", "F7"].every((id) => view.predicates[id].instrument === "check-filter-standard"),
	);
	ok("...F3 carries the fixture's one FAIL", view.predicates.F3.fail === 1 && view.predicates.F3.pass === 1);
	ok("...F7's withheld cell is NOT MEASURED, never N/A and never a pass", view.predicates.F7.notMeasured === 1 && view.predicates.F7.na === 1 && view.predicates.F7.pass === 1);
	ok(
		"...and every F N/A carries the ONE reason RUBRIC.md declares for this family",
		["F1", "F2", "F3", "F4", "F5", "F6", "F7"].every((id) => Object.keys(view.predicates[id].naReasons).every((r) => r === "not-a-list-page")),
	);
	raises(
		"an F cell with NO verdict RAISES rather than scoring a short denominator",
		() =>
			buildView({ behaviourLedger: {},
				run: fixtureRun,
				rubricPredicates: fixtureRubric,
				filterVerdicts: fixtureFilter.filter((v) => !(v.route === "/a" && v.predicate === "F5")),
				surface: fixtureSurface,
				live: fixtureLive,
				liveDebt: fixtureDebt,
				pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]),
				chromeClosure: new Set(),
			}),
		"no cell for F5 on /a",
	);
	raises(
		"...and a DUPLICATE F cell raises rather than being counted twice",
		() =>
			buildView({ behaviourLedger: {},
				run: fixtureRun,
				rubricPredicates: fixtureRubric,
				filterVerdicts: [...fixtureFilter, { route: "/a", predicate: "F1", verdict: "PASS" }],
				surface: fixtureSurface,
				live: fixtureLive,
				liveDebt: fixtureDebt,
				pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]),
				chromeClosure: new Set(),
			}),
		"F1 on /a twice",
	);
	ok("a live predicate IS scored — from the committed records, not from the tree", view.predicates.R2.instrument === "live" && view.predicates.R2.pass === 1 && view.predicates.R2.na === 2);
	ok(
		"the F column is instrumented on all ten rows — seven static, three live — and carries a number",
		view.routes.every((r) => r.families.F.instrumented === 10 && r.families.F.of === 10) && view.routes[0].families.F.score !== null,
	);
	// THE TWO KINDS OF WITHHOLDING MUST NOT COLLAPSE (#4881, #4901). `/b`'s F column carries F7
	// withheld by the static half and F8/F9 withheld by the RUN, and every other F row on it passes:
	// the cell must print a score AND the count it is a score over, or a 7-of-7 reads as a 10-of-10.
	ok(
		"...and a family with some predicates withheld prints the count beside the score",
		cell(view.routes.find((r) => r.route === "/b").families.F) === "7/7 · 1.00 · 3 withheld",
	);
	ok(
		"...while a page with no filter store at all is `all N/A` — a claim about the PAGE, from both halves",
		cell(view.routes.find((r) => r.route === "/r").families.F) === "all N/A",
	);
	ok(
		"...and `all N/A or withheld` stays a distinct rendering, for the mixed family the fixture no longer produces",
		cell({ instrumented: 10, of: 10, pass: 0, fail: 0, na: 7, notMeasured: 3, score: null }) === "all N/A or withheld" &&
			cell({ instrumented: 10, of: 10, pass: 0, fail: 0, na: 0, notMeasured: 10, score: null }) === "all withheld (10)",
	);
	// THE OVERALL COLUMN STATES ITS ZERO. `/a` withholds nothing and `/b` withholds three, and the
	// two must not render the same shape — that is the whole defect #4901 was opened about, one
	// level up from the family cells.
	ok(
		"the overall cell carries the withheld count, and carries it when it is ZERO",
		// `/a` withholds exactly R9 and R11 — the pending `vitals` section (#9379) — and nothing else.
		overallCell(view.routes.find((r) => r.route === "/b").overall, 33).endsWith("· 6 withheld of 33") &&
			overallCell(view.routes.find((r) => r.route === "/a").overall, 33).endsWith("· 2 withheld of 33") &&
			overallCell({ pass: 1, fail: 0, na: 0, notMeasured: 0, score: 1 }, 33).endsWith("· 0 withheld of 33"),
	);
	ok(
		"...and a route's withheld count is the one the verdict list actually holds, not a rendering",
		view.routes.find((r) => r.route === "/b").overall.notMeasured ===
			view.verdicts.filter((v) => v.route === "/b" && v.verdict === "NOT MEASURED").length,
	);
	ok("...and the T column is now 7 of 7 — 4 static plus 3 live", view.routes[0].families.T.instrumented === 7 && view.routes[0].families.T.of === 7);

	// RECONCILIATION: every finding is accounted for on both axes, and the two axes agree.
	const rec = view.reconciliation.byRule;
	const total = Object.values(rec).reduce((n, r) => n + r.total, 0);
	const byLedger = Object.values(rec).reduce((n, r) => n + r.decision + r.debt + r.unlisted, 0);
	const byReach = Object.values(rec).reduce((n, r) => n + r.inPageClosure + r.chromeOnly + r.sharedPackage + r.offTree, 0);
	ok("every finding is accounted for by ledger", total === fixtureSurface.findings.length && byLedger === total);
	ok("...and by reach, independently", byReach === total);
	ok("a chrome-only file is named", view.reconciliation.chromeOnlyFiles.some((f) => f.file.endsWith("shell/side.tsx")));
	ok("an off-tree file is named", view.reconciliation.offTreeFiles.some((f) => f.file.endsWith("auth/form.tsx")));
	// A `packages/**` FINDING IS NOT "UNIMPORTED", AND THE REPORT MUST NOT SAY SO. `resolveSpecifier`
	// follows neither `@repo/*` nor any other bare specifier, so such a file can never enter a page
	// closure or the chrome closure — and the `else` it used to fall into prints a paragraph whose
	// whole claim is that no private page imports the file. Both directions are pinned: it lands in
	// `sharedPackage`, and it is ABSENT from `offTreeFiles`.
	ok(
		"a shared-package finding gets its own bucket",
		rec.ink_alpha.sharedPackage === 1 && rec.ink_alpha.offTree === 0 && rec.ink_alpha.inPageClosure === 0 && rec.ink_alpha.chromeOnly === 0,
	);
	ok("...and is named there", view.reconciliation.sharedPackageFiles.some((f) => f.file === "packages/ui/src/funnel-filter.tsx"));
	ok("...and NOT in the off-tree table, which claims nothing imports its rows", !view.reconciliation.offTreeFiles.some((f) => f.file.startsWith("packages/")));
	ok(
		"...and the rendered off-tree paragraph does not carry it",
		!renderScoreboard(view).split("**Outside every private route's module graph**")[1].split("\n\n")[0].includes("packages/ui/src/funnel-filter.tsx"),
	);
	ok("empty_state is counted AND scored, as H9 (#3798)", rec.empty_state.total === 1 && rec.empty_state.predicate === "H9" && rec.empty_state.owner === null);
	// "Found nothing" and "was not run" must not render the same. The fixture trips seven of the
	// TEN rules; the other three must still have a row, reading 0.
	//
	// The count is written out rather than derived from the rule table on purpose: it is the
	// denominator, and a denominator that updates itself cannot notice a rule that stopped being
	// reported. It moved 9 → 10 with `ink_alpha` (#4309), which is the change being asserted.
	ok(
		"a rule that found NOTHING still gets a row reading 0, rather than no row at all",
		Object.keys(rec).length === 10 && rec.data_table.total === 0 && rec.stat_strip.total === 0,
	);
	ok("ink_alpha is counted, and mapped to NO predicate — it warns about R5, it is not R5's verdict (#4309)", rec.ink_alpha.total === 1 && rec.ink_alpha.predicate === null && rec.ink_alpha.owner === "#4309");
	ok("status_badge is counted AND scored, as H3 (#3797)", rec.status_badge.total === 1 && rec.status_badge.predicate === "H3" && rec.status_badge.owner === null);
	ok("...and it is rendered", renderScoreboard(view).includes("| `stat_strip` | H6 | 0 |"));
	ok(
		"a family whose every predicate is N/A for a route reads `all N/A`, not `0/0`",
		cell({ instrumented: 4, of: 4, pass: 0, fail: 0, na: 4, notMeasured: 0, score: null }) === "all N/A",
	);
	// THE LEDGER IS PER OCCURRENCE. An entry declaring 2 hits does not absorb a third — that third
	// is new drift, `check-shared-surface` is red on it, and `unlisted` is the column this report
	// tells a reader to look at first. Reading the ledger per FILE hides it, and hides it in the
	// direction that reports a clean board.
	const overflowed = buildView({ behaviourLedger: {},
		run: fixtureRun,
		rubricPredicates: fixtureRubric,
		filterVerdicts: fixtureFilter,
		live: fixtureLive,
		liveDebt: fixtureDebt,
		surface: {
			...fixtureSurface,
			findings: [...fixtureSurface.findings, { rule: "type_scale", file: "apps/console/components/a.tsx", line: 3, text: "text-[13px]" }],
		},
		pageClosures: new Map([["/a", new Set(["apps/console/components/a.tsx"])], ["/b", new Set()], ["/r", new Set()]]),
		chromeClosure: new Set(),
	});
	ok(
		"a third occurrence in a file whose entry declares two is UNLISTED, not absorbed into debt",
		overflowed.reconciliation.byRule.type_scale.debt === 2 && overflowed.reconciliation.byRule.type_scale.unlisted === 1,
	);
	raises(
		"a rule id that maps to nothing and is not declared unmapped RAISES",
		() =>
			buildView({ behaviourLedger: {},
				run: fixtureRun,
				rubricPredicates: fixtureRubric,
		filterVerdicts: fixtureFilter,
				live: fixtureLive,
				liveDebt: fixtureDebt,
				surface: { ...fixtureSurface, findings: [...fixtureSurface.findings, { rule: "brand_new_rule", file: "apps/console/components/a.tsx", line: 1, text: "x" }] },
				pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]),
				chromeClosure: new Set(),
			}),
		"brand_new_rule",
	);
	raises(
		"...including one that only appears in the allowlist",
		() =>
			buildView({ behaviourLedger: {},
				run: fixtureRun,
				rubricPredicates: fixtureRubric,
		filterVerdicts: fixtureFilter,
				live: fixtureLive,
				liveDebt: fixtureDebt,
				surface: { ...fixtureSurface, entries: [...fixtureSurface.entries, { section: "ghost_rule", path: "x", hits: 1, kind: "debt" }] },
				pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]),
				chromeClosure: new Set(),
			}),
		"ghost_rule",
	);

	// ── the live half ────────────────────────────────────────────────────────────────────────
	ok(
		"the five sections partition the twenty-one live predicates, disjointly",
		livePredicateSections().size === 21 &&
			[...livePredicateSections()].filter(([, k]) => k === "vitals").map(([id]) => id).sort().join(",") === "R11,R9" &&
			[...livePredicateSections()].filter(([, k]) => k === "behaviour").map(([id]) => id).sort().join(",") === "B1,B2,B3,B4,B5" &&
			[...livePredicateSections()].filter(([, k]) => k === "permissions").map(([id]) => id).join(",") === "T7" &&
			[...livePredicateSections()].filter(([, k]) => k === "interaction").map(([id]) => id).sort().join(",") === "F10,F8,F9,R8",
	);
	raises(
		"a live predicate declaring a section LIVE_SECTIONS does not define RAISES",
		() => livePredicateSections({ R1: { kind: "live", section: "ghosts", why: "x" } }, LIVE_SECTIONS),
		"which LIVE_SECTIONS does not define",
	);
	raises(
		"a section no predicate reads RAISES — an artifact nobody reads has an absence that looks clean",
		() => livePredicateSections({ R1: { kind: "live", section: "routes", why: "x" } }, LIVE_SECTIONS),
		"owns NO predicate",
	);

	// THE DECISION MIRRORS ITS EMITTER. `e2e/audit/report.ts` declares the N/A reasons at the point a
	// verdict is written; this file re-declares them at the point one is read. A hand-copied list is
	// exactly what decays silently, so the emitter's own table is parsed and compared.
	const reportSrc = readFileSync(path.join(REPO_ROOT, LIVE_REPORT_TS), "utf8");
	const naBlock = reportSrc.match(/export const NA_REASONS = \{([\s\S]*?)\n\} as const;/);
	/** @type {Record<string, string[]>} */
	const mirrored = {};
	for (const line of (naBlock?.[1] ?? "").split("\n")) {
		const m = line.match(/^\s*([A-Z]\d+):\s*(\[[^\]]*\]),\s*$/);
		if (m !== null) mirrored[m[1]] = JSON.parse(m[2].replace(/'/g, '"'));
	}
	// The comparison is worthless if the parse found nothing, so that is asserted FIRST and
	// separately — "the emitter's table is empty" and "the emitter's table matches" must not read
	// the same.
	ok(`the ${LIVE_REPORT_TS} NA_REASONS table parses, and is not empty`, naBlock !== null && Object.keys(mirrored).length === 21);
	ok(
		"...and LIVE_NA_REASONS mirrors it exactly, key for key and reason for reason",
		JSON.stringify(Object.entries(mirrored).sort()) === JSON.stringify(Object.entries(LIVE_NA_REASONS).map(([k, v]) => [k, [...v]]).sort()),
	);
	ok(
		"...including the three that are NEVER N/A — an empty list is the assertion, not an omission",
		LIVE_NA_REASONS.R5.length === 0 && LIVE_NA_REASONS.R6.length === 0 && LIVE_NA_REASONS.R7.length === 0,
	);

	// R8'S NAME MATCHER MIRRORS THE CENSUS'S VERB LIST. `scripts/check-destructive-actions.mjs` is
	// the ONE definition of "this verb destroys something"; `e2e/audit/inert.ts` needs the same set
	// to decide which UNREGISTERED control it must refuse to activate. A second hand-kept list is
	// what stops matching silently, so both are parsed out of their own files and compared — and the
	// "did the parse find anything" question is asked FIRST and separately, because an empty parse
	// and a matching parse must not read the same.
	const inertSrc = readFileSync(path.join(REPO_ROOT, "apps/console/e2e/audit/inert.ts"), "utf8");
	const censusSrc = readFileSync(path.join(REPO_ROOT, "scripts/check-destructive-actions.mjs"), "utf8");
	const inertVerbs = (inertSrc.match(/export const DESTRUCTIVE_VERBS = \[([\s\S]*?)\] as const;/)?.[1] ?? "").match(/"([a-z]+)"/g)?.map((v) => v.slice(1, -1)) ?? [];
	const censusVerbs = censusSrc.match(/export const DESTRUCTIVE_VERB =\s*\/\^\(([a-z|]+)\)/)?.[1]?.split("|") ?? [];
	ok("the destructive verb lists both PARSE, and neither is empty", inertVerbs.length > 0 && censusVerbs.length > 0);
	ok(
		"...and e2e/audit/inert.ts's R8 name matcher is the census's verb set, verb for verb",
		inertVerbs.slice().sort().join(",") === censusVerbs.slice().sort().join(","),
	);

	// ── the `awaitingFirstImport` marker, in BOTH directions, on hand-built sections ──────────
	// Hand-built rather than the real constant on purpose: `LIVE_SECTIONS` is one state of the world
	// at a time, and a check that can only exercise today's state stops exercising anything the day
	// the marker is deleted. The forward direction (a section with no marker and no records) is the
	// vacuity control's, asserted with the rest of them below.
	const pendingSection = { artifact: "test-results/x.json", awaitingFirstImport: { since: "#4277", why: "its leg has not run" } };
	const settledSection = { artifact: "test-results/x.json" };
	ok("a PENDING section with no records is legal — that is what the marker is for", staleImportMarkerProblem("x", pendingSection, 0) === null);
	ok(
		"...and a PENDING section that CARRIES records raises, naming the edit that clears it",
		(staleImportMarkerProblem("x", pendingSection, 3) ?? "").includes("delete that marker"),
	);
	ok("a settled section is not the marker's business, with records or without", staleImportMarkerProblem("x", settledSection, 3) === null && staleImportMarkerProblem("x", settledSection, 0) === null);

	// ── evidence summaries: hand-built shapes, hand-written expectations ──────────────────────
	// Never a value the summariser computed. Each shape is the one `e2e/audit/routes.spec.ts` and
	// `permissions.spec.ts` really record — six of the ten FAIL nowhere on today's tree, so without
	// these their branches would ship untested.
	ok(
		"R1 names the widths the body overflowed at, and nothing else",
		summariseLiveEvidence("R1", [
			{ width: 768, scrollWidth: 812, clientWidth: 768, offenders: ["x"] },
			{ width: 1280, scrollWidth: 1280, clientWidth: 1280, offenders: [] },
			{ width: 1440, scrollWidth: 1600, clientWidth: 1440, offenders: [] },
		]) === "the body overflows horizontally at 768w, 1440w",
	);
	raises(
		"...and a one-pixel difference is not an overflow — the spec's own +1 tolerance, mirrored",
		() => summariseLiveEvidence("R1", [{ width: 768, scrollWidth: 769, clientWidth: 768, offenders: [] }]),
		"finds no overflowing width in its evidence",
	);
	// The container fixtures below are `e2e/audit/predicates.ts`'s own `ScrollContainer` — every
	// field the recorder publishes, `scrollHeight`/`clientHeight`/`overflowY` included. A fixture
	// carrying only `isShellScroller` is not the wire shape and could not exercise the `--cl-gap`
	// clause at all, which is the whole subject of #3934.
	//
	// The first numbers are `[project]/environments`'s real ones from the committed run: a
	// `@repo/ui/table` scroll wrapper at 86/83, three pixels of phantom scroll that #3885 measured
	// by hand and wrote into `LIVE_DEBT` because nothing in the record said it.
	const CL_GAP_DIAGNOSIS =
		" — scrolling by exactly 3px at every width, which is `--cl-gap`: a `.vx-clamp` child flush " +
		"against the container draws its corner marks OUTSIDE its box (4px, 2px under `--tight`) and " +
		"the container measures the decoration as content. #3934";
	ok(
		"R3 counts the containers that are not the shell's, and agrees with itself about number",
		summariseLiveEvidence("R3", [
			{ width: 768, containers: [{ description: "div[data-slot=table-scroll]", isShellScroller: false, scrollHeight: 86, clientHeight: 83, overflowY: "auto" }] },
			{ width: 1280, containers: [{ description: "main", isShellScroller: true, scrollHeight: 1402, clientHeight: 900, overflowY: "auto" }] },
		]) === `1 scroll container that is not the shell's at 768w${CL_GAP_DIAGNOSIS}`,
	);
	ok(
		"...and names the overflow as `--cl-gap` for the OTHER measured instance too — 4px, the base clamp",
		summariseLiveEvidence("R3", [
			{ width: 1920, containers: [{ description: "div[data-slot=scroll-area-viewport]", isShellScroller: false, scrollHeight: 36, clientHeight: 32, overflowY: "scroll" }] },
		]) ===
			"1 scroll container that is not the shell's at 1920w — scrolling by exactly 4px at every " +
			"width, which is `--cl-gap`: a `.vx-clamp` child flush against the container draws its " +
			"corner marks OUTSIDE its box (4px, 2px under `--tight`) and the container measures the " +
			"decoration as content. #3934",
	);
	ok(
		"...and two containers is the defect even when one of them IS the shell's — counted as a TOTAL, not as 'not the shell's'",
		summariseLiveEvidence("R3", [
			{
				width: 1920,
				containers: [
					{ description: "main", isShellScroller: true, scrollHeight: 1400, clientHeight: 900, overflowY: "auto" },
					{ description: "div.overflow-y-auto", isShellScroller: false, scrollHeight: 1400, clientHeight: 900, overflowY: "auto" },
				],
			},
		]) === "2 scroll containers where only the shell's is allowed at 1920w — scrolling by 500px at every width, which is not `--cl-gap`'s 2–4px",
	);
	// The three branches that must not read like the one above. A clause that fell silent, or that
	// printed a confident number it did not measure, would turn "we could not tell" into "not the
	// clamp" — which is the failure this file names most often, wearing a new coat.
	ok(
		"...a distance that VARIES with width is ruled OUT as `--cl-gap`, because a fixed-px decoration cannot be responsive",
		summariseLiveEvidence("R3", [
			{ width: 768, containers: [{ description: "div", isShellScroller: false, scrollHeight: 40, clientHeight: 36, overflowY: "auto" }] },
			{ width: 1920, containers: [{ description: "div", isShellScroller: false, scrollHeight: 300, clientHeight: 36, overflowY: "auto" }] },
		]) ===
			"1 scroll container that is not the shell's at 768w, 1920w — scrolling by 4–264px, a " +
			"distance that VARIES with width and so is not `--cl-gap`, which is fixed px",
	);
	ok(
		"...a container with no numeric geometry reports the overflow UNMEASURED rather than ruling `--cl-gap` out",
		summariseLiveEvidence("R3", [
			{ width: 768, containers: [{ description: "div", isShellScroller: false, overflowY: "auto" }] },
		]) ===
			"1 scroll container that is not the shell's at 768w — how far they scroll is UNMEASURED, " +
			"not zero: at least one container carries no numeric `scrollHeight`/`clientHeight`, so " +
			"`--cl-gap` can be neither named nor ruled out",
	);
	ok(
		"...and two shell scrollers is still a FAIL, with nothing foreign to weigh — `<main>` and the document can both scroll",
		summariseLiveEvidence("R3", [
			{
				width: 1280,
				containers: [
					{ description: "html", isShellScroller: true, scrollHeight: 1400, clientHeight: 900, overflowY: "visible" },
					{ description: "main", isShellScroller: true, scrollHeight: 1200, clientHeight: 860, overflowY: "auto" },
				],
			},
		]) ===
			"2 scroll containers where only the shell's is allowed at 1280w — every container in the " +
			"record IS a shell scroller (`<main>` and the document can both scroll), so there is no " +
			"foreign overflow to weigh against `--cl-gap`",
	);
	// The drift guard for the one thing above that is a hardcode. `CL_GAP_PX` is not read from
	// `tokens.css` on the import path, deliberately — so it is checked against the real file HERE,
	// where a change to the token fails a self-test instead of quietly making every future R3
	// diagnosis wrong. Both declarations are asserted: the base rule's and `--tight`'s.
	{
		const tokens = readFileSync(path.join(REPO_ROOT, BRAND_TOKENS), "utf8");
		const declared = [...tokens.matchAll(/--cl-gap:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
		ok(
			`${BRAND_TOKENS} still declares both \`--cl-gap\` values, and CL_GAP_PX still names them`,
			declared.length === 2 && declared.includes(CL_GAP_PX.base) && declared.includes(CL_GAP_PX.tight),
		);
	}
	ok(
		"R4 counts pairs and names the widths, and carries NO element description",
		summariseLiveEvidence("R4", [
			{ width: 768, a: "button#base-ui-_r_2_", b: "span", overlapWidth: 13, overlapHeight: 20 },
			{ width: 1280, a: "button#base-ui-_r_9_", b: "span", overlapWidth: 4, overlapHeight: 20 },
		]) === "2 overlapping pairs of interactive elements at 768w, 1280w",
	);
	// The probe shape is `overlays.ts`'s own, `status` and `misses` included — a fixture that carried
	// only the fields this summary happens to read would not be the wire shape.
	ok(
		"R2 names the overlay kinds that hit-tested below the chrome",
		summariseLiveEvidence("R2", [
			{ kind: "popover-content", triggerIndex: 0, trigger: "Switch organization", status: "measured", points: [{ name: "centre", inside: true }, { name: "top-left", inside: false }], misses: [{ name: "top-left", inside: false }] },
			{ kind: "dialog-content", triggerIndex: 0, trigger: "Open", status: "measured", points: [{ name: "centre", inside: true }], misses: [] },
			{ kind: "tooltip-content", triggerIndex: 1, trigger: "Help", status: "measured", points: [{ name: "centre", inside: false }], misses: [{ name: "centre", inside: false }] },
		]) === "2 overlays hit-tested below the chrome — popover-content, tooltip-content",
	);
	raises(
		"...and a probe that never OPENED is not an overlay below the chrome — `overlays.ts` says so, and this mirrors it",
		() => summariseLiveEvidence("R2", [{ kind: "popover-content", triggerIndex: 0, trigger: "x", status: "did-not-open", points: [], misses: [] }]),
		"finds no measured overlay whose hit-test landed outside it",
	);
	// R5's fixtures carry the shape `e2e/helpers/a11y.ts` actually emits — node groups with axe's
	// own check payload — because the point of #4099 is that the OLD shape (a count and one locator)
	// could not say what failed. The colour values below are axe's verbatim field names and formats:
	// `contrastRatio` a number, `expectedContrastRatio` a string like "4.5:1".
	const contrastGroup = (fg, bg, ratio, count = 1) => ({
		target: "div.x",
		count,
		checks: [
			{
				id: "color-contrast",
				data: { fgColor: fg, bgColor: bg, contrastRatio: ratio, expectedContrastRatio: "4.5:1" },
			},
		],
	});
	// Since #4195 an R5 record is `{ themes, violations }`, not a bare violations array. The themes
	// are part of the evidence because a PASS that cannot name them is byte-identical to the
	// light-only PASS the two-theme scan replaced.
	const BOTH_THEMES = [
		{ theme: "dark", applied: true, background: "rgb(23, 23, 23)", htmlClass: "dark", storedPreference: null },
		{ theme: "light", applied: true, background: "rgb(255, 255, 255)", htmlClass: "", storedPreference: null },
	];
	const r5 = (violations, themes = BOTH_THEMES) => ({ themes, violations });
	ok(
		"R5 names the FAILING COLOUR PAIR and its ratio, not just a rule id and a count",
		summariseLiveEvidence("R5", r5([
			{ id: "label", theme: "dark", impact: "critical", nodes: 4, groups: [{ target: "input", count: 4, checks: [] }], omittedNodes: 0 },
			{ id: "color-contrast", theme: "dark", impact: "serious", nodes: 9, groups: [contrastGroup("#8a8f98", "#0d0f12", 3.7148, 9)], omittedNodes: 0 },
		])) === "dark: color-contrast (serious) ×9 [#8a8f98 on #0d0f12 — 3.71:1, wants 4.5:1], dark: label (critical) ×4 [themes dark, light]",
	);
	ok(
		"...every DISTINCT pair is named, because one token fix does not answer for another",
		summariseLiveEvidence("R5", r5([
			{
				id: "color-contrast",
				theme: "dark",
				impact: "serious",
				nodes: 39,
				groups: [contrastGroup("#8a8f98", "#0d0f12", 3.7148, 30), contrastGroup("#6b7280", "#111318", 2.9, 9)],
				omittedNodes: 0,
			},
		])) ===
			"dark: color-contrast (serious) ×39 [#8a8f98 on #0d0f12 — 3.71:1, wants 4.5:1; #6b7280 on #111318 — 2.90:1, wants 4.5:1] [themes dark, light]",
	);
	// THE THEME MUST BE IN THE RENDERING. The same rule failing the same pair in both paints is TWO
	// facts; rendered without the theme they read as one record duplicated, which is how a dark-only
	// regression hides behind a light one somebody already knows about.
	ok(
		"...the SAME rule and pair in both themes renders as two rows, each naming its theme",
		summariseLiveEvidence("R5", r5([
			{ id: "color-contrast", theme: "light", impact: "serious", nodes: 2, groups: [contrastGroup("#8a8f98", "#ffffff", 3.1, 2)], omittedNodes: 0 },
			{ id: "color-contrast", theme: "dark", impact: "serious", nodes: 2, groups: [contrastGroup("#8a8f98", "#ffffff", 3.1, 2)], omittedNodes: 0 },
		])) ===
			"dark: color-contrast (serious) ×2 [#8a8f98 on #ffffff — 3.10:1, wants 4.5:1], light: color-contrast (serious) ×2 [#8a8f98 on #ffffff — 3.10:1, wants 4.5:1] [themes dark, light]",
	);
	// THE CAP MUST BE IN THE RENDERING, NOT ONLY IN THE RECORD. "measured and clean" and "measured,
	// then truncated" are different facts and this is where a reader meets them.
	ok(
		"...and a violation whose groups were capped SAYS SO, with the number withheld",
		summariseLiveEvidence("R5", r5([
			{ id: "color-contrast", theme: "dark", impact: "serious", nodes: 41, groups: [contrastGroup("#8a8f98", "#0d0f12", 3.7148, 30)], omittedNodes: 11 },
		])) === "dark: color-contrast (serious) ×41 [#8a8f98 on #0d0f12 — 3.71:1, wants 4.5:1, +11 node(s) beyond the group cap] [themes dark, light]",
	);
	ok(
		"...a non-contrast rule that was CAPPED still says so — the cap is not a contrast-only fact",
		summariseLiveEvidence("R5", r5([
			{ id: "label", theme: "light", impact: "critical", nodes: 20, groups: [{ target: "input", count: 12, checks: [] }], omittedNodes: 8 },
		])) === "light: label (critical) ×20 [+8 node(s) beyond the group cap] [themes dark, light]",
	);
	raises(
		"...and a violation with no numeric omittedNodes RAISES — absent is not zero",
		() =>
			summariseLiveEvidence("R5", r5([
				{ id: "label", theme: "dark", impact: "critical", nodes: 2, groups: [{ target: "input", count: 2, checks: [] }] },
			])),
		"carries no numeric `omittedNodes`",
	);
	ok(
		"...a non-contrast rule renders its count alone — it has no colour to name",
		summariseLiveEvidence("R5", r5([
			{ id: "label", theme: "dark", impact: "critical", nodes: 2, groups: [{ target: "input", count: 2, checks: [] }], omittedNodes: 0 },
		])) === "dark: label (critical) ×2 [themes dark, light]",
	);
	// The three R5 FAILs that carry NO violation. Each is a fact about the paints, and each used to
	// be FABRICATED as an axe violation so it would land in this column — which put a claim about
	// the instrument in the page's FAIL column with its cause buried where nothing printed it.
	ok(
		"an R5 record with no violations still renders its themes — a PASS says which paints it covered",
		summariseLiveEvidence("R5", r5([]), "PASS") === "themes dark, light",
	);
	ok(
		"...a theme that DID NOT APPLY is named, so its scan is never read as clean",
		summariseLiveEvidence("R5", r5([], [
			{ theme: "dark", applied: false, background: "rgb(255, 255, 255)", htmlClass: "", storedPreference: "light" },
			{ theme: "light", applied: true, background: "rgb(255, 255, 255)", htmlClass: "", storedPreference: "light" },
		])) === "themes dark DID NOT APPLY, light, both painted the same background",
	);
	ok(
		"...and two themes that painted the SAME background say so — one paint measured twice",
		summariseLiveEvidence("R5", r5([], [
			{ theme: "dark", applied: true, background: "rgb(255, 255, 255)", htmlClass: "dark", storedPreference: null },
			{ theme: "light", applied: true, background: "rgb(255, 255, 255)", htmlClass: "", storedPreference: null },
		])) === "themes dark, light, both painted the same background",
	);
	raises(
		"...and an R5 record with NO themes RAISES — a verdict that cannot name its paints is the light-only verdict again",
		() => summariseLiveEvidence("R5", { violations: [] }),
		"carries no `themes` array",
	);
	ok(
		"R6 counts ALL THREE kinds and the distinct statuses — no URL, no timestamp",
		summariseLiveEvidence("R6", [
			{ kind: "response", status: 400, url: "http://localhost:3000/x", at: "2026-09-02T11:31:07.746Z" },
			{ kind: "console", text: "Failed to load resource", at: "2026-09-02T11:31:07.747Z" },
			{ kind: "response", status: 404, url: "http://localhost:3000/y", at: "2026-09-02T11:31:07.749Z" },
			{ kind: "pageerror", text: "TypeError: x is not a function", at: "2026-09-02T11:31:07.750Z" },
		]) ===
			"1 uncaught page error, 1 console error, 2 failed requests (400, 404), of the first 10 recorded",
	);
	// THE CASE THAT USED TO RENDER "0 console errors, 0 failed requests" FOR A FAIL. `pageerror` is
	// the kind cross-cutting.spec.ts calls fatal, and the old summary counted only the other two, so
	// the sentence contradicted its own verdict. nonEmpty could not catch it — the signal list was
	// non-empty; only the rendering dropped them. This is the row that would have.
	ok(
		"R6 built only of page errors does not render a summary that contradicts the FAIL",
		summariseLiveEvidence("R6", [
			{ kind: "pageerror", text: "TypeError: a", at: "2026-09-02T11:31:07.750Z" },
			{ kind: "pageerror", text: "TypeError: b", at: "2026-09-02T11:31:07.751Z" },
		]) === "2 uncaught page errors, 0 console errors, 0 failed requests, of the first 10 recorded",
	);
	// A kind the recorder gains and this file does not must RAISE, not read as zero of everything.
	ok(
		"R6 refuses a kind it cannot render rather than silently dropping it",
		(() => {
			try {
				summariseLiveEvidence("R6", [{ kind: "websocket", at: "2026-09-02T11:31:07.752Z" }]);
				return false;
			} catch (e) {
				return /websocket/.test(String(e.message));
			}
		})(),
	);
	ok(
		"R7 names the BUDGET, which is a constant, and never the p95, which is the runner's",
		summariseLiveEvidence("R7", { samples: [785, 9000], p95: 9000, budgetMs: 8000 }) === "p95 over the route's 8000ms budget",
	);
	ok(
		"T5 counts the hand-rolled regions",
		summariseLiveEvidence("T5", { shared: 0, handRolled: ["a", "b"], items: 0 }) ===
			"2 hand-rolled empty regions, none resolving to @repo/ui/empty",
	);
	ok(
		"T6 says the fault did not reach the shared error state",
		summariseLiveEvidence("T6", { shellSurvived: true, rendersSharedErrorState: false, errorish: "…" }) ===
			"the injected fault did not render @repo/ui/error-state (the shell survived)",
	);
	ok(
		"T7 distinguishes a redirect from a blank",
		summariseLiveEvidence("T7", { redirectedAway: true }) === "the member is refused and is redirected away rather than shown a state" &&
			summariseLiveEvidence("T7", { redirectedAway: false }) === "the member is refused and the page renders a blank, not a deliberate state",
	);
	// R8's three FAIL shapes. Hand-built, hand-expected — never a value the summariser computed.
	const r8Evidence = (over) => ({ enumerated: 12, activated: 12, inert: [], notActivated: [], disabled: { withReason: 0, noReason: 0 }, external: 0, networkSignal: true, enumeratedFrom: ["main"], ...over });
	ok(
		"R8 names how many enabled controls did nothing, and out of how many were ENUMERATED",
		summariseLiveEvidence("R8", r8Evidence({ inert: [{ control: 'button "Export"', origin: "main" }, { control: 'button "Retry"', origin: "main" }] })) ===
			"2 enabled controls did nothing within 1000ms — of 12 controls enumerated on this route",
	);
	ok(
		"...and an undeclared destructive control is its OWN half of the sentence, not folded into inert",
		summariseLiveEvidence("R8", r8Evidence({ notActivated: [{ control: 'button "Delete runner"', why: "unregistered-destructive" }] })) ===
			"1 control named a destructive verb the ledger does not declare — of 12 controls enumerated on this route",
	);
	ok(
		"...and a route carrying both says both",
		summariseLiveEvidence("R8", r8Evidence({ inert: [{ control: 'button "Export"', origin: "chrome" }], notActivated: [{ control: 'button "Revoke key"', why: "unregistered-destructive" }] })).startsWith(
			"1 enabled control did nothing within 1000ms, 1 control named a destructive verb",
		),
	);
	ok(
		"...and an EXCLUDED control is not a finding — a file chooser and a sign-out are declared, not inert",
		summariseLiveEvidence("R8", r8Evidence({ inert: [{ control: 'button "x"', origin: "main" }], notActivated: [{ control: 'button "Sign out"', why: "session-ending" }, { control: 'button "Upload"', why: "opens-file-chooser" }] })) ===
			"1 enabled control did nothing within 1000ms — of 12 controls enumerated on this route",
	);
	// F8-F10's FAIL shapes (#4278). Hand-built, hand-expected — never a value the summariser computed.
	const f8Steps = (over) => ({ surface: "useJobsFilters", param: "statuses", countSource: "count-pill", steps: { applied: true, survivedReload: true, restoredList: true, resetUrl: true, resetCount: true, ...over } });
	ok(
		"F8 names the step that broke, and says the later ones were NOT REACHED rather than passing them",
		summariseLiveEvidence("F8", f8Steps({ applied: false, survivedReload: null, restoredList: null, resetUrl: null, resetCount: null })) ===
			"applying the first facet option never put a param this surface writes into the URL — 4 later steps not reached",
	);
	ok(
		"...and a reload that loses the selection is its own sentence",
		summariseLiveEvidence("F8", f8Steps({ survivedReload: false, restoredList: null })) === "reload() dropped the filter param from the URL — 1 later step not reached",
	);
	ok(
		"...and two independent failures both appear",
		summariseLiveEvidence("F8", f8Steps({ resetUrl: false, resetCount: false })) === "Reset left a filter param in the URL; Reset did not return the count to the full count",
	);
	raises("...and an F8 FAIL whose five steps all passed RAISES", () => summariseLiveEvidence("F8", f8Steps({})), "failed round-trip step");
	ok(
		"F9 counts moved and vanished options separately, out of how many were compared",
		summariseLiveEvidence("F9", { surface: "s", compared: 5, moved: [{ option: "a", before: 2, after: 1 }], vanished: ["b", "c"] }) ===
			"1 facet option count moved and 2 facet options vanished when the first option was applied — of 5 options compared",
	);
	raises("...and an F9 FAIL with nothing moved and nothing vanished RAISES", () => summariseLiveEvidence("F9", { compared: 5, moved: [], vanished: [] }), "facet option whose count moved");
	ok(
		"F10 names a per-keystroke fetch, and does not blame the RSC refetch the URL rewrite causes",
		summariseLiveEvidence("F10", { debounce: { keystrokes: 6, windowMs: 500, dataRequests: 6, rscRequests: 6 }, empty: { rendered: true, handRolledOutside: 0 } }) ===
			"6 data requests carried the search within 500ms of six keystrokes (at most 1)",
	);
	ok(
		"...and the empty-state half separately",
		summariseLiveEvidence("F10", { debounce: { dataRequests: 1, rscRequests: 6 }, empty: { rendered: false, handRolledOutside: 1 } }) ===
			'a nonsense search rendered no `[data-slot="empty"]` inside `main`; 1 hand-rolled "no results" message outside the shared empty state',
	);
	raises(
		"...and an F10 FAIL that is debounced, empty-stated and clean RAISES",
		() => summariseLiveEvidence("F10", { debounce: { dataRequests: 1, rscRequests: 0 }, empty: { rendered: true, handRolledOutside: 0 } }),
		"undebounced request",
	);
	raises(
		"...and an R8 FAIL with nothing inert and nothing undeclared RAISES — a FAIL whose summary contradicts it",
		() => summariseLiveEvidence("R8", r8Evidence({})),
		"finds no inert control and no undeclared destructive one",
	);

	raises(
		"an evidence shape the summariser does not know RAISES rather than summarising as nothing",
		() => summariseLiveEvidence("R5", [{ id: "label" }]),
		"expected an evidence object",
	);
	raises(
		"...and the array R5 used to take is refused BY NAME, so a stale recorder cannot summarise as nothing",
		() => summariseLiveEvidence("R5", []),
		"expected an evidence object",
	);
	// THE TWO REFUSALS #4099 EXISTS FOR. Both describe a measurement that HAPPENED and was withheld
	// — the state that renders identically to a clean page and is why R5 scored 0.75 while being
	// unfixable. Neither can be satisfied by a recorder that merely runs.
	raises(
		"a violation carrying NO groups RAISES — the recorder has been re-narrowed",
		() => summariseLiveEvidence("R5", r5([{ id: "color-contrast", theme: "dark", impact: "serious", nodes: 9 }])),
		"carries no `groups` array",
	);
	raises(
		"...and a color-contrast FAIL whose groups name no COLOUR PAIR RAISES",
		() =>
			summariseLiveEvidence("R5", r5([
				{ id: "color-contrast", theme: "dark", impact: "serious", nodes: 9, groups: [{ target: "div", count: 9, checks: [] }], omittedNodes: 0 },
			])),
		"names no colour pair",
	);
	// A summary that contradicts the verdict it is attached to is worse than no summary. Each of
	// these is the recorder and this file disagreeing about what the predicate measures.
	// R5's version of this refusal MOVED rather than went away: since #4195 a FAIL can carry no axe
	// violation (a theme that never applied is a failure of the scan, not of the page), so what is
	// refused is a FAIL that no violation AND no theme anomaly explains.
	raises(
		"a FAIL whose evidence holds no violation and no theme anomaly RAISES",
		() => summariseLiveEvidence("R5", r5([]), "FAIL"),
		"names no theme anomaly",
	);
	ok(
		"...and the SAME evidence is fine for a PASS, which is what a clean two-theme scan looks like",
		summariseLiveEvidence("R5", r5([]), "PASS") === "themes dark, light",
	);
	raises("...and a FAIL with no overlapping pair RAISES", () => summariseLiveEvidence("R4", []), "finds no overlapping pair");
	raises("...and a FAIL with no signal RAISES", () => summariseLiveEvidence("R6", []), "finds no console error or failed request");
	raises(
		"...and a T5 FAIL that hand-rolled nothing RAISES",
		() => summariseLiveEvidence("T5", { shared: 0, handRolled: [], items: 0 }),
		"finds no hand-rolled empty region",
	);
	raises(
		"...and an R3 FAIL whose only container IS the shell's RAISES",
		() => summariseLiveEvidence("R3", [{ width: 768, containers: [{ isShellScroller: true }] }]),
		"finds no width with a scroll container that is not the shell's",
	);
	raises(
		"...and a predicate with no summariser at all RAISES",
		() => summariseLiveEvidence("S1", []),
		"no evidence summariser",
	);
	// The one that would otherwise ship a wall clock into a diff-gated region.
	raises(
		"a summary that carries a timestamp or a URL RAISES",
		() =>
			summariseLiveEvidence("R5", r5([
				{ id: "x at 2026-09-02T11:31:07.746Z", theme: "dark", impact: "serious", nodes: 1, groups: [{ target: "a", count: 1, checks: [] }], omittedNodes: 0 },
			])),
		"carries a timestamp or a URL",
	);

	// ── the committed file's own rules ────────────────────────────────────────────────────────
	const described = (key, over) => ({ ...LIVE_SECTIONS[key], runKey: "k", records: [], ...over });
	const liveText = (over) =>
		JSON.stringify({
			version: 1,
			source: fixtureLive.source,
			runs: {
				routes: described("routes"),
				permissions: described("permissions"),
				interaction: described("interaction"),
				behaviour: described("behaviour"),
				...Object.fromEntries(Object.entries(over ?? {}).map(([k, v]) => [k, described(k, v)])),
			},
		});
	ok("a well-formed live file parses", parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "PASS")] } })).sections.routes.records.length === 1);
	raises("a version this file does not know RAISES", () => parseLive(JSON.stringify({ version: 2 })), "expected `version: 1`");
	raises("a file with no provenance RAISES", () => parseLive(JSON.stringify({ version: 1, runs: {} })), "a baseline nobody can cite is not one");
	raises("a missing section RAISES", () => parseLive(JSON.stringify({ version: 1, source: fixtureLive.source, runs: { routes: described("routes") } })), "runs.permissions");
	raises(
		"...including the interaction one, which is EMPTY but not absent — a section nobody declares is a section nobody reads",
		() => parseLive(JSON.stringify({ version: 1, source: fixtureLive.source, runs: { routes: described("routes"), permissions: described("permissions") } })),
		"runs.interaction",
	);
	raises(
		"a section that describes an artifact LIVE_SECTIONS has moved RAISES rather than reading on",
		() => parseLive(JSON.stringify({ version: 1, source: fixtureLive.source, runs: { routes: described("routes", { artifact: "test-results/old.json" }), permissions: described("permissions"), interaction: described("interaction") } })),
		"describe a section that has moved",
	);
	raises(
		"a T7 record inside the PRIMARY run RAISES — the pooling failure report.ts records",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "T7", "PASS")] } })),
		"The two personas must not be pooled",
	);
	raises(
		"an N/A on R5 RAISES — RUBRIC.md declares it NEVER N/A",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R5", "N/A", { reason: "redirect-only" })] } })),
		"none — this predicate is NEVER N/A",
	);
	raises(
		"an N/A with an undeclared reason RAISES",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "N/A", { reason: "looks-fine" })] } })),
		"is not a declared N/A reason",
	);
	raises(
		"an N/A with no reason at all RAISES",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "N/A")] } })),
		"an N/A with no reason is not an N/A",
	);
	raises(
		"a NOT MEASURED with no reason RAISES — it would say nothing about the instrument",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "NOT MEASURED")] } })),
		"says nothing about the instrument",
	);
	raises(
		"a PASS carrying a reason RAISES",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "PASS", { reason: "redirect-only" })] } })),
		"must not carry a reason",
	);
	raises(
		"a verdict outside the four RAISES",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "SKIPPED")] } })),
		"which is not one of PASS, FAIL, N/A, NOT MEASURED",
	);
	raises(
		"the same (route, predicate) twice RAISES — two verdicts for one cell is two answers",
		() => parseLive(liveText({ routes: { runKey: "k", records: [liveRecord("/a", "R1", "PASS"), liveRecord("/a", "R1", "FAIL")] } })),
		"is recorded twice",
	);

	// ── vacuity: "found nothing" must not be reachable from "was not run" ─────────────────────
	const emptyLive = { source: fixtureLive.source, sections: { routes: { runKey: "k", records: [] }, permissions: { runKey: "k", records: [] }, interaction: { runKey: "", records: [] }, behaviour: { runKey: "", records: [] } } };
	ok("a healthy live artifact is clean", liveVacuityProblems(fixtureLive, ["/a", "/b", "/r"]).length === 0);
	ok(
		"an EMPTY live artifact is a problem, not ten predicates nobody failed",
		liveVacuityProblems(emptyLive, ["/a"]).some((p) => p.includes("ZERO records")),
	);
	ok(
		"...and every live predicate with no record anywhere is named — ALL NINETEEN, now that no section is pending",
		liveVacuityProblems(emptyLive, ["/a"]).filter((p) => p.includes("has NO record in any section")).length === 19,
	);
	ok(
		"...including F8-F10 and R8, whose section used to be spared by `awaitingFirstImport` and no longer is (#4901)",
		["F8", "F9", "F10", "R8"].every((id) => liveVacuityProblems(emptyLive, ["/a"]).some((p) => p.startsWith(`${id} has NO record`))) &&
			liveVacuityProblems(emptyLive, ["/a"]).some((p) => p.includes("`interaction`") && p.includes("ZERO records")),
	);
	// THE MARKER'S BRANCH IS STILL UNDER TEST, on an INJECTED table. No real section carries
	// `awaitingFirstImport` since #4901 imported the last one, so nothing in `LIVE_SECTIONS` can
	// reach the branch any more — and an unreachable branch is one that rots silently until the
	// next predicate lands ahead of its leg. The three assertions below are the marker's contract:
	// a pending section is not reported as a vacuous artifact, every cell it owns still joins as
	// NOT MEASURED naming it, and the predicate therefore scores `null` and never 1.
	const pendingTable = { ...LIVE_SECTIONS, interaction: { ...LIVE_SECTIONS.interaction, awaitingFirstImport: { since: "#0", why: "its leg has not run" } } };
	ok(
		"a PENDING section is not reported as a vacuous artifact — that is the marker's whole job",
		!liveVacuityProblems(emptyLive, ["/a"], pendingTable).some((p) => p.includes("`interaction`")) &&
			!liveVacuityProblems(emptyLive, ["/a"], pendingTable).some((p) => p.includes("R8 has NO record")),
	);
	ok(
		"...and its cells still join as NOT MEASURED, naming the marker rather than a coverage gap",
		joinLive(emptyLive, ["/a"], pendingTable).filter((v) => v.predicate === "R8").every((v) => v.verdict === "NOT MEASURED" && v.reason.includes("has never been imported")),
	);
	ok(
		"...so R8 scores null, never 1 — a column of withheld cells is not a clean board",
		(() => {
			const cells = joinLive(emptyLive, ["/a", "/b"], pendingTable).filter((v) => v.predicate === "R8");
			return cells.length === 2 && cells.filter((v) => v.verdict === "PASS").length === 0;
		})(),
	);
	ok(
		"a record naming a route the manifest does not define is a problem",
		liveVacuityProblems(fixtureLive, ["/b", "/r"]).some((p) => p.includes("`/a`") && p.includes("drifted apart")),
	);

	// ── the join, and NOT MEASURED ────────────────────────────────────────────────────────────
	ok("a live FAIL reaches the scoreboard with its detail", verdict("/a", "R4").verdict === "FAIL" && verdict("/a", "R4").detail === "1 overlapping pair of interactive elements at 768w");
	ok("a live N/A keeps its declared reason", verdict("/r", "R1").verdict === "N/A" && verdict("/r", "R1").reason === "redirect-only");
	ok(
		"a cell the PRIMARY run did not reach is NOT MEASURED, naming the run",
		verdict("/r", "R7").verdict === "NOT MEASURED" && verdict("/r", "R7").reason.includes("`routes` run did not reach"),
	);
	ok(
		"...and a route the PERMISSIONS run does not cover is NOT MEASURED, naming that run instead",
		verdict("/r", "T7").verdict === "NOT MEASURED" && verdict("/r", "T7").reason.includes("`permissions` run did not reach"),
	);
	ok(
		"NOT MEASURED is NEVER folded into N/A",
		view.predicates.R7.notMeasured === 1 && view.predicates.R7.na === 0 && view.predicates.T7.notMeasured === 1 && view.predicates.T7.na === 0,
	);
	ok("...and it leaves the denominator, exactly as an N/A does: T7 is 1 PASS / 1 FAIL / 1 withheld = 0.50", view.predicates.T7.score === 0.5);
	ok("...so a predicate withheld everywhere scores null, never 1", scoreOf(0, 0) === null);
	const allWithheld = buildView({ behaviourLedger: {},
		run: fixtureRun,
		rubricPredicates: fixtureRubric,
		filterVerdicts: fixtureFilter,
		surface: fixtureSurface,
		liveDebt: fixtureDebt,
		live: {
			...fixtureLive,
			sections: {
				...fixtureLive.sections,
				routes: {
					runKey: "k",
					records: fixtureLive.sections.routes.records.map((r) =>
						r.predicate === "R1" ? liveRecord(r.route, "R1", "NOT MEASURED", { reason: "R1's positive control was red" }) : r,
					),
				},
			},
		},
		pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]),
		chromeClosure: new Set(),
	});
	ok(
		"a predicate withheld on every route it was recorded on scores `—`, and 0.00 appears nowhere",
		allWithheld.predicates.R1.score === null && allWithheld.predicates.R1.pass === 0 && allWithheld.predicates.R1.fail === 0 && allWithheld.predicates.R1.notMeasured === 3,
	);
	ok(
		"...and its per-predicate row renders a dash for the score, not a zero",
		renderScoreboard(allWithheld).split("\n").some((l) => l.startsWith("| **R1** | R | live") && l.endsWith("| 0 | 0 | 0 | 3 | — | — |")),
	);
	ok(
		"a family cell says how many of its predicates were withheld",
		cell({ instrumented: 7, of: 7, pass: 4, fail: 1, na: 1, notMeasured: 1, score: 0.8 }) === "4/5 · 0.80 · 1 withheld",
	);
	ok("...and `all withheld` never reads as `all N/A`", cell({ instrumented: 7, of: 7, pass: 0, fail: 0, na: 0, notMeasured: 7, score: null }) === "all withheld (7)");
	ok("...and a family that is part one and part the other says so", cell({ instrumented: 7, of: 7, pass: 0, fail: 0, na: 3, notMeasured: 4, score: null }) === "all N/A or withheld");
	ok("...and `all N/A` is unchanged when nothing was withheld", cell({ instrumented: 4, of: 4, pass: 0, fail: 0, na: 4, notMeasured: 0, score: null }) === "all N/A");

	// ── the live debt ledger, both directions ─────────────────────────────────────────────────
	raises(
		"a live predicate that FAILS with no owning issue RAISES",
		() => buildView({ behaviourLedger: {}, run: fixtureRun, rubricPredicates: fixtureRubric, filterVerdicts: fixtureFilter, surface: fixtureSurface, live: fixtureLive, liveDebt: { R4: fixtureDebt.R4, R5: fixtureDebt.R5 }, pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]), chromeClosure: new Set() }),
		"T7 FAILS on 1 route(s) and no LIVE_DEBT row owns it",
	);
	raises(
		"...and a debt row for a predicate that no longer fails RAISES too — the direction that keeps it true",
		() => buildView({ behaviourLedger: {}, run: fixtureRun, rubricPredicates: fixtureRubric, filterVerdicts: fixtureFilter, surface: fixtureSurface, live: fixtureLive, liveDebt: { ...fixtureDebt, R1: { owner: "#9", why: "stale" } }, pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]), chromeClosure: new Set() }),
		"R1 has a LIVE_DEBT row (#9) and now FAILS nowhere",
	);
	raises(
		"a debt row naming something that is not a live predicate RAISES",
		() => buildView({ behaviourLedger: {}, run: fixtureRun, rubricPredicates: fixtureRubric, filterVerdicts: fixtureFilter, surface: fixtureSurface, live: fixtureLive, liveDebt: { ...fixtureDebt, H1: { owner: "#9", why: "x" } }, pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]), chromeClosure: new Set() }),
		"LIVE_DEBT names H1, which is not a live predicate",
	);
	raises(
		"an EMPTY live artifact refuses to build a view at all",
		() => buildView({ behaviourLedger: {}, run: fixtureRun, rubricPredicates: fixtureRubric, filterVerdicts: fixtureFilter, surface: fixtureSurface, live: emptyLive, liveDebt: {}, pageClosures: new Map([["/a", new Set()], ["/b", new Set()], ["/r", new Set()]]), chromeClosure: new Set() }),
		"the live audit records did not measure the console",
	);

	// ── the import ────────────────────────────────────────────────────────────────────────────
	const rawArtifacts = {
		routes: {
			runKey: "e2e-org-1",
			generatedAt: "2026-09-02T11:38:25.961Z",
			summary: {},
			records: [
				{ route: "/b", url: "/e2e-org-1/b", predicate: "R1", verdict: "PASS", evidence: [{ width: 768, scrollWidth: 768, clientWidth: 768 }] },
				{
					route: "/a",
					url: "/e2e-org-1",
					predicate: "R5",
					verdict: "FAIL",
					evidence: {
						themes: [
							{ theme: "dark", applied: true, background: "rgb(13, 15, 18)", htmlClass: "dark", storedPreference: null },
							{ theme: "light", applied: true, background: "rgb(255, 255, 255)", htmlClass: "", storedPreference: null },
						],
						violations: [
							{
								id: "color-contrast",
								theme: "dark",
								impact: "serious",
								nodes: 9,
								groups: [
									{
										target: "div.x",
										count: 9,
										checks: [
											{
												id: "color-contrast",
												data: { fgColor: "#8a8f98", bgColor: "#0d0f12", contrastRatio: 3.7148, expectedContrastRatio: "4.5:1" },
											},
										],
									},
								],
								omittedNodes: 0,
							},
						],
					},
				},
				{ route: "/a", url: "/e2e-org-1", predicate: "R1", verdict: "N/A", reason: "redirect-only", evidence: [] },
			],
		},
		permissions: { runKey: "e2e-org-2", generatedAt: "2026-09-02T11:31:39.556Z", records: [{ route: "/a", url: "/e2e-org-2", predicate: "T7", verdict: "PASS", evidence: { member: { text: "…" } } }] },
		// The THIRD artifact, present since #4901. It was absent here for as long as its section was
		// declared `awaitingFirstImport`, and `importLive` let that pass; now an absent interaction
		// artifact RAISES, which is asserted below with the other three refusals.
		interaction: {
			runKey: "e2e-org-3",
			generatedAt: "2026-09-02T11:33:02.119Z",
			records: [
				{
					route: "/a",
					url: "/e2e-org-3",
					predicate: "R8",
					verdict: "FAIL",
					evidence: {
						enumerated: 4,
						activated: 3,
						inert: [{ control: 'link "Docs"', origin: "main" }],
						notActivated: [],
						disabled: { withReason: 0, noReason: 0 },
						external: 0,
						networkSignal: false,
						enumeratedFrom: [{ scope: "main", enumerated: 4 }],
					},
				},
				{
					route: "/a",
					url: "/e2e-org-3",
					predicate: "F8",
					verdict: "NOT MEASURED",
					reason: "the list rendered 1 row(s) (read from the count-pill); a filter over fewer than 2 narrows nothing",
					evidence: { countSource: "count-pill", counts: { full: 1 } },
				},
			],
		},
		// The FOURTH artifact (#6116), shaped like what `behaviour.spec.ts` writes: a B1 FAIL with the
		// signals that separated the held render, a B4 PASS, and the NOT MEASURED a seeded org exists
		// to minimise.
		behaviour: {
			runKey: "e2e-org-4",
			generatedAt: "2026-10-20T11:33:02.119Z",
			records: [
				{
					route: "/a",
					url: "/e2e-org-4",
					predicate: "B1",
					verdict: "FAIL",
					evidence: { differs: ["skeleton", "busy", "rows"], held: ["action 7f00"], answered: {}, heldRender: {}, onlyAnswered: ["alpha"], onlyHeld: [] },
				},
				{ route: "/a", url: "/e2e-org-4", predicate: "B4", verdict: "PASS", evidence: { phases: [] } },
				{
					route: "/a",
					url: "/e2e-org-4",
					predicate: "B3",
					verdict: "NOT MEASURED",
					reason: "answered-empty — the route's answered render is its empty state",
					evidence: { heldEmpty: 1, answeredEmpty: 1 },
				},
			],
		},
	};
	const imported = JSON.parse(importLive(rawArtifacts, { run: "https://example.invalid/runs/7", commit: "abc123" }));
	ok("the import keeps both runs apart, each with its own runKey", imported.runs.routes.runKey === "e2e-org-1" && imported.runs.permissions.runKey === "e2e-org-2");
	ok("...and records the provenance the baseline is cited by", imported.source.run === "https://example.invalid/runs/7" && imported.source.commit === "abc123");
	ok("...and sorts the records, so two imports of one run are byte-identical", imported.runs.routes.records.map((r) => `${r.route} ${r.predicate}`).join(",") === "/a R1,/a R5,/b R1");
	ok("...and strips generatedAt, url and evidence", !("generatedAt" in imported) && imported.runs.routes.records.every((r) => !("url" in r) && !("evidence" in r)));
	// The detail that lands in the COMMITTED artifact. Before #4099 this read "color-contrast
	// (serious) ×9" — true, run-independent, and useless: no file in the repo named a failing
	// colour, so every tokens.css change aimed at R5 was a guess. It still carries no run state.
	ok(
		"...and summarises a FAIL into a run-independent detail that NAMES THE COLOUR PAIR",
		imported.runs.routes.records[1].detail ===
			"dark: color-contrast (serious) ×9 [#8a8f98 on #0d0f12 — 3.71:1, wants 4.5:1] [themes dark, light]",
	);
	ok("...and carries no wall clock anywhere", !/\d{4}-\d{2}-\d{2}/.test(JSON.stringify(imported)));
	ok("...and re-parses through the same rules it will be read by", parseLive(importLive(rawArtifacts, { run: "r", commit: "c" })).sections.routes.records.length === 3);
	raises(
		"importing an artifact with ZERO records RAISES rather than producing a clean board",
		() => importLive({ ...rawArtifacts, routes: { runKey: "k", records: [] } }, { run: "r", commit: "c" }),
		"ZERO records",
	);
	raises(
		"importing a file with no `records` array at all RAISES",
		() => importLive({ ...rawArtifacts, permissions: { runKey: "k" } }, { run: "r", commit: "c" }),
		"no `records` array",
	);
	raises(
		"importing a T7 record out of the PRIMARY artifact RAISES",
		() => importLive({ ...rawArtifacts, routes: { runKey: "k", records: [{ route: "/a", predicate: "T7", verdict: "PASS" }] } }, { run: "r", commit: "c" }),
		"belongs to the `permissions` section",
	);
	raises("importing without provenance RAISES", () => importLive(rawArtifacts, { run: "", commit: "c" }), "a baseline nobody can cite is not one");
	// THE THIRD ARTIFACT IS NOW MANDATORY (#4901). While `interaction` was `awaitingFirstImport`,
	// `importLive` imported it as the empty declared section it already was — that is what kept the
	// OTHER two refreshable while R8's leg had not run. With the marker gone, leaving the file out
	// of the download is a truncated import, and a truncated import that silently kept 160 stale
	// cells would be indistinguishable from a run that measured them.
	raises(
		"an import missing the interaction artifact RAISES now that its section is no longer pending",
		() => importLive({ routes: rawArtifacts.routes, permissions: rawArtifacts.permissions }, { run: "r", commit: "c" }),
		"ui-audit-interaction.json: no `records` array",
	);
	ok(
		"the interaction section imports as its own run, with its own key and its FAIL summarised",
		imported.runs.interaction.runKey === "e2e-org-3" &&
			imported.runs.interaction.records.length === 2 &&
			imported.runs.interaction.records.find((r) => r.predicate === "R8").detail.includes("1 enabled control did nothing"),
	);
	ok(
		"the behaviour section imports as its own run, its B1 FAIL summarised from the signals that separated the held render",
		imported.runs.behaviour.runKey === "e2e-org-4" &&
			imported.runs.behaviour.records.find((r) => r.predicate === "B1").detail ===
				"with every read held, the region differs from its answered render in: skeleton, busy, rows",
	);
	raises(
		"an import missing the behaviour artifact RAISES — a family nobody imported reads as one nobody failed",
		() => importLive({ routes: rawArtifacts.routes, permissions: rawArtifacts.permissions, interaction: rawArtifacts.interaction }, { run: "r", commit: "c" }),
		"ui-audit-behaviour.json: no `records` array",
	);

	// ── an import may not quietly stop measuring a scored cell ──────────────────────────────────
	{
		const prev = { behaviour: { records: [{ route: "/a", predicate: "B5", verdict: "PASS" }, { route: "/b", predicate: "B5", verdict: "FAIL" }, { route: "/c", predicate: "B5", verdict: "NOT MEASURED" }] } };
		const next = { behaviour: { records: [{ route: "/a", predicate: "B5", verdict: "NOT MEASURED" }, { route: "/b", predicate: "B5", verdict: "PASS" }] } };
		ok("a scored cell that becomes NOT MEASURED is refused", newlyWithheldProblems(prev, next).some((p) => p.startsWith("/a B5 was PASS")));
		ok("...and so is one that VANISHES from the import", newlyWithheldProblems(prev, { behaviour: { records: [] } }).some((p) => p.includes("/b B5 was FAIL and is now absent")));
		ok("...unless it is explained", newlyWithheldProblems(prev, next, { "/a B5": "instrument change" }).length === 0);
		ok("...a cell that was already withheld is not a regression", !newlyWithheldProblems(prev, next).some((p) => p.includes("/c B5")));
		ok("an explanation for a cell that is still measured is refused", newlyWithheldProblems(prev, next, { "/a B5": "x", "/b B5": "y" }).some((p) => p.includes("--explain names /b B5")));
		raises("importLive raises on it", () => importLive(rawArtifacts, { run: "r", commit: "c" }, { behaviour: { records: [{ route: "/zz", predicate: "B1", verdict: "PASS" }] } }), "stops measuring cells");
	}

	// ── family B's summaries mirror the verdict ──────────────────────────────────────────────
	ok(
		"B2 names the outline shift AND the column mismatch when both failed",
		summariseLiveEvidence("B2", { score: 0.0312, budget: 0.02, columns: { skeleton: 1, final: 2 } }) ===
			"the skeleton moves 0.031 against the page (budget 0.02); the skeleton sets 1 block side by side and the page 2",
	);
	ok(
		"...and only the column mismatch when the outline held",
		summariseLiveEvidence("B2", { score: 0, budget: 0.02, columns: { skeleton: 1, final: 2 } }) === "the skeleton sets 1 block side by side and the page 2",
	);
	raises("a B2 FAIL whose evidence shows neither RAISES", () => summariseLiveEvidence("B2", { score: 0.001, budget: 0.02, columns: { skeleton: 1, final: 1 } }), "no shift over budget or column mismatch");
	ok(
		"B2 names the block whose height the skeleton got wrong, through the worst-of-swaps wrapper",
		summariseLiveEvidence("B2", { worst: { score: 0.05, budget: 0.02, columns: { skeleton: 1, final: 1 }, worstBlock: { score: 0.05, skeleton: { y: 100, h: 494 }, region: { y: 100, h: 96 } } }, swaps: ["FAIL", "PASS"] }) ===
			"the skeleton moves 0.050 against the page (budget 0.02) — a 494px skeleton block became 96px",
	);
	ok(
		"...and says how far it MOVED when the block kept its height but not its place",
		summariseLiveEvidence("B2", { score: 0.047, budget: 0.02, columns: { skeleton: 1, final: 1 }, worstBlock: { score: 0.047, skeleton: { y: 149, h: 630 }, region: { y: 250, h: 632 } } }) ===
			"the skeleton moves 0.047 against the page (budget 0.02) — a 630px skeleton block became 632px, 101px lower",
	);
	ok(
		"...and a bars-only skeleton is named as drawing no frame, never as \"0 blocks side by side\"",
		summariseLiveEvidence("B2", { score: 0, budget: 0.02, columns: { skeleton: 0, final: 3 } }) === "the skeleton draws no block-sized frame and the page 3",
	);
	ok("B3 counts the empty copy against the answered render", summariseLiveEvidence("B3", { heldEmpty: 2, answeredEmpty: 0 }) === "2 empty-copy regions while every read was held, against 0 once answered");
	raises("a B3 FAIL with no extra empty copy RAISES", () => summariseLiveEvidence("B3", { heldEmpty: 1, answeredEmpty: 1 }), "no empty copy beyond");
	ok(
		"B4 names each failed phase and its problems",
		summariseLiveEvidence("B4", { phases: [{ phase: "cold load", problems: [] }, { phase: "stale refetch", problems: ["empty copy"] }] }) === "stale refetch: empty copy",
	);
	raises("a B4 FAIL with no failed phase RAISES", () => summariseLiveEvidence("B4", { phases: [{ phase: "cold load", problems: [] }] }), "no failed phase");
	ok("B5 names the read that blanked the page", summariseLiveEvidence("B5", { blanked: ["the `jobs/page` read"] }) === "one read failing alone blanked every region — the `jobs/page` read");
	raises("a B1 FAIL with no separating signal RAISES", () => summariseLiveEvidence("B1", { differs: [] }), "no signal that separates");

	// ── family B's per-route ledger, both directions ─────────────────────────────────────────
	const bFail = [{ route: "/a", predicate: "B1", verdict: "FAIL" }, { route: "/b", predicate: "B3", verdict: "PASS" }];
	ok("a B FAIL with a `lifts` row is clean", behaviourLedgerProblems(bFail, { "/a": { B1: { lifts: "#6121" } } }).length === 0);
	ok("...and so is one with a `reason` row", behaviourLedgerProblems(bFail, { "/a": { B1: { reason: "built this way on purpose" } } }).length === 0);
	ok("a B FAIL with NO row is named", behaviourLedgerProblems(bFail, {}).some((p) => p.includes("B1 FAILS on `/a`")));
	ok("a row whose cell no longer FAILS is named — the direction that fails silently", behaviourLedgerProblems(bFail, { "/a": { B1: { lifts: "#1" } }, "/b": { B3: { lifts: "#2" } } }).some((p) => p.includes("B3 on `/b`") && p.includes("no longer FAILS")));
	ok("a row with BOTH kinds is refused", behaviourLedgerProblems(bFail, { "/a": { B1: { lifts: "#1", reason: "x" } } }).some((p) => p.includes("exactly one of")));
	ok("a `lifts` that names no issue is refused", behaviourLedgerProblems(bFail, { "/a": { B1: { lifts: "soon" } } }).some((p) => p.includes("`#<n>`")));
	ok("a row for a non-B predicate is refused", behaviourLedgerProblems(bFail, { "/a": { B1: { lifts: "#1" }, R4: { lifts: "#2" } } }).some((p) => p.includes("holds family B only")));
	ok(
		"...and a non-B live FAIL is untouched by it — LIVE_DEBT still owns R4",
		behaviourLedgerProblems([{ route: "/a", predicate: "R4", verdict: "FAIL" }], {}).length === 0,
	);
	ok(
		"...and a NOT MEASURED B cell needs no row — the ledger records findings, not gaps",
		behaviourLedgerProblems([{ route: "/a", predicate: "B2", verdict: "NOT MEASURED" }], {}).length === 0,
	);

	ok(
		"...and a NOT MEASURED record keeps the RUN's reason and gains no detail",
		(() => {
			const r = imported.runs.interaction.records.find((x) => x.predicate === "F8");
			return r.verdict === "NOT MEASURED" && r.reason.includes("fewer than 2 narrows nothing") && !("detail" in r);
		})(),
	);

	// ── the CLI's valued arguments ────────────────────────────────────────────────────────────
	ok("--import-live=<dir> --run= --commit= parses", parseCliArgs(["--import-live=x", "--run=r", "--commit=c"]).mode === "import-live");
	ok("...carrying all three values", parseCliArgs(["--import-live=x", "--run=r", "--commit=c"]).dir === "x");
	ok("--import-live without provenance is an ERROR, not a silent import", parseCliArgs(["--import-live=x"]).error?.includes("--run and --commit"));
	ok("...and a space-separated value is an ERROR, not a run named --commit=c", parseCliArgs(["--import-live", "x"]).error?.includes("needs a value"));
	ok("--run without --import-live means nothing and says so", parseCliArgs(["--run=r"]).error?.includes("only mean something with --import-live"));
	ok("--import-live and --write cannot both be asked for", parseCliArgs(["--import-live=x", "--run=r", "--commit=c", "--write"]).error?.includes("cannot both"));
	ok("...and the existing modes are unchanged", parseCliArgs([]).mode === "check" && parseCliArgs(["--write"]).mode === "write" && parseCliArgs(["--nope"]).error?.includes("unrecognised"));
	ok("--step-summary --not-run=interaction parses into a section list", JSON.stringify(parseCliArgs(["--step-summary=d", "--not-run=interaction"]).notRun) === JSON.stringify(["interaction"]));
	ok("...an unknown section name is an ERROR, not a silent skip", parseCliArgs(["--step-summary=d", "--not-run=interactoin"]).error?.includes("does not define"));
	ok("...skipping every section is an ERROR", parseCliArgs(["--step-summary=d", `--not-run=${Object.keys(LIVE_SECTIONS).join(",")}`]).error?.includes("every section"));
	ok("...and --not-run without --step-summary means nothing and says so", parseCliArgs(["--not-run=interaction"]).error?.includes("only means something with --step-summary"));
	{
		const note = notRunNote(new Set(["interaction"]));
		ok("the not-run note names the section's predicates, derived from LIVE_SECTIONS", /`interaction` \(\*\*F10\*\*, \*\*F8\*\*, \*\*F9\*\*, \*\*R8\*\*\)/.test(note), note);
		ok("...and no note at all when nothing is skipped", notRunNote(new Set()) === "");
		const kept = withoutSections({ routes: { records: [] }, interaction: { records: [] } }, new Set(["interaction"]));
		ok("withoutSections drops only the declared sections", JSON.stringify(Object.keys(kept)) === JSON.stringify(["routes"]));
	}
	ok("--filter-surfaces parses, and cannot be combined with another mode", parseCliArgs(["--filter-surfaces"]).mode === "filter-surfaces" && parseCliArgs(["--filter-surfaces", "--write"]).error?.includes("cannot both"));

	// THE LIVE F8-F10 SUBJECT SET, on the REAL tree. What `filters.spec.ts` measures over must be the
	// set the static F1-F6 join scores: every route that owns a surface here must be a route whose
	// static F1 cell is not N/A, and the reverse. Asked through `scoreFilterRoutes`, the static join's
	// own function, so the property compared is the two joins agreeing — not this code agreeing with
	// itself. And every surface a route owns must carry at least one param, or F8 has nothing to ask.
	const subject = filterSurfaceRoutes(REPO_ROOT);
	ok(`the real subject set derives at least 15 surfaces (${subject.surfaces})`, subject.surfaces >= 15);
	const staticListRoutes = (() => {
		const scanned = scanFilterStandard(filterStandardIo(REPO_ROOT));
		const io = closureIo(REPO_ROOT);
		const routes = runOver(REPO_ROOT).manifest.routes;
		const closures = new Map(routes.map((r) => [r.route, moduleClosure([path.join(REPO_ROOT, r.file)], io)]));
		return scoreFilterRoutes(scanned, closures, routes.map((r) => r.route))
			.filter((v) => v.predicate === "F1" && v.verdict !== "N/A")
			.map((v) => v.route)
			.sort();
	})();
	const liveListRoutes = subject.routes.filter((r) => r.surfaces.length > 0).map((r) => r.route).sort();
	ok(
		`...and its list routes are EXACTLY the routes the static F join scores (${liveListRoutes.length})`,
		liveListRoutes.length > 0 && JSON.stringify(liveListRoutes) === JSON.stringify(staticListRoutes),
	);
	ok(
		"...and every owned surface carries at least one URL param",
		subject.routes.every((r) => r.surfaces.every((sf) => sf.params.length > 0)),
	);

	// ── rendering ────────────────────────────────────────────────────────────────────────────
	const md = renderScoreboard(view);
	ok("the rendered scoreboard names H3 with its instrument, not as un-instrumented", md.includes("| **H3** | H | `check-shared-surface` |") && !md.includes("**none** — #3797"));
	ok("...and the F rows are rendered with their instrument, not with a dash", md.includes("| **F7** | F | `check-filter-standard` |"));
	// Not "does it say `—` somewhere" — every numeric column of every un-instrumented row must be
	// a dash. A 0.00 there would read as "measured, and failed everywhere", which is the opposite
	// of what is true and the exact confusion this column exists to prevent. Since #3797 there is
	// no such row, and that is asserted as ZERO rather than left to a `.every` over an empty list,
	// which is true of anything.
	const noneRows = md.split("\n").filter((l) => /^\| \*\*[A-Z]\d\*\* \| [A-Z] \| \*\*none\*\*/.test(l));
	ok("...and exactly one row is rendered as un-instrumented — B6, owned by #6115", noneRows.length === 1 && noneRows[0].startsWith("| **B6** |"), noneRows.join("\n"));
	ok("...so the un-instrumented table IS rendered, under a sentence that says one", md.includes("| id | owner | what is not being measured |") && md.includes("The un-instrumented one, with the issue that owns it:") && md.includes("| **B6** | #6115 |"));
	// The sentence that introduces that table is DERIVED, so it cannot go on saying "eight" while
	// the table under it holds one — the failure this line exists to catch is a report that reads
	// correctly to a machine and wrongly to the person quoting it.
	// The sentence is DERIVED from the count, in all three of its forms — one, many, none — and the
	// two forms the live table no longer exercises are proved on a view with the bucket refilled.
	ok(
		"...and the count above them is derived, not typed: ZERO says every predicate has one",
		renderScoreboard({ ...view, totals: { ...view.totals, notInstrumented: 0 } }).includes("Every predicate has an instrument") && !md.includes("Every predicate has an instrument"),
	);
	{
		const one = { ...view, totals: { ...view.totals, notInstrumented: 1 } };
		const many = { ...view, totals: { ...view.totals, notInstrumented: 3 } };
		ok("...ONE says one, with a table under it", renderScoreboard(one).includes("The un-instrumented one, with the issue that owns it:") && renderScoreboard(one).includes("| id | owner | what is not being measured |"));
		ok("...and MANY says the number", renderScoreboard(many).includes("The un-instrumented 3, each with the issue that owns it:"));
	}
	ok("rendering is deterministic", renderScoreboard(view) === md && renderJson(view) === renderJson(view));
	// #5296. A PR that adds a module a page imports grows that page's closure and changes no
	// verdict. Neither checked-in file may move when that happens, or every such landing makes
	// every other open console PR stale again. The summary is where the size goes, so it MUST move.
	{
		const grown = buildView({ behaviourLedger: {},
			run: fixtureRun,
			rubricPredicates: fixtureRubric,
			filterVerdicts: fixtureFilter,
			surface: fixtureSurface,
			live: fixtureLive,
			liveDebt: fixtureDebt,
			pageClosures: new Map([
				["/a", new Set(["apps/console/app/a/page.tsx", "apps/console/components/a.tsx", "apps/console/lib/new-module.ts"])],
				["/b", new Set(["apps/console/app/b/page.tsx", "apps/console/components/b.tsx", "apps/console/lib/new-module.ts"])],
				["/r", new Set(["apps/console/app/r/page.tsx"])],
			]),
			chromeClosure: new Set(["apps/console/components/shell/side.tsx"]),
		});
		ok("a closure that grows with no verdict change leaves the scoreboard byte-identical (#5296)", renderScoreboard(grown) === md);
		ok("...and the baseline JSON byte-identical", renderJson(grown) === renderJson(view));
		ok("...while the step summary DOES report the new size", renderSurfaceSummary(view).includes("| `/a` | 2 |") && renderSurfaceSummary(grown).includes("| `/a` | 3 |"));
	}
	ok(
		"NO WALL CLOCK reaches the diff-gated region — a date there makes every PR stale on arrival",
		!/\d{4}-\d{2}-\d{2}/.test(md) && !/\d{4}-\d{2}-\d{2}/.test(renderJson(view)),
	);
	ok("...and no absolute path either", !md.includes(REPO_ROOT) && !renderJson(view).includes(REPO_ROOT));
	const parsedJson = JSON.parse(renderJson(view));
	ok("the JSON carries one record per (route, predicate) it scored — 24 static + 21 live, every predicate but B6 and R10", parsedJson.verdicts.length === 3 * 45);
	ok("...in the shape e2e/audit/report.ts writes", parsedJson.verdicts.every((v) => "route" in v && "predicate" in v && "verdict" in v));

	// ── splice ───────────────────────────────────────────────────────────────────────────────
	const shell = `# t\n\nintent\n\n${BEGIN}\nold\n${END}\n\ntail\n`;
	ok("splice replaces only the generated region", splice(shell, "new").includes("new") && splice(shell, "new").includes("intent") && splice(shell, "new").includes("tail") && !splice(shell, "new").includes("old"));
	raises("a missing marker RAISES", () => splice("# t\nno markers\n", "new"), "missing the generated-region markers");
	raises("a DUPLICATED marker RAISES rather than orphaning the second region", () => splice(`${shell}${BEGIN}\n${END}\n`, "new"), "expected exactly one of each");

	// ── the public surface, and R9 / R11 (#9379) ─────────────────────────────────────────────
	{
		const meta = { artifact: PUBLIC_SECTION.artifact, spec: PUBLIC_SECTION.spec, persona: PUBLIC_SECTION.persona, org: PUBLIC_SECTION.org, covers: PUBLIC_SECTION.covers };
		ok("an absent public block reads as the declared, empty one while PUBLIC_SECTION is pending", parsePublicRun(undefined).records.length === 0);
		const pubRun = { ...meta, runKey: "k", records: [{ route: "/login", predicate: "R1", verdict: "PASS" }] };
		if (PUBLIC_SECTION.awaitingFirstImport !== undefined) {
			raises("a public block WITH records while its marker stands RAISES — delete the marker with the import", () => parsePublicRun(pubRun), "awaitingFirstImport");
		}
		raises("a public record for a predicate the signed-out pass does not score RAISES", () => parsePublicRun({ ...meta, runKey: "k", records: [{ route: "/login", predicate: "T5", verdict: "PASS" }] }), "the signed-out pass scores");
		raises("a public block restating a different artifact RAISES", () => parsePublicRun({ ...meta, artifact: "x.json", records: [] }), "Re-import");
		const joined = joinPublic({ runKey: "k", records: [{ route: "/login", predicate: "R6", verdict: "FAIL", detail: "x" }] }, ["/login", "/signup"]);
		ok("the public join fills every (route, predicate) cell", joined.length === 2 * PUBLIC_SECTION.predicates.length);
		ok("...keeps the measured cell", joined.some((v) => v.route === "/login" && v.predicate === "R6" && v.verdict === "FAIL"));
		ok("...and fills a gap with NOT MEASURED, never PASS", joined.filter((v) => v.route === "/signup").every((v) => v.verdict === "NOT MEASURED" && typeof v.reason === "string"));
		raises("a public record naming a route the seam does not RAISES", () => joinPublic({ runKey: "k", records: [{ route: "/gone", predicate: "R1", verdict: "PASS" }] }, ["/login"]), "have drifted apart");
		ok("the PUBLIC predicates are all live predicates, so their FAILs answer to LIVE_DEBT", PUBLIC_SECTION.predicates.every((id) => livePredicateSections().has(id)));
		ok("a section absent from the committed file is read as empty while it is pending", parseLive(readFileSync(path.join(REPO_ROOT, LIVE_JSON), "utf8")).sections.vitals.records.length >= 0);
		ok(
			"R9 summarises a FAIL by class and ceiling, not by the runner's number",
			summariseLiveEvidence("R9", { class: "list", ceilingMs: 2000, budget: "lab-lcp-list", lcp: 2600 }) ===
				"lab LCP (4x CPU, worse theme's median) over the `list` class's 2000ms ceiling, lab-lcp-list",
		);
		ok(
			"R11 names the shots that no longer match",
			summariseLiveEvidence("R11", [{ file: "a-dark-1280.png", status: "differs" }, { file: "a-light-1280.png", status: "match" }]) ===
				"1 shot no longer matches the committed baseline — a-dark-1280.png differs",
		);
		raises("an R11 FAIL whose shots all match RAISES — the recorder and the summary disagree", () => summariseLiveEvidence("R11", [{ file: "a.png", status: "match" }]), "finds no");
	}

	console.log(failures === 0 ? "\nself-test: all passed" : `\nself-test: ${failures} FAILED`);
	return failures === 0 ? 0 : 1;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

/**
 * The per-predicate line the `ui-audit` job prints to its own run summary.
 *
 * WHY THIS EXISTS. The job was legitimately, permanently RED for as long as `LIVE_DEBT` carried
 * rows — so "did the check go green" answered nothing about any single lane. #3893 is the case
 * that made it concrete: it removed the topbar overlap, its check was red before and red after,
 * and the only way to see that it had worked was to break the run down by predicate BY HAND.
 * `R4 7 → 0, nothing else moved` is a clean, strong result the check itself did not surface, and
 * nobody does that arithmetic per lane.
 *
 * `LIVE_DEBT` is EMPTY as of the import at run 34851361970 @ `e48ff5213`, so the footer below is
 * derived from it rather than naming predicates in prose. The sentence it used to carry was
 * "R3, R5 and R6 carry debt `LIVE_DEBT` owns" — and the table it claimed to summarise held FOUR
 * rows, R3, R4, R5 and R6, so it was already out of step with its own subject before this import
 * emptied the table under it. Nothing tests a sentence; the check in `buildView()` that forces
 * this table to shrink cannot reach a string literal in a different function.
 *
 * So this is a RENDERING of numbers that already exist, not a new measurement. It is not on its
 * own a case for making the job required: an empty debt table is one run's measurement, not a
 * standing guarantee, and forcing the job green by suppressing debt is the failure this whole
 * wave exists to prevent. The point is to make the result READABLE either way.
 *
 * COUNTS COME FROM THE ARTIFACT, and this function's signature is how that is enforced: it takes
 * parsed records and has no access to a log. Grepping the job's console output over-counts —
 * the assertion template prints `${route.route}` alongside the real failures, which reads as 9 R4
 * routes where the artifact says 7 — so the structured JSON exists precisely so nobody has to.
 *
 * @param {Record<string, {records: {predicate: string, verdict: string}[]}>} fresh  this run
 * @param {Record<string, {records: {predicate: string, verdict: string}[]}>} baseline  committed
 * @param {typeof LIVE_DEBT} [liveDebt]  injectable for the same reason `buildView()` takes it
 * @returns {string} markdown
 */
/**
 * The baseline runs minus the sections a job declared it does not run. Without this, a section the
 * job never measured would render every one of its predicates as `not measured this run` AND count
 * them as MOVED in the headline (`F8 3 → —`), which reads as a change on the page.
 *
 * @param {Record<string, unknown>} runs
 * @param {Set<string>} notRun
 */
export function withoutSections(runs, notRun) {
	return Object.fromEntries(Object.entries(runs ?? {}).filter(([k]) => !notRun.has(k)));
}

/**
 * The line that says which sections, and so which predicates, this summary says NOTHING about.
 * Derived from LIVE_SECTIONS and NOT_SCORED_STATICALLY, never typed, so it cannot name a stale set.
 *
 * @param {Set<string>} notRun
 * @returns {string}
 */
export function notRunNote(notRun) {
	if (notRun.size === 0) return "";
	const owned = livePredicateSections();
	const parts = [...notRun].sort().map((k) => {
		const ids = [...owned].filter(([, sec]) => sec === k).map(([id]) => id).sort();
		return `\`${k}\` (${ids.map((id) => `**${id}**`).join(", ")})`;
	});
	return `Not run by this job, so not in the table above and not measured here: ${parts.join("; ")}. Another job measures ${notRun.size === 1 ? "it" : "them"} — this summary is silent about ${notRun.size === 1 ? "it" : "them"}, not clean.`;
}

export function renderStepSummary(fresh, baseline, liveDebt = LIVE_DEBT) {
	// A MISSING OR EMPTY `records` ARRAY RAISES — it is never treated as "no failures". This is the
	// same refusal `importLive` makes, for the same reason, and it is the whole defect class this
	// summary exists to fix: a truncated artifact rendering as a clean board is worse than no
	// summary at all, because it reads like the good news the lane was hoping for. The first cut of
	// this function had `section?.records ?? []` and would have done exactly that.
	/**
	 * Failures AND withheld measurements per predicate.
	 *
	 * Counting only FAIL was the defect. `e2e/audit/report.ts` `record()` rewrites every verdict for
	 * a withheld predicate to `NOT MEASURED`, and `routes.spec.ts` withholds R1/R3/R4/T5 for the whole
	 * run when the positive control breaks. The records are still there — one per route — so `records`
	 * is non-empty, every refusal below passes, and a predicate that was never measured counts ZERO
	 * failures. Against a baseline of 7 that renders as `▼7`: a broken run printing the exact shape of
	 * a lane that fixed something. A withheld measurement is the one input this summary must never
	 * turn into good news, and it is the input the audit is actually built to produce.
	 *
	 * @param {Record<string, {records: {predicate: string, verdict: string}[]}>} runs
	 * @param {string} what
	 */
	const statsByPredicate = (runs, what) => {
		const sections = Object.entries(runs ?? {});
		if (sections.length === 0) throw new Error(`${what}: no sections at all — that is a broken input, not a clean board.`);
		/** @type {Map<string, {fails: number, withheld: number, total: number}>} */
		const out = new Map();
		for (const [key, section] of sections) {
			if (!Array.isArray(section?.records)) {
				throw new Error(`${what}: section \`${key}\` has no \`records\` array — a missing or truncated artifact, not an empty run.`);
			}
			if (section.records.length === 0) {
				throw new Error(`${what}: section \`${key}\` has ZERO records — a run that measured nothing must not summarise as a clean board.`);
			}
			// A section whose every record is withheld is the zero-records case wearing a full array —
			// it measured nothing. It refuses for the same reason and says which shape it found.
			if (section.records.every((r) => r.verdict === "NOT MEASURED")) {
				throw new Error(
					`${what}: section \`${key}\` has ${section.records.length} records and EVERY one is NOT MEASURED — the run measured nothing, which must not summarise as a clean board.`,
				);
			}
			for (const r of section.records) {
				const e = out.get(r.predicate) ?? { fails: 0, withheld: 0, total: 0 };
				e.total += 1;
				if (r.verdict === "FAIL") e.fails += 1;
				if (r.verdict === "NOT MEASURED") e.withheld += 1;
				out.set(r.predicate, e);
			}
		}
		return out;
	};

	const now = statsByPredicate(fresh, "this run");
	const was = statsByPredicate(baseline, "the committed baseline");

	// The UNION, sorted. A predicate that appears in only one side is the interesting case, not an
	// edge case: it means the run measured something the baseline did not, or stopped measuring
	// something it did. Dropping either would hide exactly the movement this table exists to show.
	const ids = [...new Set([...now.keys(), ...was.keys()])].sort();

	// A predicate with ANY withheld record has an INCOMPLETE count on that side, so its number is a
	// floor and not a total. Two things follow, and both matter more than the cell itself: it may not
	// carry a delta, and it may not be called moved. A floor differenced against a total is not a
	// measurement of movement — it is the arithmetic that turned "we measured nothing" into `▼7`.
	const withheldOn = (s) => (s?.withheld ?? 0) > 0;
	const incomplete = (id) => withheldOn(now.get(id)) || withheldOn(was.get(id));

	const rows = ids.map((id) => {
		const n = now.get(id);
		const b = was.get(id);
		// `3+` reads as "at least 3, and the rest was not looked at" — deliberately not a bare number,
		// because a bare number in this column is the thing a lane acts on.
		const cell = (s) => (s === undefined ? "—" : withheldOn(s) ? `${s.fails}+` : String(s.fails));
		let delta = "";
		if (incomplete(id)) {
			const side = withheldOn(now.get(id)) ? now.get(id) : was.get(id);
			const where = withheldOn(now.get(id)) ? "this run" : "the baseline";
			delta = `⚠ ${side.withheld} of ${side.total} NOT MEASURED in ${where} — no comparison`;
		} else if (n !== undefined && b !== undefined && n.fails !== b.fails) {
			delta = n.fails < b.fails ? `▼${b.fails - n.fails}` : `▲${n.fails - b.fails}`;
		} else if (n === undefined) delta = "not measured this run";
		else if (b === undefined) delta = "new predicate";
		return `| **${id}** | ${cell(n)} | ${cell(b)} | ${delta} |`;
	});

	const withheld = ids.filter(incomplete);
	const moved = ids.filter((id) => !incomplete(id) && now.get(id)?.fails !== was.get(id)?.fails);
	const headline =
		moved.length === 0
			? "No predicate moved against the recorded baseline."
			: `Moved: ${moved.map((id) => `**${id}** ${was.get(id)?.fails ?? "—"} → ${now.get(id)?.fails ?? "—"}`).join(" · ")}`;

	// The warning goes ABOVE the table, not in a footnote. The table is what a lane reads instead of
	// the log, so a caveat placed after it is a caveat that arrives after the decision.
	const caveat = withheld.length
		? [
				`> ⚠ ${withheld.map((id) => `**${id}**`).join(", ")} ${withheld.length === 1 ? "was" : "were"} not fully measured in this run.`,
				"> Those rows carry a floor (`n+`), no delta, and are excluded from the headline. A withheld",
				"> predicate means the positive control refused to vouch for the measurement — read the job log,",
				"> not this table, for those rows.",
				"",
			]
		: [];

	// DERIVED FROM THE TABLE, never written in prose. The predicates that carry debt change; a
	// sentence naming them does not, and this one is printed into every run summary.
	const debtIds = Object.keys(liveDebt ?? {}).sort();
	const footer = debtIds.length
		? `This job is **not required** and is honestly red: ${debtIds.map((id) => `**${id}**`).join(", ")} ${debtIds.length === 1 ? "carries" : "carry"} debt \`LIVE_DEBT\` owns.`
		: "This job is **not required**, and `LIVE_DEBT` is empty — no live predicate carries recorded debt. A FAIL here is a REGRESSION, not a known one.";

	return [
		"### UI conformance audit — failures per predicate",
		"",
		...caveat,
		headline,
		"",
		"| predicate | this run | baseline | |",
		"|---|---:|---:|---|",
		...rows,
		"",
		footer,
		"A red total says nothing about one lane; the column that moved does.",
	].join("\n");
}

export const USAGE = [
	"Usage: node apps/console/scripts/audit-report.mjs [--write|--json|--self-test|--filter-surfaces|--import-live=<dir>|--help]",
	"",
	"  (no argument)  check the generated files are in sync with the tree; exit 2 if not",
	"  --write        regenerate apps/console/docs/ui-conformance/scoreboard.md and",
	"                 apps/console/ui-conformance-baseline.json",
	"  --json         print the derived view; write nothing",
	"  --self-test    run the fixture suite; exit 1 on any failure",
	"  --filter-surfaces  print, per route, the filter surfaces it owns and the URL params",
	"                 each writes — the subject set e2e/audit/filters.spec.ts measures F8-F10 over",
	"",
	"  --step-summary=<dir>  print the per-predicate failure table for a run's `ui-audit`",
	"                        artifact, against the committed baseline. Writes nothing;",
	"                        the audit job appends it to $GITHUB_STEP_SUMMARY.",
	"  --not-run=<a,b>       with --step-summary only: LIVE_SECTIONS this job does not run.",
	"                        Their artifacts are not required, their baseline rows are left",
	"                        out of the table, and the summary names them as unmeasured.",
	"",
	"  --import-live=<dir>   rewrite apps/console/ui-conformance-live.json from a CI run's",
	"                        `ui-audit` artifact. <dir> is the unpacked artifact (or the",
	"                        test-results/ directory inside it). REQUIRES:",
	"  --run=<url or id>     the workflow run the records came from",
	"  --commit=<sha>        the commit that run measured",
	"",
	"  --help, -h     this text",
].join("\n");

/**
 * The whole argument parser. An unrecognised argument is an ERROR, never a fall-through to the
 * default mode: a caller's typo must not be indistinguishable from a successful run.
 *
 * `--import-live`, `--run` and `--commit` take a value, and ONLY in the `--name=value` form. A
 * space-separated value would make `--run --commit=x` parse as a run named `--commit=x`, which is
 * the shape that silently imports a baseline with no provenance.
 */
export function parseCliArgs(argv) {
	const MODES = { "--write": "write", "--json": "json", "--self-test": "self-test", "--filter-surfaces": "filter-surfaces", "--help": "help", "-h": "help" };
	const VALUED = ["--import-live", "--run", "--commit", "--step-summary", "--explain", "--not-run"];
	if (argv.length === 0) return { mode: "check", error: null };

	/** @type {Record<string, string>} */
	const values = {};
	/** @type {string[]} */
	const flags = [];
	for (const a of argv) {
		const eq = a.indexOf("=");
		const name = eq === -1 ? a : a.slice(0, eq);
		if (VALUED.includes(name)) {
			if (eq === -1) return { mode: null, error: `${name} needs a value: write it as ${name}=<value>` };
			if (name in values) return { mode: null, error: `${name} was given twice` };
			values[name] = a.slice(eq + 1);
			if (values[name] === "") return { mode: null, error: `${name}= was given an empty value` };
			continue;
		}
		flags.push(a);
	}
	const unknown = flags.filter((a) => !(a in MODES));
	if (unknown.length > 0) return { mode: null, error: `unrecognised argument${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}` };
	if (flags.some((a) => MODES[a] === "help")) return { mode: "help", error: null };
	const distinct = [...new Set(flags.map((a) => MODES[a]))];
	if ("--import-live" in values) {
		if (distinct.length > 0) return { mode: null, error: `--import-live and ${distinct.join(" and ")} cannot both be asked for` };
		const missing = ["--run", "--commit"].filter((k) => !(k in values));
		if (missing.length > 0) {
			return {
				mode: null,
				error: `--import-live needs ${missing.join(" and ")}: a baseline nobody can cite the provenance of is not one`,
			};
		}
		return {
			mode: "import-live",
			error: null,
			dir: values["--import-live"],
			run: values["--run"],
			commit: values["--commit"],
			...("--explain" in values ? { explain: values["--explain"] } : {}),
		};
	}
	if ("--step-summary" in values) {
		if (distinct.length > 0) return { mode: null, error: `--step-summary and ${distinct.join(" and ")} cannot both be asked for` };
		const extra = Object.keys(values).filter((k) => k !== "--step-summary" && k !== "--not-run");
		if (extra.length > 0) return { mode: null, error: `${extra.join(" and ")} only mean something with --import-live` };
		const notRun = "--not-run" in values ? values["--not-run"].split(",").map((x) => x.trim()) : [];
		const unknownSections = notRun.filter((k) => !Object.hasOwn(LIVE_SECTIONS, k));
		if (unknownSections.length > 0) {
			return { mode: null, error: `--not-run names ${unknownSections.join(", ")}, which LIVE_SECTIONS does not define (it has ${Object.keys(LIVE_SECTIONS).join(", ")})` };
		}
		if (notRun.length >= Object.keys(LIVE_SECTIONS).length) return { mode: null, error: "--not-run names every section — a summary of nothing is not one" };
		return { mode: "step-summary", error: null, dir: values["--step-summary"], notRun: [...new Set(notRun)] };
	}
	if ("--not-run" in values) return { mode: null, error: "--not-run only means something with --step-summary" };
	const orphans = Object.keys(values);
	if (orphans.length > 0) return { mode: null, error: `${orphans.join(" and ")} only mean something with --import-live` };
	if (distinct.length > 1) return { mode: null, error: `${distinct.join(" and ")} cannot both be asked for` };
	return { mode: distinct[0], error: null };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
	const parsed = parseCliArgs(process.argv.slice(2));
	if (parsed.error !== null) {
		console.error(`audit-report: ${parsed.error}\n\n${USAGE}`);
		process.exit(2);
	}
	if (parsed.mode === "help") {
		console.log(USAGE);
		process.exit(0);
	}
	if (parsed.mode === "self-test") {
		try {
			process.exit(selfTest());
		} catch (err) {
			console.error(`\nFAIL - the self-test raised before it could report: ${err instanceof Error ? err.stack : err}`);
			console.error("self-test: 1 FAILED");
			process.exit(1);
		}
	}

	if (parsed.mode === "filter-surfaces") {
		try {
			console.log(JSON.stringify(filterSurfaceRoutes(REPO_ROOT), null, "\t"));
		} catch (err) {
			console.error(`audit-report: ${err instanceof Error ? err.message : String(err)}`);
			process.exit(1);
		}
		process.exit(0);
	}

	if (parsed.mode === "step-summary") {
		// Same discovery as --import-live: both layouts a person or a CI step actually has in front
		// of them — the unpacked `ui-audit` artifact, which contains `test-results/`, and that
		// directory itself.
		const base = path.resolve(parsed.dir);
		const candidates = [path.join(base, "test-results"), base];
		/** @type {Record<string, unknown>} */
		const fresh = {};
		const notRun = new Set(parsed.notRun ?? []);
		for (const [key, section] of Object.entries(LIVE_SECTIONS)) {
			const leaf = path.basename(section.artifact);
			const found = candidates.map((d) => path.join(d, leaf)).find((f) => {
				try {
					return statSync(f).isFile();
				} catch {
					return false;
				}
			});
			// A section the CALLER declared it does not run (`--not-run`) is skipped by declaration,
			// in the job's own YAML where a reviewer reads it — not inferred from a missing file. An
			// artifact that IS present contradicts the declaration, and that refuses rather than
			// silently ignoring a measurement the run did make.
			if (notRun.has(key)) {
				if (found !== undefined) {
					console.error(`audit-report: --not-run names \`${key}\`, but ${found} is present. Drop it from --not-run so the summary reads it.`);
					process.exit(1);
				}
				continue;
			}
			// A MISSING ARTIFACT IS NOT AN EMPTY ONE. Reporting "0 failures" for a section whose file
			// never arrived is the exact shape this whole job exists to stop — a summary that reads
			// like good news because nothing was measured.
			if (found === undefined) {
				// A section still marked `awaitingFirstImport` has no artifact BY DECLARATION, and
				// saying so is not the same as rendering it as zero failures.
				if (section.awaitingFirstImport !== undefined) continue;
				console.error(
					`audit-report: could not find \`${leaf}\` under ${candidates.join(" or ")}. ` +
						`Refusing to summarise: a section with no artifact would render as zero failures.`,
				);
				process.exit(1);
			}
			try {
				fresh[key] = JSON.parse(readFileSync(found, "utf8"));
			} catch (err) {
				console.error(`audit-report: ${found} is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
				process.exit(1);
			}
		}
		let baselineRuns;
		try {
			baselineRuns = JSON.parse(readFileSync(path.join(REPO_ROOT, LIVE_JSON), "utf8")).runs;
		} catch (err) {
			console.error(`audit-report: could not read ${LIVE_JSON} (${err instanceof Error ? err.message : String(err)}).`);
			process.exit(1);
		}
		console.log(renderStepSummary(fresh, withoutSections(baselineRuns, notRun)));
		const skippedNote = notRunNote(notRun);
		if (skippedNote) console.log(`\n${skippedNote}`);
		process.exit(0);
	}

	if (parsed.mode === "import-live") {
		// Both layouts a person actually has in front of them: the unpacked `ui-audit` artifact
		// (which contains `test-results/`) and that directory itself. Anything else is a wrong path,
		// and the message names both files rather than only the first one missing.
		const base = path.resolve(parsed.dir);
		const candidates = [path.join(base, "test-results"), base];
		/** @type {Record<string, unknown>} */
		const raw = {};
		for (const [key, section] of Object.entries(LIVE_SECTIONS)) {
			const leaf = path.basename(section.artifact);
			const found = candidates.map((d) => path.join(d, leaf)).find((f) => {
				try {
					return statSync(f).isFile();
				} catch {
					return false;
				}
			});
			if (found === undefined) {
				// Pending sections import as empty rather than blocking the refresh of the others —
				// see `importLive()`, which is where that decision is argued and enforced.
				if (section.awaitingFirstImport !== undefined) continue;
				console.error(
					`audit-report: could not find \`${leaf}\` under ${candidates.join(" or ")}.\n` +
						`Download it with \`gh run download <run-id> -n ui-audit -D <dir>\`; the \`audit\` job ` +
						`uploads its files with 14-day retention.`,
				);
				process.exit(1);
			}
			try {
				raw[key] = JSON.parse(readFileSync(found, "utf8"));
			} catch (err) {
				console.error(`audit-report: ${found} is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
				process.exit(1);
			}
		}
		// The public block's artifact (#9379), found the same two ways. Absent is allowed only while
		// PUBLIC_SECTION still carries its marker; `importLive` refuses otherwise.
		{
			const leaf = path.basename(PUBLIC_SECTION.artifact);
			const found = candidates.map((d) => path.join(d, leaf)).find((f) => {
				try {
					return statSync(f).isFile();
				} catch {
					return false;
				}
			});
			if (found !== undefined) {
				try {
					raw.public = JSON.parse(readFileSync(found, "utf8"));
				} catch (err) {
					console.error(`audit-report: ${found} is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
					process.exit(1);
				}
			}
		}
		// Reduced AND read back through the reader's own rules BEFORE anything is written. An import
		// that produces a file the bare check then refuses is a file somebody has to notice; the
		// reduction and the validation are the same pass here so a bad artifact never lands at all.
		/** @type {string} */
		let body;
		/** @type {ReturnType<typeof parseLive>} */
		let parsedBack;
		try {
			/** @type {Record<string, string>} */
			let explained = {};
			if (parsed.explain !== undefined) explained = JSON.parse(readFileSync(path.resolve(parsed.explain), "utf8"));
			const previous = JSON.parse(readFileSync(path.join(REPO_ROOT, LIVE_JSON), "utf8")).runs;
			body = importLive(raw, { run: parsed.run, commit: parsed.commit }, previous, explained);
			parsedBack = parseLive(body);
		} catch (err) {
			console.error(`audit-report: ${err instanceof Error ? err.message : String(err)}`);
			console.error(`\n${LIVE_JSON} was NOT written.`);
			process.exit(1);
		}
		writeFileSync(path.join(REPO_ROOT, LIVE_JSON), body);
		const counts = Object.entries(parsedBack.sections)
			.map(([key, sec]) => `${key} ${sec.records.length}`)
			.join(" · ");
		console.log(`wrote ${LIVE_JSON} — ${counts} record(s), from ${parsed.run} @ ${parsed.commit}`);
		console.log(
			`Commit ${LIVE_JSON}. \`pnpm -C apps/console run audit:report --write\` shows its effect on the two derived ` +
				"files; committing them is optional, because dev regenerates them (#7594).",
		);
		process.exit(0);
	}

	// Every raise below this line is a REFUSAL, not a finding, and it is printed as one. The three
	// that have been driven rather than reasoned about: the private route group renamed (the
	// manifest's own raise, passed straight through), a module a page imports deleted (the closure
	// refusing to shorten silently), and a scope root moved out from under the shared-surface scan.
	// A stack trace answers none of those; the message does, and exiting 1 keeps them distinct from
	// the staleness exit 2 that a lane sees every day.
	/** @type {ReturnType<typeof runReport>} */
	let view;
	try {
		view = runReport(REPO_ROOT);
	} catch (err) {
		console.error(`audit-report: ${err instanceof Error ? err.message : String(err)}`);
		console.error(
			"\nThis is a refusal to report, not a clean board. A scoreboard produced over a tree this " +
				"could not fully read would say the console is fine about pages it never looked at.",
		);
		process.exit(1);
	}

	if (parsed.mode === "json") {
		console.log(renderJson(view));
		process.exit(0);
	}

	const mdPath = path.join(REPO_ROOT, SCOREBOARD);
	const jsonPath = path.join(REPO_ROOT, BASELINE_JSON);
	const wantMd = splice(readFileSync(mdPath, "utf8"), renderScoreboard(view));
	const wantJson = renderJson(view);

	const t = view.totals;
	const summary =
		`${t.routes} routes · ${t.scoredHere + t.live} of ${t.predicates} predicates scored ` +
		`(${t.scoredHere} static, ${t.live} live) · ${t.liveNotMeasured} live verdict(s) withheld · ` +
		`${t.findings} shared-surface occurrence(s) across ${t.findingFiles} file(s)`;

	if (parsed.mode === "write") {
		writeFileSync(mdPath, wantMd);
		writeFileSync(jsonPath, wantJson);
		console.log(`wrote ${SCOREBOARD} and ${BASELINE_JSON} — ${summary}`);
		process.exit(0);
	}

	// The closure sizes go to the step summary and nowhere else — see `renderSurfaceSummary()`.
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderSurfaceSummary(view));

	const stale = [];
	if (readFileSync(mdPath, "utf8") !== wantMd) stale.push(SCOREBOARD);
	if (readFileSync(jsonPath, "utf8") !== wantJson) stale.push(BASELINE_JSON);
	if (stale.length > 0) {
		// `::warning`, not `::error`: since #7594 a PR does not commit these files, so on a PR this is
		// the PR's conformance EFFECT, reported by ci.yml and never failed. The exit code stays 2 —
		// ci.yml reads it, and .github/workflows/ui-conformance-scoreboard.yml regenerates dev's copy.
		for (const f of stale) {
			console.error(
				`::warning::audit-report: ${f} does not match this tree — \`pnpm -C apps/console run audit:report --write\` ` +
					"regenerates it. A PR need not commit it: dev's copy is regenerated by .github/workflows/ui-conformance-scoreboard.yml (#7594).",
			);
		}
		console.error(`\naudit-report: ${stale.length} generated file(s) do not match the tree (${summary}).`);
		process.exit(2);
	}
	console.log(`audit-report: ${SCOREBOARD} and ${BASELINE_JSON} are in sync — ${summary}`);
}
