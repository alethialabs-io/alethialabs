#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The console FILTER STANDARD, measured — RUBRIC.md's family F (F1–F7).
//
//   pnpm check:filter-standard              scan the tree, print the census, fail on a broken
//                                           derivation, an undeclared F1–F6 finding, or an
//                                           undeclared list-standard site
//   pnpm check:filter-standard --json       the derived view, for a caller
//   node scripts/check-filter-standard.mjs --self-test
//
// Do NOT pipe it. `node scripts/check-filter-standard.mjs | tail` reports TAIL's exit code.
//
// ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────────────────────────
//
// Before it, NOTHING in the tree measured any of F1–F7. `apps/console/scripts/audit-report.mjs`
// declared all seven `kind: "none"` and the scoreboard rendered the whole F column as `—`,
// naming #3796. That is the failure this wave exists to close: a report whose "nothing found"
// branch is indistinguishable from "nothing measured".
//
// The header of `audit-report.mjs` also said, of F1–F7, "nothing in the tree implements this
// family at all". THAT WAS WRONG, and the wrongness is the finding this unit starts from: the
// console has FIFTEEN filter surfaces built on `createFilterStore`, a shared `useFilterUrlSync`,
// a shared `@repo/ui` bar vocabulary and a documented server half. The standard was implemented
// and unmeasured, not absent — so this file scores what is there rather than reporting a family
// nobody had built.
//
// ── THE SUBJECT IS A SURFACE, NOT A ROUTE ────────────────────────────────────────────────────
//
// RUBRIC.md's own N/A rule for family F is structural: a page is N/A with reason
// `not-a-list-page`, "derivable from the absence of a `lib/stores/use-*-filters.ts` store, never
// from how the page looks". So the store IS the subject anchor. But the store MODULE is the wrong
// granularity — `lib/stores/use-settings-filters.ts` holds SEVEN stores and
// `lib/stores/use-alerts-filters.ts` holds three, so a per-module verdict would pool ten
// surfaces into two. The unit is therefore one `createFilterStore` CALL SITE:
//
//     export const useTeamsFilters = createFilterStore<TeamsFilters>({ … })
//
// DERIVED, never typed. A hand-kept list of list pages decays silently, and this repo has paid
// for that more than once. Measured on `dev` at the time of writing: 15 surfaces across 7 store
// modules. `deriveSurfaces()` raises if it finds none — an empty subject set is a broken read,
// not a console with no list pages, and every predicate below would otherwise score `null` while
// looking like a clean board.
//
// ── THE NEIGHBOURHOOD, AND WHY IT IS NOT THE ROUTE'S CLOSURE ─────────────────────────────────
//
// F2–F6 ask about the code around ONE surface. The obvious join — the owning route's module
// closure, which `audit-report.mjs` already computes for the H family — is useless here and the
// measurement says so: a console route's page closure runs to 381 files, so
// `/[org]/[project]/architecture` "contains" `useFilterUrlSync`, `normalize*Query` and
// `keepPreviousData` while having no filter bar at all. H survives that because an H finding is a
// DEFECT anywhere in the closure; an F predicate is a property of one surface's own wiring, and
// presence-somewhere-in-381-files is not evidence of it.
//
// So the neighbourhood of a surface is the modules that NAME its store symbol, plus the store
// module itself. Measured: 1–3 modules per surface. That is tight enough to attribute and wide
// enough to reach the three places the standard actually lives — the page client (URL sync), the
// query hook (debounce, key, placeholder dim) and the bar (the shared primitives).
//
// A surface whose symbol NOTHING outside its store module names is a finding, not a skip: a
// filter store nobody reads is dead state, and it would otherwise score N/A on everything and
// vanish.
//
// ── THE PREDICATES, AND THE NEGATIVE FORM OF EACH ────────────────────────────────────────────
//
// Every matcher below is stated with the shape that makes it FAIL, because a predicate with no
// reachable negative form is a predicate that reports green by construction. `positiveControl()`
// drives each one in both directions over fixtures and is a precondition of any scan.
//
//   F1  the store is built by `createFilterStore`.
//       FAILS on a `use-*-filters.ts` export built with a bare zustand `create(` — the hand-rolled
//       store the factory replaced, which persists nothing and has no `reset`.
//
//   F2  `useFilterUrlSync(<thisStore>, …)` is called somewhere in the neighbourhood.
//       Matched PER SYMBOL, not per file: `components/alerts/alerts-filters.ts` wires three
//       stores, and a file-level `useFilterUrlSync(` would pass all three the moment one of them
//       was wired. FAILS on a surface whose store is never handed to the hook.
//
//   F3  search is debounced AND the normalized query object is the TanStack key. Two clauses,
//       because they fail independently and the second is the one that bites:
//         (a) if the surface's filter shape carries a free-text `search` field, that value goes
//             through `useDebouncedValue(`. A surface with no search box is not asked for a
//             debounce — decided from the store's DEFAULTS module, which is structural, not from
//             whether a search input is rendered, which is the thing being measured;
//         (b) an identifier bound from `normalize*Query(` appears INSIDE a `qk.*(…)` call;
//         (c) every `useDebouncedValue(` over a store's `.search` is handed `urlRead` — what
//             `useFilterUrlSync` returned — so a search the LINK carried lands at once and only
//             typing waits. Without it the debounce starts from the store's default `""` and the
//             key is the UNFILTERED one for the whole delay (#5861: seven of fifteen surfaces).
//       FAILS — measured on `dev` — where a page computes the normalized query and then keys on
//       `qk.teams(org)` anyway: every filtered view then shares one cache entry; and (c), measured
//       on `dev` at #5861, on `~/evidence?search=…` fetching and showing every environment in the
//       org for 300ms. Clause (c) reads the call's ARGUMENT LIST up to its closing `);`, so a
//       `urlRead` elsewhere in the file does not satisfy it; it does not ask about a debounce over
//       a local input (`searchInput`), which is not a filter a link can set.
//
//   F4  the bar is built from the shared primitives.
//       The sanctioned set is DERIVED from `packages/ui/src/*.tsx` (the modules whose names carry
//       `filter`/`facet`/`funnel`/`combobox`/`range`), never typed here — `FunnelFilter`,
//       `GroupedFilterDialog`, `QuickRangeFilter` and `MultiCombobox` are all part of this
//       vocabulary and a hand-written list would have missed them, marking the evidence page (the
//       rubric's own reference implementation, which composes `FunnelFilter`) a FAIL.
//       FAILS on a surface with no `<FilterBar>` at all, and on `lib/query/README.md`'s two named
//       bans inside the bar region — a Radix `<Select>` and a stat-card strip.
//       `<ListToolbar>` (`@repo/ui/list-toolbar`, #7734) IS a bar: it takes the search and the facets
//       as DATA and renders `FilterBar`/`FilterSearch`/`FacetFilter` itself, so its region is the
//       element's own props (by brace depth, to its `/>` — a self-closing element has no closing
//       tag, and reading to EOF would charge it with a `<Select>` elsewhere in the file), and a
//       `search=` or `facets=` prop counts as composing the primitives. Its `extra` slot is JSX
//       inside that region, so a `<Select>` passed there still fails.
//
//   F5  NO list count: no pill, no "N of M" (INVERTED by #7482, the maintainer's 2026-11-24 ruling).
//       It used to REQUIRE the pill. FAILS on `<CountPill>`, on `count=` on a `SectionHeading` /
//       `PageToolbar` opening tag in the neighbourhood, and on "N of M" / "Showing …" prose. Scored
//       here for the route join; GATED by the list standard below (`count-pill` / `count-prose`,
//       per-surface ledger), not by `FILTER_STANDARD_DEBT` — see `GATED_BY_LIST_STANDARD`.
//
//   F6  `keepPreviousData` plus the `opacity-60` dim on `isPlaceholderData`.
//       The URL→RSC variant `lib/query/README.md` blesses is admitted in its own terms —
//       `useTransition`'s `isPending` "plays the keepPreviousData dim" — so that shape passes on
//       `isPending` + `opacity-60`. Admitting it is not a loosening: refusing it would fail a
//       surface for using the form the standard tells it to use, which is the shape of guard whose
//       cheapest escape route is to deepen the defect.
//
//   F7  the server builder issues a rows pass AND a separate unfiltered facet pass.
//       NOT MATCHED HERE, deliberately. RUBRIC.md's "Family F" section says F7 is a unit test and
//       gives the reason (cited by section, not by the `RUBRIC.md:165` #3796 quotes — that note is
//       at 271 now, moved by this unit's own edit to the file):
//       "a facet pass sees only the scope predicates" is a BEHAVIOUR, and the only honest way to
//       assert it is to run the builder and look at what the second query was given. So the
//       verdict is produced by `apps/console/tests/lib/queries/filter-standard-facets.test.ts`,
//       and what this file contributes is the JOIN and the SUBJECT CHECK — see below.
//
// ── F7: WHAT A STATIC FILE CAN HONESTLY SAY ABOUT A BEHAVIOUR ────────────────────────────────
//
// Two sets are derived here, and compared:
//
//   * the facet-bearing server builders — every exported async function under
//     `apps/console/lib/queries/` or `apps/console/app/server/actions/` whose body returns an
//     object with a `facets:` key, or hands non-null facets to `keysetListPage(page, first)` —
//     and for the latter, whose facets are also TRACED to their source and must not reach the
//     filter or the rows (#7533, "F7 through `keysetListPage`" below). Derived, so a new list
//     page's builder joins the subject set by existing;
//   * the builders the F7 test DRIVES, read out of that test's own `DRIVEN` table.
//
// A builder in the first set and not the second is reported, and `F7_UNDRIVEN` is the only way to
// be in that position without failing this check — a table of exactly which builders are
// knowingly not driven, each with its reason. It is checked in BOTH directions: an entry naming a
// builder that no longer exists fails as loudly as a builder nobody declared. A route whose only
// facet source is an undriven builder scores **NOT MEASURED** on F7 — never PASS, and never N/A,
// because "the instrument did not reach this builder" is a claim about the instrument and N/A is
// a claim about the page (RUBRIC.md's rule 2).
//
// The soundness of a PASS is conditional and stated: a route reaching a DRIVEN builder passes F7
// because the test that drives it is green, and the scoreboard is only ever generated from a tree
// whose tests pass. Break a facet pass and the test reds — which is the gate — while this file
// keeps saying PASS. That is the same bargain RUBRIC.md's live half already makes with its
// imported records, and it is why the subject check above matters more than it looks: the one
// failure this arrangement could hide is a builder that quietly leaves the driven set, and that
// is exactly what is checked in both directions.
//
// ── F8–F10 ARE LIVE, AND THIS FILE IS THEIR SUBJECT SET (#4278) ───────────────────────────────
//
// F8–F10 ask what the bar DOES in a browser — the URL round-trip, facet counts that do not move,
// a debounce you can count requests against — and `apps/console/e2e/audit/filters.spec.ts`
// measures them. What it measures them OVER comes from here: `--json` carries, per surface, the
// `params` its `useFilterUrlSync` call writes (the defaults' keys, renamed by the call's third
// argument) and its `searchParam`. Read from the call F2 already locates, through the caller's own
// imports — never typed per surface, because a hand-kept list of fifteen surfaces' params is the
// list that decays. A URL sync that EXISTS and cannot be followed is a problem here, not an empty
// param list: the live pass would read that as a surface that writes nothing.
//
// ── WHAT THIS FILE FAILS ON ──────────────────────────────────────────────────────────────────
//
// It exits 1 on a BROKEN DERIVATION — no surfaces, no builders, a store nobody reads, a builder
// nobody drives and nobody declared, a stale `F7_UNDRIVEN` row, an unreadable console tree.
//
// AND, as of #7482, on any LIST-STANDARD site (a count pill, count prose, client paging, a list off
// the keyset contract) not declared in `apps/console/list-standard/` — see "the LIST standard".
//
// AND, as of #4890, on a NON-CONFORMING SURFACE: any F1–F6 FAIL not declared in
// `FILTER_STANDARD_DEBT` fails the run (`checkConformance`). It used to only score them, on the
// stated ground that `apps/console/scripts/audit-report.mjs` joins the same verdicts per ROUTE
// into `ui-conformance-baseline.json`, which CI diffs against the tree. That division of labour
// is exactly how F6 reached 5 of 15 with every check in this repository green: the baseline
// diff reds on a CHANGE, and a defect already recorded in it is, to that instrument, the
// expected value. Nothing anywhere failed because ten list pages blanked. The baseline is still
// generated and still diffed — it is the per-route record — but the enforcement is here, where
// the predicate is, and it names the SURFACE rather than the route the surface happens to sit on.
//
// The two are checked from the same `scoreSurface()` call, so they cannot disagree.
//
// ── AND WHAT HOLDS THE GATE UP ───────────────────────────────────────────────────────────────
//
// A per-item gate is greenest when it has no items, and this one derives its own items. So the
// census is FLOORED (see `FLOORS`) and the floors are checked BEFORE the per-surface verdicts:
// deleting a surface to silence its finding reds the run with the count it fell to. The census
// is also printed on every run, pass or fail, so a collapse the floors do not cover is still
// visible in the diff of two CI logs.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stripCommentLines } from "./lib/console-routes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

/** RUBRIC.md family F, in the order it declares them. */
export const PREDICATES = /** @type {const} */ (["F1", "F2", "F3", "F4", "F5", "F6", "F7"]);

/**
 * The ONLY N/A reason family F declares (RUBRIC.md, "Family F"). RUBRIC.md's rule 1 makes a
 * reason outside a predicate's declared set an error rather than an N/A, so this list is the
 * whole vocabulary and `scoreRoutes()` emits nothing else.
 */
export const NA_REASONS = /** @type {const} */ (["not-a-list-page"]);

/** Where a filter store may live. One directory, one filename shape — both are the console's. */
const STORE_DIR = "apps/console/lib/stores";
const STORE_FILE = /^use-[a-z0-9-]+-filters\.ts$/;

/** Where a facet-bearing server builder may live. */
// `lib/rpc/procedures` since #6121: a list page's reader moves there from `app/server/actions` with
// its facets (ADR 0005 D1), and a builder in a directory this does not read is a builder it cannot see.
const BUILDER_DIRS = ["apps/console/lib/queries", "apps/console/app/server/actions", "apps/console/lib/rpc/procedures"];

/** The F7 unit test — the instrument for the one predicate this file does not match. */
export const F7_TEST = "apps/console/tests/lib/queries/filter-standard-facets.test.ts";

/**
 * CENSUS FLOORS — the answer to "was this greened by DELETING something?".
 *
 * Every F1–F6 finding is a FAILURE now (see {@link checkConformance}), and the cheapest way
 * past a per-item gate is always to remove the item. A surface leaves this scan by having its
 * `createFilterStore` call deleted; a builder leaves it by no longer returning facets. Neither
 * is visible in a per-surface verdict — the surface simply stops being scored, and every
 * remaining one still passes. A gate over a subject set it also derives is greenest when that
 * set is EMPTY.
 *
 * So the counts are held from below. These are the numbers measured on `dev` at #4890, and they
 * are a FLOOR, not an expectation: adding a list page raises the real count and leaves these
 * alone, while deleting one reds this check with the count it fell to. Lowering a number here is
 * a deliberate, reviewable line in a diff that says a console list page went away.
 */
export const FLOORS = /** @type {const} */ ({ surfaces: 15, builders: 8, driven: 6 });

/**
 * The per-surface F1–F6 findings that are KNOWN and allowed to still be there.
 *
 * IT IS EMPTY, and keeping it empty is the point: #4890 lifted every surface onto the standard,
 * so there is nothing left to excuse. The table exists because the alternative to an empty
 * ledger is no ledger, and then the only way to land a surface that cannot conform yet is to
 * weaken the predicate for everyone.
 *
 * A row is `{predicates, owner, why}`, the owner is an OPEN issue that will remove it, and the
 * `why` states the mechanism — never "not got to it yet". {@link checkConformance} checks it in
 * BOTH directions, for the reason `F7_UNDRIVEN` already carries: an entry that OUTLIVES its
 * finding is worse than a missing one, because it silently suppresses the next real regression
 * on that surface forever. Fixing a surface therefore DELETES its row in the same commit, and
 * the deletion is what proves the fix.
 *
 * @type {Record<string, {predicates: readonly string[], owner: string, why: string}>}
 */
export const FILTER_STANDARD_DEBT = {};

/** `packages/ui/src` modules whose exports make up the sanctioned filter-bar vocabulary. */
const UI_DIR = "packages/ui/src";
const UI_FILTER_MODULE = /(filter|facet|funnel|combobox|range)/;

/**
 * The console directories scanned for a surface's neighbourhood.
 *
 * `scripts/`, `tests/`, `e2e/` and `docs/` are OUT: a test that names a store symbol is not a
 * consumer of it, and admitting them would let a surface pass F2 on the strength of its own test
 * fixture. Named as roots rather than "everything under apps/console minus a deny list", so the
 * census below reports one number per root and an emptying root is visible.
 */
const CONSOLE_ROOTS = ["apps/console/app", "apps/console/components", "apps/console/hooks", "apps/console/lib"];

/** Directory names never descended into, under any root. */
const NEVER = new Set(["node_modules", ".next", "coverage", "test-results", "playwright-report", "__snapshots__"]);

/**
 * Anchor modules the scan MUST have read. A census floor answers "did we read enough files"; this
 * answers "did we read the right ones" — a root renamed out from under this file leaves the
 * counts plausible and every predicate silently unmeasurable.
 */
const ANCHORS = [
	"apps/console/lib/stores/create-filter-store.ts",
	"apps/console/hooks/use-filter-url-sync.ts",
	"apps/console/hooks/use-debounced-value.ts",
];

/**
 * The facet-bearing builders knowingly NOT driven by the F7 test, each with its reason.
 *
 * Checked in both directions by `checkF7Subject()`: a builder here that no longer exists fails as
 * loudly as a builder that is neither driven nor declared. Routes whose only facet source is one
 * of these score NOT MEASURED on F7 — the honest verdict for a behaviour nothing ran.
 */
export const F7_UNDRIVEN = /** @type {const} */ ({
	queryInboxPage: {
		file: "apps/console/lib/queries/approvals-inbox.ts",
		owner: "#10098",
		why:
			"it merges two tables (plan approvals and access changes) under the viewer's authorization answers, so " +
			"driving it through the recording db would need the PDP, the agent policy and both reads faked — and its " +
			"facet pass is not its own: it is `approvalFacets(tx, org, projects)`, the same pass the DRIVEN " +
			"`queryApprovalsPage` issues, whose signature takes no filter, plus `accessChangeFacetCounts(db, org)`, " +
			"which takes none either. tests/integration/approvals-inbox.test.ts asserts against real Postgres that " +
			"the facets do not move under an operation, environment or credential filter.",
	},
	queryProjectsPage: {
		file: "apps/console/lib/queries/projects.ts",
		owner: "#7486",
		why:
			"its scope is the `projects` RLS wall on the actor-scoped transaction the overview procedure opens " +
			"(`withActorScope`), not an `org_id` predicate, so its facet pass correctly carries NO `where` at all — " +
			"F7's second clause looks for an unfiltered pass that still has one (the support list's shape). The " +
			"two-pass shape is asserted instead by tests/lib/queries/projects-page.test.ts: no value of the query " +
			"reaches a facet pass, a later page and the starred-ids lookup issue none.",
	},
	queryCasesPage: {
		file: "apps/console/lib/queries/support.ts",
		owner: "#7396",
		why:
			"its scope is the support RLS policy on the transaction `withSupportScope` opens (requester-own, " +
			"or org-wide for manage_support), not an `org_id` predicate, so its facet pass correctly carries " +
			"NO `where` at all — and F7's second clause looks for an unfiltered pass that still has one. The " +
			"two-pass shape is asserted instead by tests/lib/queries/support.test.ts (only the rows pass takes " +
			"a WHERE; a later page issues no facet pass) and against real Postgres by " +
			"tests/integration/support-cases-page.test.ts (the facets do not move under a filter).",
	},
	queryJobsPage: {
		file: "apps/console/lib/queries/jobs.ts",
		owner: "#7533",
		why:
			"it hands its facets to `keysetListPage` rather than returning a `facets` key, so it was outside F7's " +
			"subject set until #7533 taught `deriveBuilders` to follow the helper — and the F7 test's subjects are " +
			"its own `DRIVEN` table, which predates it. Its facets are statically traced here to `facetPass(tx, " +
			"scope)`, handed the scope and not the filter, and the two-pass shape is asserted by " +
			"tests/lib/queries/jobs-page.test.ts (the facet pass carries none of the filters, its predicate is " +
			"identical with and without them, and only the first page issues it).",
	},
	readConnectionsPage: {
		file: "apps/console/lib/rpc/procedures/connectors.ts",
		owner: "#10055",
		why:
			"it composes its universe IN MEMORY (the connectors board's catalogue read, plus the viewer's agent " +
			"grants) and pages it through `keysetTextPageInMemory`, so there is no SQL facet pass for the F7 test's " +
			"harness to locate. Its facets are statically traced here to `connectionFacets(universe)`, handed the " +
			"unfiltered rows and not the filter, and the behaviour is asserted by " +
			"tests/components/connectors/connections.test.ts (the facet counts are identical with and without a " +
			"filter, and a picked option keeps its count) and, through the read itself, by " +
			"tests/lib/rpc/connectors-procedures.test.ts (`readConnectionsPage` answers the same facets with and " +
			"without a filter).",
	},
	readInvoicesPage: {
		file: "apps/console/lib/rpc/procedures/billing.ts",
		owner: "#10635",
		why:
			"it passes on the facets of `queryInvoicesPage` (the mirror's two passes, listed here too) and adds ONE " +
			"count to them: the past-due organization's open Stripe invoice under `overdue`, read live through the " +
			"cached subscription read, which the F7 harness's recording db cannot reach. That count is taken before " +
			"and apart from the filter (`openFailedInvoice(orgId)` takes none; only the row's inclusion reads it), " +
			"and tests/lib/rpc/billing-invoices-page.test.ts asserts the facets are identical with and without a " +
			"status filter.",
	},
	queryInvoicesPage: {
		file: "apps/console/lib/queries/billing.ts",
		owner: "#7533",
		why:
			"it hands its facets to `keysetListPage` through `invoiceFirstPage(orgId)`, so it was outside F7's " +
			"subject set until #7533; and it MERGES two sources (local invoices and Paddle transactions), so its " +
			"facets are two group-by passes, not the one the F7 test's harness locates. Its facets are statically " +
			"traced here to a call handed the org and not the filters, and the two-pass shape is asserted by " +
			"tests/lib/queries/billing.test.ts (filters narrow both rows passes only; both facet passes' " +
			"predicates are identical with and without them, on page one only).",
	},
});

// ── reading the tree ─────────────────────────────────────────────────────────────────────────

/**
 * Default IO, rooted at the repo. Injectable so `--self-test` drives the whole pipeline over
 * fixtures rather than over the console.
 *
 * @param {string} repoRoot
 */
export function fsIo(repoRoot) {
	return {
		readFile: (rel) => readFileSync(path.join(repoRoot, rel), "utf8"),
		/** @returns {{name: string, dir: boolean}[]} */
		listDir: (rel) => {
			/** @type {import("node:fs").Dirent[]} */
			let entries;
			try {
				entries = readdirSync(path.join(repoRoot, rel), { withFileTypes: true });
			} catch (err) {
				// ENOENT/ENOTDIR is how a caller asks "is there a directory here?". Everything else —
				// EACCES on an unreadable directory, a dangling symlink — is rethrown: swallowing it
				// drops a whole subtree from the scan and still prints a census that looks fine.
				if (err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return [];
				throw err;
			}
			return entries.filter((e) => e.isDirectory() || e.isFile()).map((e) => ({ name: e.name, dir: e.isDirectory() }));
		},
		exists: (rel) => {
			try {
				statSync(path.join(repoRoot, rel));
				return true;
			} catch {
				return false;
			}
		},
	};
}

/**
 * Every console `.ts`/`.tsx` module under {@link CONSOLE_ROOTS}, comment-stripped.
 *
 * Comments are blanked before ANY matcher runs. Without that, the prose in
 * `lib/stores/use-settings-filters.ts` — which names `useFilterUrlSync` in three sentences —
 * passes F2 for all seven of its surfaces on the strength of its own documentation.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {{sources: Map<string, string>, census: [string, number][], unterminated: string[]}}
 */
export function readConsole(io) {
	/** @type {Map<string, string>} */
	const sources = new Map();
	/** @type {[string, number][]} */
	const census = [];
	/** @type {string[]} */
	const unterminated = [];
	for (const root of CONSOLE_ROOTS) {
		let n = 0;
		/** @param {string} dir */
		const walk = (dir) => {
			for (const e of io.listDir(dir)) {
				if (NEVER.has(e.name)) continue;
				const rel = `${dir}/${e.name}`;
				if (e.dir) {
					walk(rel);
					continue;
				}
				if (!/\.tsx?$/.test(e.name) || /\.d\.ts$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) continue;
				const { lines, unterminated: open } = stripCommentLines(io.readFile(rel));
				// An unterminated block comment blanks everything after the opener, so the module's
				// wiring has NOT been read. Recorded rather than swallowed: a short read reports
				// exactly like a surface that does not do the thing.
				if (open) unterminated.push(rel);
				sources.set(rel, lines.join("\n"));
				n += 1;
			}
		};
		walk(root);
		census.push([root, n]);
	}
	return { sources, census, unterminated };
}

// ── the subject sets, all derived ────────────────────────────────────────────────────────────

/** One `createFilterStore` call site — the unit every F1–F6 verdict is about. */
/**
 * @typedef {object} Surface
 * @property {string} symbol   the exported store hook, e.g. `useTeamsFilters`
 * @property {string} file     the store module, repo-relative
 * @property {string} factory  what created it — `createFilterStore` or a bare `create`
 * @property {string[]} consumers modules naming `symbol`, excluding the store module, plus the two
 *   hops below — the NEIGHBOURHOOD the per-surface predicates read
 * @property {string[]} namers the subset of `consumers` whose own text names `symbol` — the only
 *   modules whose presence in a page closure means the page CONSUMES this store (see `ownedSurfaces`)
 */

/**
 * Every filter surface in the console.
 *
 * The pattern matches BOTH the sanctioned factory and a bare zustand `create`, because F1's
 * whole content is which of the two it was. Matching only `createFilterStore` would make F1
 * unfailable — the subject set would be defined as the set of things that pass it.
 *
 * @param {Map<string, string>} sources comment-stripped
 * @returns {Surface[]}
 */
export function deriveSurfaces(sources) {
	/** @type {Surface[]} */
	const surfaces = [];
	for (const [file, text] of [...sources].sort(([a], [b]) => a.localeCompare(b))) {
		if (path.dirname(file) !== STORE_DIR || !STORE_FILE.test(path.basename(file))) continue;
		const re = /export const (use\w+)\s*=\s*(createFilterStore|create)\b/g;
		let m;
		while ((m = re.exec(text)) !== null) surfaces.push({ symbol: m[1], file, factory: m[2], consumers: [], namers: [] });
	}
	/** @type {Map<string, Surface>} */
	const bySymbol = new Map();
	for (const s of surfaces) {
		if (bySymbol.has(s.symbol)) {
			throw new Error(
				`two filter stores are both exported as \`${s.symbol}\` (${bySymbol.get(s.symbol).file}, ${s.file}). ` +
					"A symbol naming two surfaces makes every per-surface verdict below ambiguous.",
			);
		}
		bySymbol.set(s.symbol, s);
		for (const [file, text] of sources) {
			if (file === s.file) continue;
			if (new RegExp(`\\b${s.symbol}\\b`).test(text)) s.consumers.push(file);
		}
		// Taken BEFORE either hop below: a hop module is evidence for the predicates, never proof
		// that a page reaching it consumes this store. `ownedSurfaces` reads this list (#5066).
		s.namers = [...s.consumers].sort();
		// ONE HOP, into the surface's OWN query hook and nothing else.
		//
		// Why a hop at all: `lib/query/README.md`'s table puts the per-resource hooks in
		// `lib/query/use-*-query.ts`, and a page that hands its normalized query to one as an
		// ARGUMENT never names its own store there. Measured — the jobs page's `keepPreviousData`
		// and its parameterised `qk.jobsPage(org, query)` both live in `use-jobs-page-query.ts`,
		// which does not mention `useJobsFilters`, so F3 and F6 read as absent on a page that does
		// the thing correctly.
		//
		// Why it is matched by NAME and not by "every query hook the consumer imports": the greedy
		// form was written first and it is wrong in the direction that matters. `members-table.tsx`
		// imports `use-classification-query.ts` for an unrelated panel, and that module's
		// parameterised key flipped the members surface — which really does key on `qk.members(org)`
		// while computing a normalized query it then ignores — from FAIL to PASS. A neighbourhood
		// that admits a sibling's evidence is the 381-file closure this file rejected, in miniature.
		//
		// The name rule is the console's own convention, both halves of it: `use-<resource>-filters`
		// pairs with `use-<resource>*-query`. A surface whose hook does not follow it simply gets no
		// hop and is judged on the modules that name it — the closed direction.
		//
		// The stem is taken from the SYMBOL as well as from the file, and the symbol is the half
		// that carries the seven settings surfaces: they all live in `use-settings-filters.ts`, so
		// a file-derived stem of `settings` matches no query hook at all and `useSsoFilters` never
		// reaches `use-sso-query.ts`. `useSsoFilters` → `sso` does.
		const stems = new Set([
			path.basename(s.file).replace(/^use-/, "").replace(/-filters\.ts$/, ""),
			s.symbol
				.replace(/^use/, "")
				.replace(/Filters$/, "")
				.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
				.toLowerCase(),
		]);
		for (const file of [...s.consumers]) {
			for (const m of (sources.get(file) ?? "").matchAll(/["']@\/(lib\/query\/use-[a-z0-9-]+-query)["']/g)) {
				const hop = `apps/console/${m[1]}.ts`;
				if (![...stems].some((stem) => path.basename(hop).startsWith(`use-${stem}`))) continue;
				if (sources.has(hop) && !s.consumers.includes(hop)) s.consumers.push(hop);
			}
		}
		// THE SECOND HOP, upwards: the module that RENDERS what a neighbourhood module resolved.
		//
		// Measured on `dev` (#4890): the alerts hub's three surfaces were scored FAIL on F5 — "no
		// result count renders through `CountPill`" — while `components/alerts/alerts-page.tsx`
		// renders `<SectionHeading count={policiesView.rows.length}>` for all three. The count was
		// there, one module above the neighbourhood, and the verdict was about the scan.
		//
		// The console's convention is a view hook: a neighbourhood module exports
		// `use<Resource>View(...)`, whose body reads the store, and the PAGE imports that hook and
		// renders its rows and its count. So the hop is derived from that fact and nothing looser:
		// an exported function in a neighbourhood module whose OWN BODY names this surface's store
		// symbol, and then the modules that import THAT name from THAT module.
		//
		// Both halves are load-bearing. Without the body check, `alerts-filters.ts` would hand
		// every importer of any of its exports to all three of its surfaces. Without the import
		// check it would be a tree-wide search for a common name. Together they reach exactly the
		// module that renders this surface's rows — measured: one module per alerts surface, and
		// none at all for the twelve surfaces whose consumers export no such hook.
		for (const file of [...s.consumers]) {
			const text = sources.get(file) ?? "";
			/** @type {string[]} */
			const viewHooks = [];
			for (const m of text.matchAll(/export (?:async )?function (\w+)\s*\(/g)) {
				const body = functionBody(text, m.index, text.length);
				if (new RegExp(`\\b${s.symbol}\\b`).test(body)) viewHooks.push(m[1]);
			}
			if (viewHooks.length === 0) continue;
			for (const [other, otherText] of sources) {
				if (other === file || s.consumers.includes(other) || other === s.file) continue;
				for (const imp of otherText.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
					if (resolveImport(other, imp[2], sources) !== file) continue;
					const named = imp[1].split(",").map((n) => n.trim().split(/\s+as\s+/)[0].trim());
					if (named.some((n) => viewHooks.includes(n))) s.consumers.push(other);
				}
			}
		}
		s.consumers = [...new Set(s.consumers)];
		s.consumers.sort();
	}
	return surfaces;
}

/**
 * The sanctioned filter-bar vocabulary, read out of `packages/ui/src`.
 *
 * DERIVED for a measured reason: a hand-written {FilterBar, FilterSearch, FacetFilter,
 * FilterChipGroup, FilterBarReset} — RUBRIC.md's own F4 row, quoted verbatim — misses
 * `FunnelFilter`, `GroupedFilterDialog`, `QuickRangeFilter`, `DateRangeFilter` and
 * `MultiCombobox`, four of which are in bars on `dev` today and one of which is in the evidence
 * page's bar, which the rubric names as the reference implementation. The rubric's list is an
 * illustration; the package is the vocabulary.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {Set<string>}
 */
export function deriveBarPrimitives(io) {
	/** @type {Set<string>} */
	const names = new Set();
	for (const e of io.listDir(UI_DIR)) {
		if (e.dir || !/\.tsx$/.test(e.name) || !UI_FILTER_MODULE.test(e.name)) continue;
		const { lines } = stripCommentLines(io.readFile(`${UI_DIR}/${e.name}`));
		const text = lines.join("\n");
		for (const m of text.matchAll(/export (?:function|const) ([A-Z]\w*)/g)) names.add(m[1]);
	}
	return names;
}

/** One facet-bearing server builder. */
/**
 * @typedef {object} Builder
 * @property {string} name
 * @property {string} file repo-relative
 */

/**
 * One function's own body, by brace depth from its signature.
 *
 * Slicing "from this `export async function` to the NEXT one" is the obvious thing and it is
 * WRONG, measured: `app/server/actions/projects.ts` declares `interface ProjectsPage { … facets:
 * … }` BETWEEN `getProjects` and `queryProjects`, so the naive slice made `getProjects` — which
 * returns `ProjectWithProvider[]` and no facets at all — a facet-bearing builder, and F7's subject
 * set gained a function there is nothing to assert about. Depth-matching from the signature's own
 * opening brace cannot pick up a sibling declaration.
 *
 * Falls back to the naive slice if the braces never balance (a template literal holding an unmatched
 * brace, say): over-reporting a builder is a line in the `F7_UNDRIVEN` table, under-reporting one
 * is a facet pass nobody ever runs.
 *
 * @param {string} text comment-stripped source
 * @param {number} from index of the `export` keyword
 * @param {number} until index of the next declaration, the fallback bound
 */
function functionBody(text, from, until) {
	const open = text.indexOf("{", text.indexOf(")", from));
	if (open === -1 || open > until) return text.slice(from, until);
	let depth = 0;
	for (let i = open; i < text.length; i += 1) {
		if (text[i] === "{") depth += 1;
		else if (text[i] === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(open, i + 1);
		}
	}
	return text.slice(from, until);
}

/**
 * Every server read that returns facet options.
 *
 * The test is the RETURN SHAPE — an exported async function that returns an object carrying a
 * `facets` key — not the name. `query*Page` would have been the obvious pattern and it is wrong
 * in both directions: it misses `getJobsPage` and `getProjects`, which return facets from
 * `app/server/actions`, and it would admit `queryProvisionedHours`, which returns none.
 *
 * BOTH property forms are matched, because the console uses both: `facets: { sizes }` in the five
 * builders that build the object inline, and the SHORTHAND `return { projects, facets }` in
 * `getProjects`, which tallies into a local first. A `facets:`-only pattern silently drops that
 * one — and dropping a builder from the subject set is indistinguishable from a builder that
 * needs no test.
 *
 * A THIRD form joined them with LST-0's shared `keysetListPage(page, first)` helper (#7533): a
 * builder that hands its facets to the helper never writes a `facets` key in its own return —
 * `return keysetListPage(cut, groups === null ? null : tallyFacets(groups))` — so the return-shape
 * test above stopped seeing it, and F7's subject set shrank by one each time a lane adopted the
 * helper. Such a builder is read by {@link keysetFacetSources}: its facets are whatever the helper's
 * second argument carries, followed through local bindings and both arms of a ternary. A builder
 * whose every arm is `null` (a list with no filter bar) has no facets and is not a subject.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {Builder[]}
 */
export function deriveBuilders(io) {
	return readBuilders(io).builders;
}

/**
 * {@link deriveBuilders}, plus one problem per `keysetListPage` builder whose facets are NOT
 * provably from a pass over the unfiltered universe (see {@link keysetFacetSources}).
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {{builders: Builder[], problems: string[]}}
 */
export function readBuilders(io) {
	/** @type {Builder[]} */
	const builders = [];
	/** @type {string[]} */
	const problems = [];
	for (const dir of BUILDER_DIRS) {
		for (const e of io.listDir(dir).sort((a, b) => a.name.localeCompare(b.name))) {
			if (e.dir || !/\.ts$/.test(e.name) || /\.test\.ts$/.test(e.name)) continue;
			const file = `${dir}/${e.name}`;
			const { lines } = stripCommentLines(io.readFile(file));
			const text = lines.join("\n");
			// A generic builder (`queryClustersPage<Row>(…)`) is still a builder (#7533's third note).
			const heads = [...text.matchAll(/export async function (\w+)\s*(?:<[^>()]*>)?\s*\(/g)];
			for (const [i, m] of heads.entries()) {
				const until = heads[i + 1]?.index ?? text.length;
				const body = functionBody(text, m.index, until);
				const keyset = keysetFacetSources(text, m.index + m[0].length - 1, body);
				if (keyset !== null && keyset.sources.length > 0) {
					builders.push({ name: m[1], file });
					for (const t of keyset.tainted) {
						problems.push(
							`${file}: \`${m[1]}\` hands \`keysetListPage\` facets built from \`${t.source}\`, which reaches ` +
								`\`${t.via}\` — ${t.why}. F7's facet pass must see only the scope predicates: facets computed ` +
								"from the filtered universe shrink as the user filters, and the option they just picked disappears. " +
								"Compute them in a separate pass handed the scope and not the filter.",
						);
					}
				} else if (keyset === null && /\breturn\b[\s\S]*?\bfacets\b\s*[,:}]/.test(body)) builders.push({ name: m[1], file });
			}
		}
	}
	return { builders, problems };
}

// ── F7 through `keysetListPage`: where a builder's facets COME FROM (#7533) ─────────────────────
//
// The return-shape test can say a builder HAS facets; it cannot say what they were computed from.
// For a builder that assembles its page through `keysetListPage(page, first)`, the facets are an
// expression this file can follow: the helper's second argument, through `const`/`let` bindings
// (array destructuring of `Promise.all([…])` mapped element by element, so the rows pass and the
// facet pass handed to one `Promise.all` stay two values), and through BOTH arms of a ternary —
// whose CONDITION is not followed, because `page.cursor === undefined ? facetPass(scope) : null`
// decides WHETHER the pass runs, not what it sees.
//
// A facet source is then TAINTED if its dependency closure reaches either:
//   * a parameter whose declared TYPE is the list's filter input — a type named `…Query`,
//     `…Filter` or `…Filters` (`JobsFilterQuery`, `ApprovalListFilter`, `InvoicePageFilters`) —
//     handed over WHOLE. A single field read off it by name (`queryActivityFacets(orgId,
//     query.projectId)`) is not: some query types carry the scope beside the filters, and the field
//     a builder names is the scope it chose to hand the facet pass; or
//   * a local named in the helper's FIRST argument — the page of rows it hands out, which is the
//     filtered universe by construction.
//
// Stated boundary, both directions. It does not follow into a called function's body: a facet pass
// `facetPass(tx, scope)` is judged by its ARGUMENTS, so a helper that reads the filter from module
// state would pass here — and is the F7 behaviour test's to catch. And the filter is recognised by
// its parameter's type name: a filter arriving under a type named otherwise is caught only through
// the second rule (facets built from the rows). Over-reporting is one line of review; the failure
// this exists to stop is facets tallied from the rows the filter already narrowed.

/** A parameter type that marks the list's filter input. */
const FILTER_PARAM_TYPE = /\b\w*(?:Query|Filters?)\b/;

/**
 * The text with every string literal's content blanked to spaces, lengths preserved. A template
 * literal keeps its `${…}` expressions, because an identifier inside one is still a dependency.
 *
 * @param {string} text
 */
function blankStrings(text) {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '"' || c === "'") {
			out += c;
			i += 1;
			while (i < text.length && text[i] !== c && text[i] !== "\n") {
				if (text[i] === "\\") {
					out += "  ";
					i += 2;
					continue;
				}
				out += " ";
				i += 1;
			}
			if (i < text.length) {
				out += text[i];
				i += 1;
			}
		} else if (c === "`") {
			out += c;
			i += 1;
			while (i < text.length && text[i] !== "`") {
				if (text[i] === "\\") {
					out += "  ";
					i += 2;
				} else if (text[i] === "$" && text[i + 1] === "{") {
					const end = closingBrace(text, i + 1);
					const stop = end === -1 ? text.length : end;
					out += text.slice(i, stop);
					i = stop;
				} else {
					out += text[i] === "\n" ? "\n" : " ";
					i += 1;
				}
			}
			if (i < text.length) {
				out += "`";
				i += 1;
			}
		} else {
			out += c;
			i += 1;
		}
	}
	return out;
}

/**
 * Split `text` at depth-0 commas (parens, brackets and braces counted).
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitTopLevel(text) {
	/** @type {string[]} */
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i += 1) {
		const c = text[i];
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") depth -= 1;
		else if (c === "," && depth === 0) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/**
 * The text between the bracket opening at `open` and its match, or null if it never closes.
 *
 * @param {string} text
 * @param {number} open index of `(`, `[` or `{`
 */
function bracketed(text, open) {
	let depth = 0;
	for (let i = open; i < text.length; i += 1) {
		const c = text[i];
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(open + 1, i);
		}
	}
	return null;
}

/**
 * An expression's ternary parts at depth 0 — `[condition, whenTrue, whenFalse]` — or null if it is
 * not a ternary. `?.` and `??` are not the operator.
 *
 * @param {string} expr
 * @returns {[string, string, string]|null}
 */
function ternaryParts(expr) {
	let depth = 0;
	let q = -1;
	let nested = 0;
	for (let i = 0; i < expr.length; i += 1) {
		const c = expr[i];
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") depth -= 1;
		else if (depth !== 0) continue;
		else if (c === "?") {
			if (expr[i + 1] === "." || expr[i + 1] === "?" || expr[i - 1] === "?") continue;
			if (q === -1) q = i;
			else nested += 1;
		} else if (c === ":" && q !== -1) {
			if (nested > 0) nested -= 1;
			else return [expr.slice(0, q).trim(), expr.slice(q + 1, i).trim(), expr.slice(i + 1).trim()];
		}
	}
	return null;
}

/**
 * Strip one layer of wrapping that does not change WHAT a value is: `await`, a trailing
 * `satisfies`/`as` clause, and enclosing parentheses.
 *
 * @param {string} expr
 */
function unwrap(expr) {
	let e = expr.trim();
	for (;;) {
		const before = e;
		e = e.replace(/^await\s+/, "").replace(/\s+(?:satisfies|as)\s+[\w.<>[\], |]+$/, "").trim();
		if (e.startsWith("(") && bracketed(e, 0)?.length === e.length - 2) e = e.slice(1, -1).trim();
		if (e === before) return e;
	}
}

/**
 * The identifiers an expression DEPENDS ON: object keys, member names after `.`, and every
 * ternary's condition are not dependencies (see the section header for why conditions are not).
 * `member` marks an identifier read only for one of its fields (`query.projectId`).
 *
 * @param {string} expr
 * @returns {{id: string, member: boolean}[]}
 */
function dependencies(expr) {
	const t = ternaryParts(unwrap(expr));
	if (t !== null) return [...dependencies(t[1]), ...dependencies(t[2])];
	const noKeys = expr.replace(/([{,]\s*)[A-Za-z_$][\w$]*\s*:(?!:)/g, "$1");
	/** @type {{id: string, member: boolean}[]} */
	const out = [];
	for (const m of noKeys.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(\s*\??\.(?!\.))?/g)) out.push({ id: m[1], member: m[2] !== undefined });
	return out;
}

/**
 * Every local binding in a function body: name → the expression it was initialised from. An array
 * destructure of an array literal (`const [rows, groups] = await Promise.all([a, b])`) binds each
 * name to ITS element, so two passes run together remain two values.
 *
 * @param {string} body string-blanked function body
 * @returns {Map<string, string>}
 */
function localBindings(body) {
	/** @type {Map<string, string>} */
	const out = new Map();
	const re = /\b(?:const|let|var)\s+(\[[^\]=]*\]|\{[^}=]*\}|[A-Za-z_$][\w$]*)\s*(?::[^=;]*?)?=(?![=>])/g;
	let m;
	while ((m = re.exec(body)) !== null) {
		let depth = 0;
		let end = body.length;
		for (let i = m.index + m[0].length; i < body.length; i += 1) {
			const c = body[i];
			if (c === "(" || c === "[" || c === "{") depth += 1;
			else if (c === ")" || c === "]" || c === "}") {
				if (depth === 0) {
					end = i;
					break;
				}
				depth -= 1;
			} else if (c === ";" && depth === 0) {
				end = i;
				break;
			}
		}
		const init = body.slice(m.index + m[0].length, end).trim();
		const target = m[1];
		if (target.startsWith("[")) {
			const names = splitTopLevel(target.slice(1, -1)).map((n) => n.replace(/=[\s\S]*$/, "").trim());
			const arr = unwrap(init).match(/^Promise\.all(?:Settled)?\s*\(\s*\[/);
			const lit = unwrap(init).startsWith("[") ? unwrap(init) : arr ? unwrap(init).slice(unwrap(init).indexOf("[")) : null;
			const elems = lit === null ? null : splitTopLevel(bracketed(lit, 0) ?? "");
			names.forEach((n, i) => {
				if (/^[A-Za-z_$][\w$]*$/.test(n)) out.set(n, elems?.[i] ?? init);
			});
		} else if (target.startsWith("{")) {
			for (const part of splitTopLevel(target.slice(1, -1))) {
				const n = part.replace(/^[\w$]+\s*:\s*/, "").replace(/=[\s\S]*$/, "").trim();
				if (/^[A-Za-z_$][\w$]*$/.test(n)) out.set(n, init);
			}
		} else out.set(target, init);
	}
	return out;
}

/**
 * Where a `keysetListPage` builder's facets come from, and which of those sources are tainted by the
 * filter or the rows. Null if the body does not return through `keysetListPage(`.
 *
 * @param {string} text comment-stripped module source
 * @param {number} paramsOpen index of the `(` opening the function's parameter list
 * @param {string} rawBody the function's own body ({@link functionBody})
 * @returns {{sources: string[], tainted: {source: string, via: string, why: string}[]}|null}
 */
function keysetFacetSources(text, paramsOpen, rawBody) {
	const body = blankStrings(rawBody);
	const calls = callArgs(body, "keysetListPage").map(splitTopLevel);
	if (calls.length === 0 || !/\breturn\s+keysetListPage\s*\(/.test(body)) return null;
	const bindings = localBindings(body);

	/** @type {Map<string, string>} parameter name → declared type */
	const params = new Map();
	for (const p of splitTopLevel(blankStrings(bracketed(text, paramsOpen) ?? ""))) {
		const m = p.match(/^([A-Za-z_$][\w$]*)\s*\??\s*:\s*([^=]*)/);
		if (m) params.set(m[1], m[2].trim());
	}
	const filterParams = new Set([...params].filter(([, type]) => FILTER_PARAM_TYPE.test(type)).map(([n]) => n));

	/**
	 * The facet expressions a `first` argument carries.
	 *
	 * @param {string} expr
	 * @param {Set<string>} seen
	 * @returns {string[]}
	 */
	const facetsOf = (expr, seen) => {
		const e = unwrap(expr);
		if (e === "null" || e === "undefined") return [];
		const t = ternaryParts(e);
		if (t !== null) return [...facetsOf(t[1], seen), ...facetsOf(t[2], seen)];
		if (/^[A-Za-z_$][\w$]*$/.test(e) && bindings.has(e) && !seen.has(e)) return facetsOf(bindings.get(e) ?? "", new Set([...seen, e]));
		if (e.startsWith("{") && bracketed(e, 0)?.length === e.length - 2) {
			const entry = objectEntries(e.slice(1, -1)).find((x) => x.key === "facets");
			if (entry === undefined) return [];
			return facetValue(entry.value ?? "facets", seen);
		}
		// A call or member read handing over the whole `first` value: its facets ARE that value.
		return [e];
	};
	/**
	 * The sources a `facets` value resolves to: `null` arms drop out, ternary arms split.
	 *
	 * @param {string} expr
	 * @param {Set<string>} seen
	 * @returns {string[]}
	 */
	const facetValue = (expr, seen) => {
		const e = unwrap(expr);
		if (e === "null" || e === "undefined") return [];
		const t = ternaryParts(e);
		if (t !== null) return [...facetValue(t[1], seen), ...facetValue(t[2], seen)];
		if (/^[A-Za-z_$][\w$]*$/.test(e) && bindings.has(e) && !seen.has(e)) {
			const resolved = facetValue(bindings.get(e) ?? "", new Set([...seen, e]));
			return resolved.length === 0 ? [] : [e];
		}
		return [e];
	};

	// The rows the helper hands out: every local its FIRST argument names directly.
	/** @type {Set<string>} */
	const rowLocals = new Set();
	for (const args of calls) for (const { id } of dependencies(args[0] ?? "")) if (bindings.has(id)) rowLocals.add(id);

	const sources = [...new Set(calls.flatMap((args) => (args.length < 2 ? [] : facetsOf(args[1], new Set()))))];
	/** @type {{source: string, via: string, why: string}[]} */
	const tainted = [];
	for (const source of sources) {
		/** @type {Set<string>} */
		const visited = new Set();
		const queue = dependencies(source);
		let hit = null;
		while (queue.length > 0 && hit === null) {
			const dep = queue.shift() ?? { id: "", member: false };
			const key = `${dep.id}${dep.member ? "." : ""}`;
			if (visited.has(key)) continue;
			visited.add(key);
			if (rowLocals.has(dep.id)) hit = { via: dep.id, why: "the page of rows the same call hands out, i.e. the FILTERED universe" };
			else if (bindings.has(dep.id)) queue.push(...dependencies(bindings.get(dep.id) ?? ""));
			else if (filterParams.has(dep.id) && !dep.member) hit = { via: dep.id, why: `the WHOLE filter parameter (declared \`${params.get(dep.id)}\`)` };
		}
		if (hit !== null) tainted.push({ source: source.replace(/\s+/g, " "), ...hit });
	}
	return { sources, tainted };
}

/**
 * The builders the F7 test drives, read out of the test's own `DRIVEN` table.
 *
 * Read from the TEST rather than restated here, so the two cannot disagree: the table this parses
 * is the same object the test iterates, which is the only arrangement in which "the guard says it
 * is driven" and "the test drives it" are the same fact.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {Set<string>}
 */
export function deriveDrivenBuilders(io) {
	/** @type {string} */
	let text;
	try {
		text = io.readFile(F7_TEST);
	} catch {
		throw new Error(
			`${F7_TEST} is missing. It is the ONLY instrument for F7 — RUBRIC.md's "Family F" says so and gives ` +
				"the reason — so without it the predicate is not merely unmeasured, it is unmeasurable, and " +
				"every route that reaches a builder would be scored from nothing.",
		);
	}
	const at = text.indexOf("const DRIVEN");
	if (at === -1) {
		throw new Error(
			`${F7_TEST} no longer declares a \`const DRIVEN\` table. That table is what this guard reads to ` +
				"know which builders the behaviour test actually runs; without it the subject check below " +
				"would pass by finding nothing, which is the exact failure this file exists to prevent.",
		);
	}
	const names = new Set();
	// The table's keys are the builder names, one `name: {` per row.
	for (const m of text.slice(at).matchAll(/(^|\n)\t*(\w+)\s*:\s*\{/g)) names.add(m[2]);
	return names;
}

// ── the URL params a surface writes (for F8–F10, the live half) ──────────────────────────────

/**
 * The params one surface's `useFilterUrlSync` call writes into the URL.
 *
 * @typedef {object} UrlParam
 * @property {string} key    the filter field, e.g. `statuses`
 * @property {string} param  the query-string name it is written under — the key, unless the call's
 *                           third argument renames it (`alerts-filters.ts` writes `search` as `channel`)
 * @property {boolean} array whether the default is an array, which is what makes it a FACET (comma-joined
 *                           in the URL by `hooks/use-filter-url-sync.ts`'s `encode`) rather than free text
 */

/**
 * The index just past the brace that closes the one opening at `open`, or -1 if it never closes.
 *
 * @param {string} text
 * @param {number} open index of a `{`
 */
function closingBrace(text, open) {
	let depth = 0;
	for (let i = open; i < text.length; i += 1) {
		if (text[i] === "{") depth += 1;
		else if (text[i] === "}") {
			depth -= 1;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/**
 * The top-level `key: value` entries of an object literal's body, keys unquoted.
 *
 * Split on commas at depth 0 only, so `groups: []` and a nested `{ a, b }` stay one entry. A
 * SHORTHAND entry (`search,`) has no value and is returned with `value: null` — the callers here
 * treat that as "not provably an array", never as "no entry", because dropping a key would drop a
 * URL param the live pass then never asks about.
 *
 * @param {string} body the text between the literal's braces
 * @returns {{key: string, value: string|null}[]}
 */
function objectEntries(body) {
	/** @type {string[]} */
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < body.length; i += 1) {
		const c = body[i];
		if (c === "{" || c === "[" || c === "(") depth += 1;
		else if (c === "}" || c === "]" || c === ")") depth -= 1;
		else if (c === "," && depth === 0) {
			parts.push(body.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(body.slice(start));
	/** @type {{key: string, value: string|null}[]} */
	const out = [];
	for (const raw of parts) {
		const part = raw.trim();
		if (part === "" || part.startsWith("...")) continue;
		const m = part.match(/^["']?([A-Za-z_$][\w$]*)["']?\s*(?::\s*([\s\S]*))?$/);
		if (m === null) continue;
		out.push({ key: m[1], value: m[2] === undefined ? null : m[2].trim() });
	}
	return out;
}

/**
 * Resolve an import specifier from `fromFile` to a console module the scan has read.
 *
 * Only the two shapes the console uses are followed — `@/…` (the console root) and a relative
 * `./`/`../` — and a specifier that resolves to nothing the scan read returns null rather than a
 * guess. The caller turns null into a named problem.
 *
 * @param {string} fromFile repo-relative
 * @param {string} spec
 * @param {Map<string, string>} sources
 */
function resolveImport(fromFile, spec, sources) {
	/** @type {string} */
	let base;
	if (spec.startsWith("@/")) base = `apps/console/${spec.slice(2)}`;
	else if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
	else return null;
	for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
		if (sources.has(candidate)) return candidate;
	}
	return null;
}

/**
 * The object literal an identifier is bound to, as seen from `fromFile`.
 *
 * Resolved THROUGH THE CALLER'S OWN IMPORT, never by searching the tree for the name — and that is
 * measured, not cautious: `DEFAULT_ACTIVITY_FILTERS` is declared twice in the console
 * (`components/settings/activity/activity-filters.ts` and `components/alerts/alerts-query.ts`),
 * with DIFFERENT keys. A tree-wide search would hand the alerts activity tab the settings log's
 * params, and the live pass would then drive a param the page never writes and report the page.
 *
 * @param {string} ident
 * @param {string} fromFile repo-relative
 * @param {Map<string, string>} sources comment-stripped
 * @returns {{file: string, body: string}|null}
 */
function resolveObjectLiteral(ident, fromFile, sources) {
	/** @param {string} file */
	const declaredIn = (file) => {
		const text = sources.get(file) ?? "";
		const m = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${ident}\\b[^=]*=\\s*\\{`).exec(text);
		if (m === null) return null;
		const open = m.index + m[0].length - 1;
		const close = closingBrace(text, open);
		if (close === -1) return null;
		return { file, body: text.slice(open + 1, close - 1) };
	};
	const local = declaredIn(fromFile);
	if (local !== null) return local;
	const text = sources.get(fromFile) ?? "";
	for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
		const names = m[1].split(",").map((n) => n.trim().replace(/^type\s+/, ""));
		for (const n of names) {
			const [imported, local] = n.split(/\s+as\s+/).map((s) => s.trim());
			if ((local ?? imported) !== ident) continue;
			const target = resolveImport(fromFile, m[2], sources);
			if (target === null) return null;
			return declaredIn(target) ?? (imported === ident ? null : resolveObjectLiteral(imported, target, sources));
		}
	}
	return null;
}

/**
 * The URL params a surface writes, read from its `useFilterUrlSync(<symbol>, <defaults>, <names>?)`
 * call — the one F2 already locates.
 *
 * The params are the DEFAULTS' keys, because that is exactly what `hooks/use-filter-url-sync.ts`
 * iterates (`Object.keys(defaults)`), each renamed by the optional third argument. Nothing here is
 * typed per surface: a hand-kept map of fifteen surfaces' params is the list that decays.
 *
 * Returns `{params: []}` with a `problem` when the call exists and its arguments cannot be
 * followed — that is a READ failure, and the caller reports it rather than handing the live pass a
 * surface with no params, which would score as a surface that writes nothing.
 *
 * @param {Surface} surface
 * @param {Map<string, string>} sources comment-stripped
 * @returns {{params: UrlParam[], search: string|null, caller: string|null, defaults: string|null, problem?: string}}
 */
export function deriveUrlParams(surface, sources) {
	const neighbourhood = [surface.file, ...surface.consumers];
	// `(<symbol>, <defaults>, <names>?, <options>?)`. `<names>` may be written `undefined` to reach
	// `<options>` (`{ retiredParams }`, #6740), which names params the hook DELETES, never writes,
	// so it adds nothing to the params read here.
	const arg = String.raw`(?:\{[^}]*\}|[A-Za-z_$][\w$]*)`;
	const call = new RegExp(
		String.raw`useFilterUrlSync\(\s*${surface.symbol}\s*,\s*([A-Za-z_$][\w$]*)\s*(?:,\s*(${arg})\s*(?:,\s*${arg}\s*)?)?,?\s*\)`,
	);
	// Any call to this store at all, whatever its arguments — so a call the shape above cannot read
	// is reported as UNREAD rather than as a surface that writes no params (#6740: a fourth argument
	// once made activity's call invisible here, and the live pass got `params: []`).
	const anyCall = new RegExp(String.raw`useFilterUrlSync\(\s*${surface.symbol}\s*,`);
	for (const file of neighbourhood) {
		const text = sources.get(file) ?? "";
		const m = call.exec(text);
		if (m === null) {
			if (anyCall.test(text)) {
				return {
					params: [],
					search: null,
					caller: file,
					defaults: null,
					problem: `${file}: \`useFilterUrlSync(${surface.symbol}, …)\` is called with arguments this reader does not follow, so the params this surface writes are UNREAD`,
				};
			}
			continue;
		}
		const defaults = resolveObjectLiteral(m[1], file, sources);
		if (defaults === null) {
			return {
				params: [],
				search: null,
				caller: file,
				defaults: null,
				problem: `${file}: \`useFilterUrlSync(${surface.symbol}, ${m[1]}, …)\` — \`${m[1]}\` does not resolve to an object literal through this module's own imports, so the params this surface writes are UNREAD`,
			};
		}
		/** @type {Map<string, string>} */
		const renames = new Map();
		if (m[2] !== undefined && m[2] !== "undefined") {
			const namesBody = m[2].startsWith("{") ? m[2].slice(1, -1) : resolveObjectLiteral(m[2], file, sources)?.body;
			if (namesBody === undefined) {
				return {
					params: [],
					search: null,
					caller: file,
					defaults: defaults.file,
					problem: `${file}: the param-name map \`${m[2]}\` handed to \`useFilterUrlSync(${surface.symbol}, …)\` does not resolve to an object literal, so which names reach the URL is UNREAD`,
				};
			}
			for (const e of objectEntries(namesBody)) {
				const lit = e.value?.match(/^["']([^"']+)["']$/);
				if (lit) renames.set(e.key, lit[1]);
			}
		}
		const params = objectEntries(defaults.body).map((e) => ({
			key: e.key,
			param: renames.get(e.key) ?? e.key,
			array: e.value !== null && e.value.startsWith("["),
		}));
		if (params.length === 0) {
			return { params, search: null, caller: file, defaults: defaults.file, problem: `${defaults.file}: the defaults \`${m[1]}\` carry no keys — a surface that writes nothing to the URL` };
		}
		return { params, search: params.find((p) => p.key === "search")?.param ?? null, caller: file, defaults: defaults.file };
	}
	return { params: [], search: null, caller: null, defaults: null };
}

/**
 * The surfaces a route OWNS: its page closure reaches both the store module and a module whose OWN
 * TEXT names the store's symbol — a `namer`, never a module one of the two hops added.
 *
 * The hops are the per-surface predicates' neighbourhood, and they are the wrong question here —
 * measured (#5066): the query-hook hop adds `lib/query/use-activity-query.ts` to `useActivityFilters`,
 * and that module is reached by every settings page whose closure touches the settings store module
 * (it also exports `useMembersQuery`). Admitting it handed a phantom `useActivityFilters` to
 * invoices, members, roles, sso, teams and both access routes, none of which renders an activity
 * bar, and the live F10 pass then expected a `FilterSearch` on invoices that cannot exist. A hop
 * module does not name the store, so reaching it is not consuming it; a namer that the page
 * reaches is. The view-hook hop loses nothing by this: the module that DEFINES the view hook names
 * the symbol in that hook's body, so it is a namer and is in the importing page's closure too.
 *
 * ONE definition, used by the static route join below AND by `apps/console/scripts/audit-report.mjs
 * --filter-surfaces`, which hands the live F8–F10 pass its subject set. Two copies of "which
 * surfaces live on this page" is how the live half would come to measure a different set of pages
 * than the static half scores.
 *
 * @param {Surface[]} surfaces
 * @param {Set<string>} closure repo-relative files
 * @returns {Surface[]}
 */
export function ownedSurfaces(surfaces, closure) {
	return surfaces.filter((s) => closure.has(s.file) && s.namers.some((c) => closure.has(c)));
}

// ── the predicates ───────────────────────────────────────────────────────────────────────────

/** A JSX region: `<Tag …>` through its closing tag, or to EOF if it never closes. */
function regionOf(text, tag) {
	const open = text.search(new RegExp(`<${tag}[\\s>]`));
	if (open === -1) return null;
	const close = text.indexOf(`</${tag}>`, open);
	return close === -1 ? text.slice(open) : text.slice(open, close);
}

/**
 * The props of a `<ListToolbar …/>` element (#7738): the polish-wave row is DATA handed to one
 * element, not a `<FilterBar>` composed by hand, so its "region" is the opening tag through the line
 * that closes it at the tag's own indentation. A one-line tag ends at its own `/>`; failing to find
 * either, the rest of the line — never the rest of the FILE, which would pull every `<Select>` the
 * page renders below its toolbar into the bar's ban.
 *
 * @param {string} text
 * @returns {string | null}
 */
function listToolbarRegion(text) {
	const open = text.search(/<ListToolbar[\s/>]/);
	if (open === -1) return null;
	const lineStart = text.lastIndexOf("\n", open) + 1;
	const indent = (/^[ \t]*/.exec(text.slice(lineStart, open)) ?? [""])[0];
	const lineEnd = text.indexOf("\n", open);
	const firstLine = lineEnd === -1 ? text.slice(open) : text.slice(open, lineEnd);
	if (/\/>\s*$/.test(firstLine)) return firstLine;
	const close = text.indexOf(`\n${indent}/>`, open);
	return close === -1 ? firstLine : text.slice(open, close);
}

/** `lib/query/README.md`'s two named bans inside a filter bar. */
const BANNED_IN_BAR = [
	{ re: /<Select[\s>]/, what: "a Radix `<Select>`" },
	{ re: /<Stat(Card|Strip)?[\s>]/, what: "a stat-card strip" },
];

/** "N of M" prose: two interpolations either side of a bare `of`. */
const N_OF_M = /\{[^{}]+\}\s*of\s*\{[^{}]+\}/;

/** A per-resource query hook — `lib/query/use-<resource>-query.ts`, the README's own table row. */
const QUERY_HOP = /^apps\/console\/lib\/query\/use-[a-z0-9-]+-query\.ts$/;

/**
 * Does THIS module build a TanStack key that carries the surface's normalized query?
 *
 * This is one fact, used twice: it is F3's clause (b), and it is also what decides WHICH question
 * F6 asks (see `scoreSurface`). It replaces "some `qk.*()` call in the neighbourhood takes more
 * than one argument", which is a rendering of the thing and is wrong in both directions — measured
 * on `dev`, both ways, in one scan:
 *
 *   * UNDER-reports. `components/support/cases/case-list.tsx` keyed `qk.supportCases(query.bucket)`
 *     — ONE argument, and it was then the whole of what that surface sent the server (the other
 *     three fields were a documented client-side refinement over the bucket's rows, until #7396
 *     moved them into the query). Counting arguments called the reference-quality surface a
 *     cache-sharing defect.
 *   * OVER-reports. `components/settings/access/access-manager.tsx` keys
 *     `qk.accessGrants(org, projectId ? { projectId } : undefined)` — two arguments, neither of
 *     them the query. That surface fetches the scope's whole universe and narrows it in memory, so
 *     every filtered view really does share one cache entry, and the arg count said PASS.
 *
 * So the test is PROVENANCE: an argument of the key call must be an identifier — or a member of
 * one — bound from this module's own `normalize*Query(` call.
 *
 * The one place provenance cannot be read is the hop module, and it is admitted in its own terms:
 * inside `lib/query/use-*-query.ts` the normalized object arrives as a PARAMETER with whatever
 * name that hook chose (`qk.jobsPage(org, query)`, `qk.roles(org, q)`), the caller having
 * normalized it a module away. That is the README's own division of labour — the page normalizes,
 * the hook keys — and the surface only reaches such a module through the name-matched hop above,
 * so a sibling resource's hook cannot lend its key here.
 *
 * @param {string} file repo-relative
 * @param {string} text comment-stripped source
 */
export function keysOnQuery(file, text) {
	const normalized = new Set(
		[...text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:useMemo\s*\(\s*\(\s*\)\s*=>)?\s*normalize\w*Query\s*\(/g)].map((m) => m[1]),
	);
	const hop = QUERY_HOP.test(file);
	for (const m of text.matchAll(/qk\.\w+\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
		const args = m[1].split(",").map((a) => a.trim()).filter((a) => a !== "");
		if (hop && args.length > 1) return true;
		// Every identifier the argument list mentions; `query.bucket` and `active ? filter :
		// undefined` both reduce to their roots, so a member read and a conditional both count.
		const roots = [...m[1].matchAll(/([A-Za-z_$][\w$]*)/g)].map((i) => i[1]);
		if (roots.some((r) => normalized.has(r))) return true;
	}
	// THE READ ROUTER'S KEY (ADR 0005 D1, #6113). A read through `orpc.<domain>.<proc>` is keyed
	// `[path, { input, type }]` BY CONSTRUCTION, so the question is the same one asked of `qk`:
	// does the `input` it is handed carry the normalized query? In the hop module the input is the
	// caller's normalized object arriving as a parameter (the README's division of labour); outside
	// it, provenance is read exactly as above — the input's roots must include a binding from this
	// module's own `normalize*Query(`. `{ input }` shorthand is the identifier `input`.
	// `infiniteOptions` is the same key (#6129, the Activity feed): `[path, { input: input(first
	// page param), type: "infinite" }]`, its `input` a function of the cursor whose body carries the
	// normalized query — so its roots are read exactly as a plain input's.
	for (const m of text.matchAll(/\.(?:queryOptions|infiniteOptions)\(\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
		const field = /\binput\b\s*(?::\s*([^,}]+))?/.exec(m[1]);
		if (!field) continue;
		if (hop) return true;
		const expr = field[1] ?? "input";
		const roots = [...expr.matchAll(/([A-Za-z_$][\w$]*)/g)].map((i) => i[1]);
		if (roots.some((r) => normalized.has(r))) return true;
	}
	return keysetKeyedOnQuery(file, text);
}

/**
 * THE LIST CONTRACT'S KEY (#7482). `useKeysetList(orpc.<domain>.<proc>, filter)` keys the infinite
 * query on `filter` and nothing else (the cursor is the pageParam), so its second argument is read
 * exactly as a read-router `input` is: its roots must include a binding from this module's own
 * `normalize*Query(` (or, in the hop module, any argument). Also what F6 asks before it lets the
 * hook's built-in `keepPreviousData` count: a `useKeysetList` over something else keys nothing the
 * filters move, so it says nothing about whether a filter change blanks the list.
 *
 * @param {string} file repo-relative
 * @param {string} text comment-stripped source
 */
function keysetKeyedOnQuery(file, text) {
	const normalized = new Set(
		[...text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:useMemo\s*\(\s*\(\s*\)\s*=>)?\s*normalize\w*Query\s*\(/g)].map((m) => m[1]),
	);
	for (const m of text.matchAll(/\buseKeysetList\s*\(\s*orpc\.[\w.]+\s*,\s*([^,)]+)/g)) {
		if (QUERY_HOP.test(file)) return true;
		const roots = [...m[1].matchAll(/([A-Za-z_$][\w$]*)/g)].map((i) => i[1]);
		if (roots.some((r) => normalized.has(r))) return true;
	}
	return false;
}

/**
 * Score F1–F6 for one surface over its neighbourhood.
 *
 * @param {Surface} surface
 * @param {Map<string, string>} sources comment-stripped
 * @param {Set<string>} barPrimitives
 * @returns {Record<string, {verdict: "PASS"|"FAIL", detail?: string}>}
 */
export function scoreSurface(surface, sources, barPrimitives) {
	const neighbourhood = [surface.file, ...surface.consumers];
	const text = neighbourhood.map((f) => sources.get(f) ?? "").join("\n\n");
	const has = (re) => re.test(text);

	/** @type {Record<string, {verdict: "PASS"|"FAIL", detail?: string}>} */
	const out = {};
	/** @param {string} id @param {boolean} ok @param {string} detail */
	const verdict = (id, ok, detail) => {
		out[id] = ok ? { verdict: "PASS" } : { verdict: "FAIL", detail };
	};

	// F1 — the factory.
	verdict(
		"F1",
		surface.factory === "createFilterStore",
		`\`${surface.symbol}\` is built with a bare \`${surface.factory}(\`, not \`createFilterStore\` — ` +
			"so it has no sessionStorage persistence, no `patch`, and no `reset` for `FilterBarReset` to call",
	);

	// F2 — URL sync, per symbol.
	verdict(
		"F2",
		new RegExp(`useFilterUrlSync\\(\\s*${surface.symbol}\\b`).test(text),
		`nothing calls \`useFilterUrlSync(${surface.symbol}, …)\` — a filtered view of this surface is not linkable`,
	);

	// F3 — debounced search, and the normalized query IS the key.
	// The debounce clause applies only where the surface HAS free text, and that is read from the
	// store's own defaults module rather than from whether a search input is rendered: the render
	// is downstream of the thing being measured, the shape is not.
	const wantsDebounce = /\bsearch\s*:/.test(sources.get(surface.file) ?? "") || has(/\bfilters\.search\b/);
	const debounced = !wantsDebounce || has(/useDebouncedValue\s*\(/);
	// Clause (b) is two facts, and BOTH are needed: the surface normalizes its filters into a
	// query object at all, and the key it builds carries more than the org.
	//
	// It is deliberately NOT "the identifier bound from `normalize*Query()` appears inside the
	// `qk.*()` call". That was the first form and it is wrong across a module boundary: the jobs
	// page normalizes in `jobs-client.tsx` and keys in `use-jobs-page-query.ts`, where the same
	// object is a PARAMETER with a different name. `qk.foo(org)` versus `qk.foo(org, q)` is the
	// distinction the standard actually draws — "unsorted arrays fragment the cache" is about
	// what is IN the key — and it survives the rename.
	const normalizes = has(/normalize\w*Query\s*\(/);
	// Clause (c): the argument list of each debounce over a filter store's `.search`.
	const unread = [...text.matchAll(/useDebouncedValue\s*\(([^;]*?)\)\s*;/g)]
		.map((m) => m[1])
		.filter((args) => /\.search\b/.test(args) && !/\burlRead\b/.test(args));
	const parameterisedKey = neighbourhood.some((file) => keysOnQuery(file, sources.get(file) ?? ""));
	verdict(
		"F3",
		debounced && unread.length === 0 && normalizes && parameterisedKey,
		!debounced
			? "the surface has a free-text `search` filter that never goes through `useDebouncedValue` — every keystroke is a request"
			: unread.length > 0
				? `\`useDebouncedValue(${unread[0].trim()})\` is not handed \`urlRead\` — a search the link carried waits ` +
					"out the debounce, so the first key is the UNFILTERED one (#5861). Pass `{ urlRead }`, what `useFilterUrlSync` returned"
				: !normalizes
				? "no `normalize*Query()` — the filters reach the server (and the cache key) in whatever shape the store holds them"
				: "the normalized query object is not in the TanStack key: every `qk.*()` call in this surface's " +
					"neighbourhood takes the org and nothing else, so every filtered view shares one cache entry",
	);

	// F4 — the bar, from the shared vocabulary. `<ListToolbar>` (@repo/ui/list-toolbar, #7734) IS
	// that vocabulary composed once — FilterBar, FilterSearch, FacetFilter, FilterBarReset — so a
	// surface on it composes the shared primitives by construction; what is still asked of it is the
	// ban, over its props (an `extra` holding a Radix `<Select>` is still a Select in the bar).
	const toolbarFile = neighbourhood.find((f) => /<ListToolbar[\s/>]/.test(sources.get(f) ?? ""));
	const barFile = toolbarFile ?? neighbourhood.find((f) => /<FilterBar[\s>]/.test(sources.get(f) ?? ""));
	const bar =
		barFile === undefined
			? null
			: toolbarFile !== undefined
				? listToolbarRegion(sources.get(toolbarFile) ?? "")
				: regionOf(sources.get(barFile) ?? "", "FilterBar");
	const banned = bar === null ? [] : BANNED_IN_BAR.filter((b) => b.re.test(bar)).map((b) => b.what);
	const primitives =
		bar === null
			? []
			: toolbarFile !== undefined
				? // A toolbar that carries only actions renders no filter primitive at all (#7739).
					/\s(search|facets)=\{/.test(bar)
					? ["ListToolbar"]
					: []
				: [...new Set([...bar.matchAll(/<([A-Z]\w*)/g)].map((m) => m[1]))].filter((n) => barPrimitives.has(n) && n !== "FilterBar");
	verdict(
		"F4",
		bar !== null && banned.length === 0 && primitives.length > 0,
		bar === null
			? "no `<FilterBar>` in this surface's neighbourhood — the row is hand-rolled"
			: banned.length > 0
				? `${banned.join(" and ")} inside the \`<FilterBar>\` — \`lib/query/README.md\` bans both from a filter bar`
				: "the `<FilterBar>` composes no `@repo/ui` filter primitive at all",
	);

	// F5 — NO count pill, and no "N of M" prose (inverted by #7482; the maintainer's ruling of
	// 2026-11-24 removed list counts from everywhere). It used to REQUIRE the pill. Scored here per
	// surface for the route join, and GATED by the list standard's `count-pill` / `count-prose`
	// rules (see `checkConformance`), whose ledger is per surface — so the inversion lands green with
	// every current pill recorded as debt instead of turning eighteen surfaces red at once.
	const pill =
		has(/<CountPill[\s>]/) ||
		neighbourhood.some((f) =>
			["PageToolbar", "SectionHeading"].some((tag) => jsxOpenings(sources.get(f) ?? "", tag).some((o) => hasProp(o, "count"))),
		);
	const prose = N_OF_M.test(text) || /\bShowing\b/.test(text);
	verdict(
		"F5",
		!pill && !prose,
		pill
			? "a result count renders as a pill (`CountPill`, or `count=` on `PageToolbar`/`SectionHeading`) — the console carries no list counts"
			: '"N of M" / "Showing …" prose around the list — totals exist only as facet option counts',
	);

	// F6 — a filter change must not blank the list.
	//
	// The predicate is asked of the surfaces that CAN blank, and that is derived, not declared:
	// a surface blanks on a filter change only if the filter change refetches, and it refetches
	// only if its normalized query is in the TanStack key — `parameterisedKey`, the same fact F3
	// clause (b) is about. Where it holds, `keepPreviousData` + the `opacity-60` dim on
	// `isPlaceholderData` is required (or the URL→RSC variant `lib/query/README.md` blesses, which
	// is admitted in the README's own terms: `useTransition`'s `isPending` "plays the
	// keepPreviousData dim"). Where it does not, the rows are derived synchronously from an
	// already-loaded universe, no fetch stands between the click and the new rows, and the list
	// PROVABLY cannot blank.
	//
	// The old form asked every surface the same question and its negative form was false on seven
	// of the fifteen — "the list unmounts to a skeleton on every filter change" was printed against
	// surfaces where nothing refetches at all, which is what #4890 was written from. A guard that
	// names a defect a page does not have is not a strict guard; it is a wrong one, and the fix it
	// asks for (a `keepPreviousData` on a key the filters never touch) is dead code.
	//
	// THE ESCAPE IS CLOSED BY F3, and that is why the two are wired to one fact. The cheapest way
	// to make F6 stop applying is to take the query out of the key — which is exactly what F3
	// fails on, with the sharper finding ("every filtered view shares one cache entry"). A surface
	// cannot buy silence here without buying a red there.
	// The OPTION, not the name. A bare `/keepPreviousData/` is satisfied by the IMPORT of it —
	// measured while mutation-testing this gate (#4890): deleting `placeholderData:
	// keepPreviousData` from `use-teams-query.ts` left `import { keepPreviousData, useQuery }`
	// behind, and the surface still passed F6 while its table had gone back to blanking. So the
	// matcher is `lib/query/README.md`'s own prescription, verbatim, and a surface that reaches
	// the same behaviour some other way is a second answer to a settled question.
	// `useKeysetList(` passes `placeholderData: keepPreviousData` itself (lib/query/use-keyset-list.ts),
	// so a surface on the paging contract keeps its rows by construction; the DIM is still the caller's.
	const kept =
		has(/placeholderData\s*:\s*keepPreviousData\b/) ||
		neighbourhood.some((file) => keysetKeyedOnQuery(file, sources.get(file) ?? ""));
	const dimmed = has(/isPlaceholderData/) && has(/opacity-60/);
	const rscVariant = has(/useTransition\s*\(/) && has(/\bisPending\b/) && has(/opacity-60/);
	verdict(
		"F6",
		!parameterisedKey || (kept && dimmed) || rscVariant,
		!kept
			? "no `keepPreviousData` — this surface's filters ARE in its TanStack key, so a filter change refetches and the list unmounts to a skeleton while it does"
			: "`keepPreviousData` without the `opacity-60` dim on `isPlaceholderData` — a stale list renders as a current one",
	);

	return out;
}

// ── the F7 subject check ─────────────────────────────────────────────────────────────────────

/**
 * Every way the F7 instrument can stop covering its subject, in both directions.
 *
 * @param {Builder[]} builders
 * @param {Set<string>} driven
 * @param {typeof F7_UNDRIVEN} [undriven] injectable so `--self-test` drives both directions over a
 *   fixture tree, which does not contain the console's two real exemptions
 * @returns {string[]} one line per problem
 */
export function checkF7Subject(builders, driven, undriven = F7_UNDRIVEN) {
	/** @type {string[]} */
	const problems = [];
	const known = new Set(builders.map((b) => b.name));
	for (const b of builders) {
		if (driven.has(b.name) || b.name in undriven) continue;
		problems.push(
			`${b.file}: \`${b.name}\` returns facets and ${F7_TEST} does not drive it. F7 is a BEHAVIOUR — ` +
				`add it to that test's \`DRIVEN\` table, or to \`F7_UNDRIVEN\` with the reason. A builder in ` +
				"neither is a facet pass nobody ever ran.",
		);
	}
	for (const name of driven) {
		if (!known.has(name)) {
			problems.push(
				`${F7_TEST} drives \`${name}\`, which is not a facet-bearing server builder in the tree. Either ` +
					"it was renamed, or it stopped returning facets — in both cases the test is now asserting " +
					"about something other than what it claims.",
			);
		}
	}
	for (const [name, row] of Object.entries(undriven)) {
		if (!known.has(name)) {
			problems.push(
				`F7_UNDRIVEN names \`${name}\` (${row.file}), which no longer returns facets. Delete the row in ` +
					"the same commit — a table of exemptions nobody is forced to shrink stops being true.",
			);
		}
		if (driven.has(name)) {
			problems.push(`\`${name}\` is both declared undriven and driven by ${F7_TEST}. It cannot be both.`);
		}
	}
	return problems;
}

// ── the conformance gate ─────────────────────────────────────────────────────────────────────

/**
 * Every way the per-surface conformance can be wrong, in both directions.
 *
 * @param {Surface[]} surfaces
 * @param {Record<string, Record<string, {verdict: string, detail?: string}>>} perSurface
 * @param {typeof FILTER_STANDARD_DEBT} [debt] injectable so `--self-test` drives both directions
 *   over a fixture tree, which does not contain the console's real rows
 * @returns {string[]} one line per problem
 */
/**
 * F1–F6 predicates whose GATE is the list standard's per-surface ledger rather than
 * {@link FILTER_STANDARD_DEBT}. F5 (no count pill, no "N of M") is the same fact as the
 * `count-pill` / `count-prose` rules, which measure every module of every surface's neighbourhood
 * (and more), so gating it twice would demand two declarations of one pill — one of them in a
 * shared table every list lane would then edit (#7482).
 */
const GATED_BY_LIST_STANDARD = new Set(["F5"]);

export function checkConformance(surfaces, perSurface, debt = FILTER_STANDARD_DEBT) {
	/** @type {string[]} */
	const problems = [];
	const known = new Set(surfaces.map((s) => s.symbol));

	for (const s of surfaces) {
		const declared = new Set(debt[s.symbol]?.predicates ?? []);
		for (const [id, v] of Object.entries(perSurface[s.symbol] ?? {})) {
			if (v.verdict !== "FAIL" || declared.has(id) || GATED_BY_LIST_STANDARD.has(id)) continue;
			problems.push(
				`${s.file}: \`${s.symbol}\` fails ${id} — ${v.detail} Fix the surface, or add ${id} to ` +
					"`FILTER_STANDARD_DEBT` with an owner and the reason it stays. A filter surface that " +
					"does not do what lib/query/README.md says is a second answer to a question the " +
					"console already settled.",
			);
		}
	}
	for (const [symbol, row] of Object.entries(debt)) {
		if (!known.has(symbol)) {
			problems.push(
				`FILTER_STANDARD_DEBT names \`${symbol}\`, which is not a filter surface in this tree. ` +
					"Either it was renamed, or the surface is gone — delete the row in the same commit, " +
					"because a declared finding whose subject no longer exists suppresses nothing and " +
					"proves nothing.",
			);
			continue;
		}
		for (const id of row.predicates) {
			if (GATED_BY_LIST_STANDARD.has(id)) {
				problems.push(
					`FILTER_STANDARD_DEBT declares \`${symbol}\` ${id}, which is gated by the list standard's ledger ` +
						`(${LIST_LEDGER_DIR}/), not here. Declare the count sites there.`,
				);
				continue;
			}
			const v = perSurface[symbol]?.[id];
			if (v === undefined) {
				problems.push(`FILTER_STANDARD_DEBT declares \`${symbol}\` ${id}, which this file does not score.`);
				continue;
			}
			if (v.verdict !== "FAIL") {
				problems.push(
					`FILTER_STANDARD_DEBT still declares \`${symbol}\` ${id}, which now PASSES (${row.owner}). ` +
						"Delete the row: an entry that outlives its finding suppresses the next real regression " +
						"on this surface silently and forever.",
				);
			}
		}
	}
	return problems;
}

// ── the LIST standard: counts and paging (#7481, LST-0 #7482) ────────────────────────────────
//
// lib/query/README.md → "Paging" and "Counts". The maintainer's ruling of 2026-11-24 removed the
// list count pill from everywhere and asked for ONE paging contract, so this half of the file
// measures the opposite of what F5 used to: a count pill on a list is a FAILURE now, and so is
// every paging mode but keyset. The rules are named, not numbered, because RUBRIC.md's F8–F10
// are already the LIVE half of family F (`e2e/audit/filters.spec.ts`) and a static "F8" here would
// be a second predicate under the same name.
//
// THE SUBJECT IS A MODULE, OR A FILTER SURFACE. A finding is a (subject, rule) site count. Module
// subjects are repo-relative paths; a filter surface is `store:<symbol>`, the same unit F1–F6 use.
// The census is WIDER than the filter surfaces on purpose (the epic's F9): a module that renders a
// `<DataTable>`, calls `useKeysetList(`, or hand-rolls an infinite query is a list subject whether
// or not it has a filter bar, so billing transactions, evidence waivers and promotions history —
// lists with no bar — cannot escape by having none.
//
// THE RULES, each with the shape that makes it FAIL:
//
//   count-pill     `<CountPill`, or `count=` on a `<PageToolbar>` / `<SectionHeading>` opening
//                  tag, anywhere under the console roots. Read from the element's OWN opening tag
//                  at brace depth 0, so a `count` prop of a child element passed in `actions={…}`
//                  is not read as the toolbar's. LST-14 (#7496) deleted `CountPill` and both
//                  props, so `tsc` refuses all three today; this rule is what catches one being
//                  ADDED BACK, which a type error cannot (the diff that re-adds the prop compiles).
//   count-prose    "N of M", "Showing …", "N total" — in the list census, the filter surfaces'
//                  neighbourhoods and the DataTable shell. Not tree-wide: "Step {n} of {total}"
//                  in a wizard is not a list count, and the census is where a list is.
//   page-slice     `.slice(` page arithmetic in a client module: arguments that multiply by a
//                  page-ish identifier, or name a page size.
//   render-window  `.slice(0, x)` where `x` is a `useState` binding of the same module — a "Show
//                  more" that grows a window over rows that were all fetched.
//   page-url       a `pageFromUrl(` call — `?page=` is retired, and LST-14 deleted the helper;
//                  a call means it came back.
//   grown-limit    `limit + …` in a client module — a "Show more" that re-reads a bigger window.
//   client-table   a `<DataTable` in CLIENT mode (no `keyset=`). DataTable used to page a
//                  client-mode table by default (20 rows), which is how alert deliveries got page
//                  numbers over 50 rows without asking for them. LST-14 deleted that paging: client
//                  mode now renders every row it is given, so a client-mode table over a FETCHED
//                  list is an unpaged list, and needs a `bounded` decision naming its bound.
//   keyset-contract a list that does not page through the contract: a raw `useInfiniteQuery(` or
//                  `useInfiniteScrollSentinel(` outside the primitives; a `.tsx` module that calls
//                  `useKeysetList(` and renders neither `<ListFooter` nor `<DataTable keyset=`
//                  (rows with no way to page two); a filter surface whose neighbourhood never
//                  calls `useKeysetList(`.
//   keyset-builder a `useKeysetList(orpc.<domain>.<proc>` whose procedure module (resolved
//                  through `lib/rpc/router.ts`) calls no `query*Page` builder in
//                  `lib/queries/` that returns `nextCursor` — the server half of the contract.
//
// WHAT IS NOT READ, stated so nobody infers it: an unpaged list rendered as a plain `.map` over a
// fetched array, with no filter store, no DataTable and no paging machinery, carries no
// structural mark of being a list and is not a subject. `.slice` in a SERVER module (a builder
// trimming its `limit + 1` read) is not paging in the browser and is not read. A count passed to a
// component other than the three named is not read (`ProgressRing total=` is not a list count).
//
// THE LEDGER is `apps/console/list-standard/*.json`, ONE FILE PER SURFACE. Each file is:
//
//   { "kind": "bounded", "decided": "…", "decision": "…", "bound": "…", "findings": { subject: { rule: n } } }
//
// `bounded` is an unpaged list whose size the product caps, with the SERVER-SIDE bound named; it
// may excuse only paging rules. It is the ONLY kind. Two more existed while epic #7481 converted
// the console: `debt` (a known finding, owned by the open LST issue that removed it) and `content`
// (a count that was the content — the agent artifact tile, which now renders a plain figure). The
// last debt file was deleted by LST-14 (#7496), the epic's close-out, and both kinds were retired
// with it: a file of either kind now fails, so a new count or a new client page cannot be parked
// against an issue — it is fixed, or it is a bounded list with a named bound.
//
// The per-(subject, rule) sum over every file must EQUAL the measured count, in both directions: a
// new site in a declared module is undeclared, and a fixed one leaves a declaration that now
// overstates — which fails until the number comes down. `bounded` is held under a ceiling
// ({@link LIST_STANDARD_CEILINGS}): growing it past the epic's named set is a reviewed edit here.

/** Every rule the list standard measures. */
export const LIST_RULES = /** @type {const} */ ([
	"count-pill",
	"count-prose",
	"page-slice",
	"render-window",
	"page-url",
	"grown-limit",
	"client-table",
	"keyset-contract",
	"keyset-builder",
]);

/** The rules a `bounded` decision may excuse: the paging ones — never a count, never a builder. */
const BOUNDED_RULES = new Set(["page-slice", "render-window", "client-table", "keyset-contract"]);

/** Where the per-surface ledger lives. */
export const LIST_LEDGER_DIR = "apps/console/list-standard";

/**
 * The ceiling on bounded decisions, counted in FILES. The epic named seven bounded lists (roles, SSO
 * providers, alert policies, alert channels, classification dimensions, the connectors catalog,
 * evidence's per-environment roll-up) plus the agent suggestion carousel measured here. Evidence's
 * roll-up left the set when its posture table moved onto the keyset contract (#7755), and the
 * ceiling came down with it. SSO Group mapping's claim groups and mappings (#8905, #8651 Q9, capped at
 * 200 server-side) took it to eight beside SCIM's connections (#8904). A NINTH is a reviewed line here.
 */
export const LIST_STANDARD_CEILINGS = /** @type {const} */ ({ bounded: 8 });

/** The paging primitives themselves — they implement the machinery the census bans elsewhere. */
const LIST_PRIMITIVES = new Set([
	"apps/console/components/data-table.tsx",
	"apps/console/components/list/list-footer.tsx",
	"apps/console/lib/query/use-keyset-list.ts",
	"apps/console/lib/query/use-infinite-scroll.ts",
]);

/** The modules the list standard IS. A scan that did not read them has not read the console. */
const LIST_ANCHORS = [
	"apps/console/lib/queries/keyset.ts",
	"apps/console/lib/query/use-keyset-list.ts",
	"apps/console/components/list/list-footer.tsx",
];

/** The read router: where `orpc.<domain>` is resolved to its procedure module. */
const READ_ROUTER = "apps/console/lib/rpc/router.ts";

/**
 * The opening tag of every `<Tag` element in `text`, up to its closing `>` at brace depth 0.
 * Quote- and brace-aware, so `onClick={() => a > b}` does not end the tag early.
 *
 * @param {string} text
 * @param {string} tag
 * @returns {{ at: number, source: string, shallow: string }[]} `shallow` is the opening tag with
 *   every `{…}` expression blanked — the props that belong to THIS element, not to a child passed in
 */
export function jsxOpenings(text, tag) {
	/** @type {{ at: number, source: string, shallow: string }[]} */
	const out = [];
	const re = new RegExp(`<${tag}(?=[\\s/>])`, "g");
	let m;
	while ((m = re.exec(text)) !== null) {
		let depth = 0;
		/** @type {string | null} */
		let quote = null;
		let shallow = "";
		let end = text.length;
		for (let i = m.index; i < text.length; i += 1) {
			const c = text[i];
			if (quote !== null) {
				if (c === quote && text[i - 1] !== "\\") quote = null;
				shallow += depth === 0 ? c : " ";
				continue;
			}
			if (c === '"' || c === "'" || c === "`") {
				quote = c;
				shallow += depth === 0 ? c : " ";
				continue;
			}
			if (c === "{") depth += 1;
			if (c === "}") {
				depth -= 1;
				shallow += " ";
				continue;
			}
			shallow += depth === 0 ? c : " ";
			if (c === ">" && depth === 0) {
				end = i + 1;
				break;
			}
		}
		out.push({ at: m.index, source: text.slice(m.index, end), shallow });
	}
	return out;
}

/** Does this opening tag carry `prop=` as its OWN prop (brace depth 0)? */
function hasProp(opening, prop) {
	return new RegExp(`\\s${prop}=`).test(opening.shallow);
}

/** The argument text of every `<callee>(` call, by paren depth, comment-stripped source. */
function callArgs(text, callee) {
	/** @type {string[]} */
	const out = [];
	const re = new RegExp(`${callee.replace(/[.$]/g, "\\$&")}\\(`, "g");
	let m;
	while ((m = re.exec(text)) !== null) {
		let depth = 0;
		for (let i = m.index + m[0].length - 1; i < text.length; i += 1) {
			if (text[i] === "(") depth += 1;
			else if (text[i] === ")") {
				depth -= 1;
				if (depth === 0) {
					out.push(text.slice(m.index + m[0].length, i));
					break;
				}
			}
		}
	}
	return out;
}

/** A client module: a `.tsx` file, or a `.ts` one that declares `"use client"`. */
function isClientModule(file, text) {
	return file.endsWith(".tsx") || /^\s*["']use client["']/m.test(text.slice(0, 400));
}

/**
 * The source with trailing `// …` comments dropped. `stripCommentLines` blanks whole-line and block
 * comments, which is enough for a matcher looking for CODE; the prose matcher reads words, and a
 * trailing comment saying "showing the newest" is not a rendered string.
 */
function withoutTrailingComments(text) {
	return text
		.split("\n")
		.map((line) => {
			const at = line.search(/\s\/\/\s/);
			if (at === -1) return line;
			const before = line.slice(0, at);
			const quotes = (before.match(/["'`]/g) ?? []).length;
			return quotes % 2 === 0 ? before : line;
		})
		.join("\n");
}

/** Page arithmetic in a `.slice(` argument list. */
const PAGE_SLICE = /\*[^,]*\b\w*page\w*\b|\b\w*page\w*\b[^,]*\*|\bpage_?size\b/i;

/**
 * "N of M" / "Showing N…" / "N total" prose, each counted as a site. Shaped to the RENDERED
 * phrase, measured against the console: a JSX `{a} of {b}` (also across `of{" "}` and a line
 * break, which is how DataTable wrote it), "Showing" followed by a number or an interpolation
 * within two words ("Showing the newest ${n}"), and "total" straight after an interpolation on the
 * same line. Not "Showing it again" (sso-manager's DNS help), not a `total={…}` PROP (the runners
 * pager), and not a template `${a} of ${b}` on its own — the console uses that for bulk-action
 * results and selection tallies, which are not list sizes; a list-size one says "Showing" and is
 * caught by that.
 */
const COUNT_PROSE = [
	/\}[ \t]*of(?:\{"\s*"\})?\s*\{/g,
	/\bShowing\s+(?:the\s+)?(?:\w+\s+)?(?:\{|\$\{|\d)/g,
	/\}[ \t]*total\b(?![\w=])/g,
	/\$\{[^}]*\}[ \t]+total\b/g,
];

/**
 * The `query*Page` builders under `lib/queries/` that return the keyset contract — an exported
 * function whose body returns `nextCursor`, or assembles its page through `keysetListPage(`.
 *
 * A type parameter list between the name and the parameters is read too: the runners builder is
 * generic over its row (`queryRunnersPage<Row extends RunnerFacts>(`, #7484), and a matcher that
 * wanted `(` straight after the name reported its procedure as having no keyset builder at all.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {Set<string>}
 */
export function deriveKeysetBuilders(io) {
	/** @type {Set<string>} */
	const names = new Set();
	const dir = "apps/console/lib/queries";
	for (const e of io.listDir(dir)) {
		if (e.dir || !/\.ts$/.test(e.name) || /\.test\.ts$/.test(e.name)) continue;
		const text = stripCommentLines(io.readFile(`${dir}/${e.name}`)).lines.join("\n");
		for (const m of text.matchAll(/export (?:async )?function (query\w+Page)\s*(?:<[^>()]*>)?\s*\(/g)) {
			const body = functionBody(text, m.index, text.length);
			if (/\bnextCursor\b\s*[,:}]/.test(body) || /\bkeysetListPage\s*\(/.test(body)) names.add(m[1]);
		}
	}
	return names;
}

/**
 * The procedure module a read-router domain resolves to, through `lib/rpc/router.ts`'s own map
 * and imports — never by guessing `procedures/<domain>.ts`, which is a convention, not a fact.
 *
 * @param {string} domain
 * @param {Map<string, string>} sources
 * @returns {string | null}
 */
function procedureModuleOf(domain, sources) {
	const router = sources.get(READ_ROUTER);
	if (router === undefined) return null;
	const entry = new RegExp(`\\b${domain}\\s*:\\s*(\\w+)`).exec(router);
	if (entry === null) return null;
	for (const imp of router.matchAll(/import\s+\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
		const named = imp[1].split(",").map((n) => n.trim().split(/\s+as\s+/).at(-1)?.trim());
		if (named.includes(entry[1])) return resolveImport(READ_ROUTER, imp[2], sources);
	}
	return null;
}

/** Words an expression carries that are never a binding to trace. */
const NOT_BINDINGS = new Set(["true", "false", "null", "undefined", "this", "new", "typeof", "void", "await", "as", "satisfies", "in", "of", "function", "return"]);

/**
 * The text of one expression starting at `from`: up to a `,` `;` or newline at its own bracket
 * depth, or the bracket that closes the one it sits in.
 *
 * @param {string} text
 * @param {number} from
 */
function expressionAt(text, from) {
	let depth = 0;
	for (let i = from; i < text.length; i += 1) {
		const c = text[i];
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") {
			if (depth === 0) return text.slice(from, i);
			depth -= 1;
		} else if (depth === 0 && (c === "," || c === ";" || c === "\n")) return text.slice(from, i);
	}
	return text.slice(from);
}

/**
 * WHICH filter stores one `useKeysetList(orpc.<d>.<p>, filter)` call serves (#7744), by structure:
 * the bindings its `filter` argument is built from, followed back through their `const`/`let`
 * declarations, and the store hooks that closure names. Each declaration is looked up in the
 * top-level function holding the call, or at module level — never in a sibling function, which is
 * the whole point: `components/alerts/alerts-filters.ts` holds three view hooks over three stores,
 * each with its own `const query`, and a module-wide lookup would hand one store's walk to all
 * three (#7533's second weakness, which LST-7 had to work around by moving the hook out).
 *
 * Returns the empty list when the argument reaches no store at all (a `query` prop, a module
 * constant); the caller decides what an untraced call may be credited to.
 *
 * @param {string} text comment-stripped module
 * @param {number} at index of the `useKeysetList` token
 * @param {string[]} named the store symbols this module names
 * @returns {string[]}
 */
function keysetServes(text, at, named) {
	const open = text.indexOf("(", at);
	const comma = (() => {
		let depth = 0;
		for (let i = open + 1; i < text.length; i += 1) {
			const c = text[i];
			if (c === "(" || c === "[" || c === "{") depth += 1;
			else if (c === ")" || c === "]" || c === "}") {
				if (depth === 0) return -1;
				depth -= 1;
			} else if (c === "," && depth === 0) return i;
		}
		return -1;
	})();
	if (comma === -1 || named.length === 0) return [];
	// The scope: the top-level `{…}` block holding the call, plus whatever sits at depth 0.
	const depthAt = new Int32Array(text.length);
	let depth = 0;
	let blockStart = 0;
	let blockEnd = text.length;
	for (let i = 0; i < text.length; i += 1) {
		const c = text[i];
		if (c === "{") {
			if (depth === 0 && i < at) blockStart = i;
			depth += 1;
		} else if (c === "}") {
			depth -= 1;
			if (depth === 0 && i > at && blockEnd === text.length && blockStart <= at) blockEnd = i;
		}
		depthAt[i] = depth;
	}
	if (depthAt[at] === 0) blockEnd = blockStart;
	/** @param {number} i */
	const inScope = (i) => depthAt[i] === 0 || (i > blockStart && i < blockEnd);
	/** @param {string} expr */
	const roots = (expr) => [...expr.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)].map((r) => r[0]).filter((r) => !NOT_BINDINGS.has(r));

	/** @type {Set<string>} */
	const served = new Set();
	/** @type {Set<string>} */
	const seen = new Set();
	const queue = roots(expressionAt(text, comma + 1));
	while (queue.length > 0) {
		const id = queue.shift() ?? "";
		if (seen.has(id)) continue;
		seen.add(id);
		if (named.includes(id)) served.add(id);
		const name = id.replace(/\$/g, "\\$");
		const decl = new RegExp(`\\b(?:const|let|var)\\s+(?:${name}\\b|[{\\[][^=;]*?(?<![\\w$])${name}\\b[^=;]*?[}\\]])\\s*(?::[^=;]*)?=(?![=>])`, "g");
		for (const d of text.matchAll(decl)) {
			if (!inScope(d.index)) continue;
			const rhs = expressionAt(text, d.index + d[0].length);
			for (const sym of named) if (new RegExp(`\\b${sym}\\b`).test(rhs)) served.add(sym);
			queue.push(...roots(rhs));
		}
	}
	return [...served].sort();
}

/**
 * Every list-standard finding in the tree, as site counts per (subject, rule).
 *
 * @param {Map<string, string>} sources comment-stripped console modules
 * @param {Surface[]} surfaces the filter surfaces (their neighbourhoods are subjects too)
 * @param {Set<string>} keysetBuilders
 * @returns {{ findings: Map<string, Map<string, number>>, census: string[] }}
 */
export function measureListStandard(sources, surfaces, keysetBuilders) {
	/** @type {Map<string, Map<string, number>>} */
	const findings = new Map();
	/** @param {string} subject @param {string} rule @param {number} [n] */
	const add = (subject, rule, n = 1) => {
		if (n <= 0) return;
		const row = findings.get(subject) ?? new Map();
		row.set(rule, (row.get(rule) ?? 0) + n);
		findings.set(subject, row);
	};

	/** @type {Set<string>} the list census: modules with list machinery */
	const census = new Set();
	for (const [file, text] of sources) {
		if (LIST_PRIMITIVES.has(file)) continue;
		const client = isClientModule(file, text);

		// count-pill — tree-wide.
		add(file, "count-pill", jsxOpenings(text, "CountPill").length);
		for (const tag of ["PageToolbar", "SectionHeading"]) {
			add(file, "count-pill", jsxOpenings(text, tag).filter((o) => hasProp(o, "count")).length);
		}

		// page-url — tree-wide, the call and never the definition.
		add(file, "page-url", [...text.matchAll(/(?<!function\s)\bpageFromUrl\s*\(/g)].length);

		// client-table — every DataTable not in server mode.
		const tables = jsxOpenings(text, "DataTable");
		add(file, "client-table", tables.filter((o) => !hasProp(o, "keyset")).length);

		const rawInfinite = client ? [...text.matchAll(/\b(?:useInfiniteQuery|useInfiniteScrollSentinel)\s*(?:<[^>()]*>)?\s*\(/g)].length : 0;
		const callsKeyset = /\buseKeysetList\s*\(/.test(text);
		if (tables.length > 0 || callsKeyset || rawInfinite > 0) census.add(file);

		if (client) {
			// page-slice and render-window — the browser paging the rows it already holds.
			const stateVars = new Set([...text.matchAll(/const\s+\[\s*(\w+)\s*,\s*set\w*\s*\]\s*=\s*useState\b/g)].map((s) => s[1]));
			for (const args of callArgs(text, ".slice")) {
				const window = /^\s*0\s*,\s*([A-Za-z_$][\w$]*)\s*$/.exec(args);
				if (window !== null && stateVars.has(window[1])) add(file, "render-window");
				else if (PAGE_SLICE.test(args)) add(file, "page-slice");
			}
			// grown-limit — a read whose window grows in client state.
			add(file, "grown-limit", [...text.matchAll(/\blimit\s*\+\s*[\w(]/g)].length);
			// keyset-contract (i) — hand-rolled infinite machinery.
			add(file, "keyset-contract", rawInfinite);
		}

		// keyset-contract (ii) — a rendering module that pages with no footer.
		if (callsKeyset && file.endsWith(".tsx")) {
			const footed = /<ListFooter[\s/>]/.test(text) || tables.some((o) => hasProp(o, "keyset"));
			if (!footed) add(file, "keyset-contract");
		}

		// keyset-builder — the procedure behind every `useKeysetList(orpc.<domain>.<proc>`.
		for (const m of text.matchAll(/\buseKeysetList\s*\(\s*orpc\.(\w+)\.\w+/g)) {
			const proc = procedureModuleOf(m[1], sources);
			const body = proc === null ? "" : (sources.get(proc) ?? "");
			if (![...keysetBuilders].some((b) => new RegExp(`\\b${b}\\s*\\(`).test(body))) add(file, "keyset-builder");
		}
	}

	// A module with a paging finding is a list whatever else it lacks (an unfiltered waivers table
	// paging with `.slice`), so its prose is read too.
	for (const [subject, rules] of findings) {
		if (["page-slice", "render-window", "page-url", "grown-limit"].some((r) => rules.has(r))) census.add(subject);
	}

	// keyset-contract (iii) — a filter surface that never pages through the contract.
	/** @type {Set<string>} */
	//
	// A call counts for the store it SERVES (#7744), not for every store whose neighbourhood holds
	// the module: `keysetServes` traces the call's filter argument back to the store hooks it is
	// built from. An untraced call (a `query` prop, a constant) is credited only where that is
	// unambiguous — the one store its module names, or, in a module naming none (a hop), the one
	// surface whose neighbourhood holds it. Anything else credits nobody: the closed direction.
	const symbols = surfaces.map((s) => s.symbol);
	/** @type {Map<string, number>} how many neighbourhoods hold each module */
	const hoods = new Map();
	for (const s of surfaces) for (const f of new Set([s.file, ...s.consumers])) hoods.set(f, (hoods.get(f) ?? 0) + 1);
	/** @param {string} file @param {string} symbol whether a `useKeysetList` in `file` serves `symbol` */
	const pagesFor = (file, symbol) => {
		const text = sources.get(file) ?? "";
		const named = symbols.filter((sym) => new RegExp(`\\b${sym}\\b`).test(text));
		for (const call of text.matchAll(/\buseKeysetList\s*\(/g)) {
			const traced = keysetServes(text, call.index, named);
			if (traced.length > 0 ? traced.includes(symbol) : named.length === 1 ? named[0] === symbol : named.length === 0 && hoods.get(file) === 1) return true;
		}
		return false;
	};
	const proseScope = new Set([...census, "apps/console/components/data-table.tsx"]);
	for (const s of surfaces) {
		const hood = [s.file, ...s.consumers];
		for (const f of hood) proseScope.add(f);
		if (!hood.some((f) => pagesFor(f, s.symbol))) add(`store:${s.symbol}`, "keyset-contract");
	}

	// count-prose — the census, the surfaces' neighbourhoods, and the table shell.
	for (const file of proseScope) {
		const text = withoutTrailingComments(sources.get(file) ?? "");
		add(file, "count-prose", COUNT_PROSE.reduce((n, re) => n + [...text.matchAll(re)].length, 0));
	}

	return { findings, census: [...census].sort() };
}

/**
 * Reads the per-surface ledger. A file that does not parse, or whose shape is wrong, is a problem
 * named by its path — never skipped: a skipped ledger file is a set of findings nobody declared,
 * reported as if they had been.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @returns {{ entries: { file: string, kind: string, findings: Record<string, Record<string, number>> }[], problems: string[] }}
 */
export function readListLedger(io) {
	/** @type {{ file: string, kind: string, findings: Record<string, Record<string, number>> }[]} */
	const entries = [];
	/** @type {string[]} */
	const problems = [];
	for (const e of io.listDir(LIST_LEDGER_DIR).sort((a, b) => a.name.localeCompare(b.name))) {
		const file = `${LIST_LEDGER_DIR}/${e.name}`;
		if (e.dir) {
			problems.push(`${file}: a directory in the list-standard ledger. One JSON file per surface, flat.`);
			continue;
		}
		if (e.name === "README.md") continue;
		if (!/^[a-z0-9-]+\.json$/.test(e.name)) {
			problems.push(`${file}: ledger files are \`<surface-slug>.json\` (lower-case, hyphens).`);
			continue;
		}
		/** @type {unknown} */
		let row;
		try {
			row = JSON.parse(io.readFile(file));
		} catch (err) {
			problems.push(`${file}: does not parse as JSON (${err instanceof Error ? err.message : String(err)}).`);
			continue;
		}
		if (row === null || typeof row !== "object" || Array.isArray(row)) {
			problems.push(`${file}: a ledger entry is a JSON object.`);
			continue;
		}
		const { kind, findings } = /** @type {Record<string, unknown>} */ (row);
		const text = (k) => {
			const v = /** @type {Record<string, unknown>} */ (row)[k];
			return typeof v === "string" && v.trim() !== "";
		};
		if (kind === "bounded") {
			for (const k of ["decided", "decision", "bound"]) if (!text(k)) problems.push(`${file}: a bounded decision needs \`${k}\`.`);
		} else if (kind === "debt" || kind === "content") {
			problems.push(
				`${file}: \`${kind}\` was retired when epic #7481 closed with LST-14 (#7496). Fix the finding — a list ` +
					"count is deleted, a client page is a keyset page — or, for an unpaged list the product caps, record a " +
					"`bounded` decision naming the server-side bound.",
			);
			continue;
		} else {
			problems.push(`${file}: \`kind\` is \`bounded\`, not \`${String(kind)}\`.`);
			continue;
		}
		if (findings === null || typeof findings !== "object" || Array.isArray(findings) || Object.keys(findings).length === 0) {
			problems.push(`${file}: \`findings\` is a non-empty object, subject → { rule: sites }.`);
			continue;
		}
		/** @type {Record<string, Record<string, number>>} */
		const clean = {};
		for (const [subject, rules] of Object.entries(findings)) {
			if (rules === null || typeof rules !== "object" || Array.isArray(rules)) {
				problems.push(`${file}: \`${subject}\` maps to { rule: sites }.`);
				continue;
			}
			clean[subject] = {};
			for (const [rule, n] of Object.entries(rules)) {
				if (!LIST_RULES.some((r) => r === rule)) {
					problems.push(`${file}: \`${subject}\` declares \`${rule}\`, which is not a list-standard rule (${LIST_RULES.join(", ")}).`);
					continue;
				}
				if (!Number.isInteger(n) || n < 1) {
					problems.push(`${file}: \`${subject}\` ${rule} is a site count, a positive integer — not \`${String(n)}\`.`);
					continue;
				}
				if (!BOUNDED_RULES.has(rule)) {
					problems.push(`${file}: a \`bounded\` decision cannot excuse \`${rule}\` (it may excuse ${[...BOUNDED_RULES].join(", ")}). Fix the finding.`);
					continue;
				}
				clean[subject][rule] = n;
			}
		}
		entries.push({ file, kind: String(kind), findings: clean });
	}
	return { entries, problems };
}

/**
 * The list-standard gate: every measured site declared, every declaration measured, in both
 * directions, and the decision kinds under their ceilings.
 *
 * @param {Map<string, Map<string, number>>} findings
 * @param {ReturnType<typeof readListLedger>["entries"]} entries
 * @param {Set<string>} subjects every subject that exists (modules read, `store:` surfaces)
 * @param {{ bounded: number }} [ceilings]
 * @returns {string[]}
 */
export function checkListStandard(findings, entries, subjects, ceilings = LIST_STANDARD_CEILINGS) {
	/** @type {string[]} */
	const problems = [];
	/** @type {Map<string, {n: number, files: string[]}>} */
	const declared = new Map();
	for (const e of entries) {
		for (const [subject, rules] of Object.entries(e.findings)) {
			if (!subjects.has(subject)) {
				problems.push(
					`${e.file}: declares \`${subject}\`, which is not a module or filter surface in this tree. It was renamed or ` +
						"deleted — move or delete the declaration in the same commit; one whose subject is gone proves nothing.",
				);
				continue;
			}
			for (const [rule, n] of Object.entries(rules)) {
				const key = `${subject}\u0000${rule}`;
				const d = declared.get(key) ?? { n: 0, files: [] };
				d.n += n;
				d.files.push(e.file);
				declared.set(key, d);
			}
		}
	}
	for (const [subject, rules] of findings) {
		for (const [rule, n] of rules) {
			const d = declared.get(`${subject}\u0000${rule}`);
			if (d === undefined) {
				problems.push(
					`${subject}: ${n} \`${rule}\` site(s) that no file under ${LIST_LEDGER_DIR}/ declares. ${LIST_RULE_ADVICE[rule]} ` +
						"(lib/query/README.md → \"Paging\" / \"Counts\").",
				);
			} else if (d.n < n) {
				problems.push(
					`${subject}: ${n} \`${rule}\` site(s), but ${d.files.join(", ")} declare(s) ${d.n}. A NEW site in a declared ` +
						`module is still a new site. ${LIST_RULE_ADVICE[rule]}`,
				);
			}
		}
	}
	for (const [key, d] of declared) {
		const [subject, rule] = key.split("\u0000");
		if (!subjects.has(subject)) continue;
		const n = findings.get(subject)?.get(rule) ?? 0;
		if (n < d.n) {
			problems.push(
				`${d.files.join(", ")}: declare(s) ${d.n} \`${rule}\` site(s) in \`${subject}\`, and ${n} remain. Lower the number ` +
					"(or delete the file) in this commit — a declaration that outlives its finding silently excuses the next one.",
			);
		}
	}
	const bounded = entries.filter((e) => e.kind === "bounded").length;
	if (bounded > ceilings.bounded) {
		problems.push(
			`${bounded} \`bounded\` ledger file(s), above the ceiling of ${ceilings.bounded} in \`LIST_STANDARD_CEILINGS\`. ` +
				"Raising it is a reviewed line in scripts/check-filter-standard.mjs, not a new file.",
		);
	}
	return problems;
}

/** What to do about each rule, said once and appended to its finding. */
const LIST_RULE_ADVICE = {
	"count-pill": "The console carries no list counts: drop the pill (a number that IS the content renders as plain content, e.g. `CountFigure`).",
	"count-prose": 'No "N of M", "Showing …" or "N total" around a list — totals exist only as facet option counts.',
	"page-slice": "The browser must not page rows it fetched: read a page from a keyset builder (`useKeysetList`).",
	"render-window": 'A "Show more" window over fetched rows is a client page: page from the server (`useKeysetList` + `ListFooter`).',
	"page-url": "`?page=` is retired: the cursor is the infinite query's pageParam, never in the URL.",
	"grown-limit": "Re-reading a bigger window is not paging: walk the keyset cursor (`useKeysetList`).",
	"client-table": "Render the list through `<DataTable keyset={useKeysetList(…)}>` (server mode).",
	"keyset-contract": "Page through `useKeysetList` + `ListFooter` (or `<DataTable keyset=…>`), or record a `bounded` decision naming the server-side bound.",
	"keyset-builder": "The procedure must read through a `query*Page` builder in lib/queries/ that returns `nextCursor` (lib/queries/keyset.ts).",
};

// ── hand-rolled URL filters: the store's job, done outside it ────────────────────────────────
//
// WHY THIS EXISTS. Every rule above starts from something the standard's own machinery leaves
// behind — a `createFilterStore` call, a `<DataTable>`, a `useKeysetList(` — so a page that skips
// ALL of it is invisible to them. Settings › Classification did exactly that until 2026-12-26: it
// mirrored `?search=` into a `useState` by hand, wrote it back with `history.replaceState`, and
// read its rail unpaged, and this file reported every surface conforming because it was not one.
// The audit that found it had to read the page.
//
// THE RULE (`url-filter`). A CLIENT module under the console roots is a hand-rolled URL filter
// when ALL THREE hold, each a structural fact about its own text:
//
//   (1) it READS the address bar's params — a `useSearchParams(` call;
//   (2) it WRITES the address bar — `history.replaceState(` / `history.pushState(`, or
//       `router.replace(` / `router.push(`;
//   (3) it handles a FILTER-LIKE param itself — either
//         (a) a param accessor (`.get` `.getAll` `.has` `.set` `.append` `.delete`) on a binding of
//             `useSearchParams()` / `new URLSearchParams(…)` (or on any `.searchParams`), whose
//             argument is a filter-like name ({@link URL_FILTER_PARAMS}): a string literal, or an
//             identifier the module binds to one (`const SEARCH_PARAM = "search"`); or
//         (b) a call to a page-local filter codec — a function named `<x>Filter(s)FromUrl`,
//             `<x>Filter(s)Patch`, `<x>Filter(s)ToUrl` (`agentFiltersFromUrl`, `agentFiltersPatch`):
//             the same job moved one file away.
//
// It FAILS on Classification as it was (`searchParams.get(SEARCH_PARAM)` with
// `const SEARCH_PARAM = "search"`, plus `history.replaceState`) and on Settings › Connected agents
// (`agentFiltersFromUrl(searchParams)` + `replaceState(… agentFiltersPatch(next))`).
//
// THE BOUNDARY, stated both ways so nobody infers it.
//   * NOT read: the selected row and the time window. `?selected=` and `?range=` are VIEW state
//     with their own sanctioned codec (`lib/query/view-url-params.ts`: `selectionFromUrl`,
//     `selectionPatch`, `rangeFromUrl`, `rangePatch`), so a master/detail page that writes only its
//     selection with `history.replaceState` — Roles, Classification after the fix — is correct and
//     passes. `tab`, `step`, `org`, `next`, `code` and other navigation params are not filters and
//     are not in the name set.
//   * NOT read: the sanctioned implementation itself ({@link URL_FILTER_SANCTIONED}) — the hook and
//     the codecs ARE the place this is supposed to happen — and clause (3a) is not read in a module
//     that calls `useFilterUrlSync(`: its filters are the store's, and a legacy param it reads to
//     keep an old link working (`?type=cloud` on Connectors) is `retiredParams` territory. Clause
//     (3b), a page-local filter codec, is read everywhere.
//   * NOT read: a server component. An RSC that parses `searchParams` to prefetch is the URL→RSC
//     variant the README blesses, and it writes nothing.
//   * The name set is a closed list of the filter params the console's own stores write. A page
//     filtering under a name outside it (`?colour=`) passes (3a) unless it routes through a
//     `…FiltersFromUrl` codec. Over-reporting would be one line of review; this boundary is the
//     price of not flagging every `searchParams.get("next")` in a sign-in flow.
//   * A finding is ONE per module, not per site: the subject is "this page owns its URL by hand",
//     and the fix (a filter store) removes every site at once.
//
// THE DEBT is {@link URL_FILTER_DEBT}: a module that cannot be fixed in place yet, each row with an
// OPEN issue, a date and the mechanism. Checked in both directions like `FILTER_STANDARD_DEBT`: a
// row whose module no longer exists, or no longer hand-rolls, fails — deleting the row is what
// proves the fix.

/**
 * Filter-like URL param names: the free text, the sort, and the plural facet keys the console's own
 * filter stores write. Singular nouns are left out on purpose — `?provider=` (the sign-in form's SSO
 * hint), `?type=`, `?project=`, `?state=` (an OAuth callback) name ONE thing a flow was handed, not a
 * filter over a list — with `status` the one singular kept, because no flow uses it otherwise.
 */
export const URL_FILTER_PARAMS = new Set([
	"search", "q", "query", "filter", "filters", "sort", "order", "dir", "status",
	"statuses", "states", "kinds", "types", "stages", "providers", "clouds", "categories",
	"severities", "outcomes", "actors", "projects", "groups", "roles", "teams", "effects",
]);

/** The modules that ARE the URL half of the filter standard — where reading/writing filter params belongs. */
const URL_FILTER_SANCTIONED = new Set([
	"apps/console/hooks/use-filter-url-sync.ts",
	"apps/console/lib/query/filter-url-codec.ts",
	"apps/console/lib/query/view-url-params.ts",
]);

/**
 * Modules that hand-roll their URL filters and are KNOWN to, each until an open issue removes it.
 * Fixing (or deleting) the module deletes its row in the same commit.
 *
 * @type {Record<string, {owner: string, decided: string, why: string}>}
 */
export const URL_FILTER_DEBT = {};

/** A URL write: history in place, or the router. */
const URL_WRITE = /\b(?:history\s*\.\s*(?:replaceState|pushState)|router\s*\.\s*(?:replace|push))\s*\(/;

/** A page-local filter codec call — the hand-rolled job moved one file away. */
const FILTER_CODEC_CALL = /\b[a-z]\w*Filters?(?:FromUrl|Patch|ToUrl|ToParams|FromParams)\s*\(/;

/** A param accessor call: its receiver, then a literal or identifier argument. */
const PARAM_ACCESS =
	/([A-Za-z_$][\w$]*|\.searchParams)\s*\.\s*(?:get|getAll|has|set|append|delete)\s*\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([A-Za-z_$][\w$]*))\s*[,)]/g;

/**
 * Whether one module hand-rolls its URL filters — see the section header for the three clauses and
 * the boundary.
 *
 * @param {string} file repo-relative
 * @param {string} text comment-stripped
 * @returns {boolean}
 */
export function handRollsUrlFilters(file, text) {
	if (URL_FILTER_SANCTIONED.has(file) || !isClientModule(file, text)) return false;
	if (!/\buseSearchParams\s*\(/.test(text) || !URL_WRITE.test(text)) return false;
	if (FILTER_CODEC_CALL.test(text)) return true;
	// A module on the standard owns its filter params through the hook; a legacy param it reads to
	// keep an old link working is the hook's `retiredParams` business, not a second filter language.
	if (/\buseFilterUrlSync\s*\(/.test(text)) return false;
	// The bindings a param accessor may be called on: `useSearchParams()` and `new URLSearchParams(…)`.
	const receivers = new Set(
		[...text.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:useSearchParams\s*\(|new\s+URLSearchParams\s*\()/g)].map((m) => m[1]),
	);
	// Identifiers the module binds to a string literal: `const SEARCH_PARAM = "search"`.
	/** @type {Map<string, string>} */
	const literals = new Map();
	for (const m of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/g)) literals.set(m[1], m[2] ?? m[3] ?? "");
	for (const m of text.matchAll(PARAM_ACCESS)) {
		if (m[1] !== ".searchParams" && !receivers.has(m[1])) continue;
		const name = m[2] ?? m[3] ?? (m[4] !== undefined ? literals.get(m[4]) : undefined);
		if (name !== undefined && URL_FILTER_PARAMS.has(name)) return true;
	}
	return false;
}

/**
 * Every console module that hand-rolls its URL filters.
 *
 * @param {Map<string, string>} sources comment-stripped
 * @returns {string[]} repo-relative, sorted
 */
export function measureUrlFilters(sources) {
	return [...sources].filter(([file, text]) => handRollsUrlFilters(file, text)).map(([file]) => file).sort();
}

/**
 * The `url-filter` gate: every finding declared in the debt, every debt row still a finding, both ways.
 *
 * @param {string[]} findings modules {@link measureUrlFilters} returned
 * @param {Set<string>} modules every module the scan read
 * @param {typeof URL_FILTER_DEBT} [debt] injectable so `--self-test` drives both directions
 * @returns {string[]}
 */
export function checkUrlFilters(findings, modules, debt = URL_FILTER_DEBT) {
	/** @type {string[]} */
	const problems = [];
	for (const file of findings) {
		if (debt[file] !== undefined) continue;
		problems.push(
			`${file}: hand-rolls filter params in the URL (\`useSearchParams\` + a URL write + a filter-like param it ` +
				"reads or writes itself). Put the filters in a `createFilterStore` store and mirror them with " +
				"`useFilterUrlSync` (lib/query/README.md → \"Server-side filters\"); a selected row is `selectionPatch`, " +
				"not a filter. Rule `url-filter`.",
		);
	}
	const found = new Set(findings);
	for (const [file, row] of Object.entries(debt)) {
		if (!modules.has(file)) {
			problems.push(
				`URL_FILTER_DEBT names \`${file}\`, which is not a console module in this tree (${row.owner}). It was deleted ` +
					"or moved — delete or move the row in the same commit.",
			);
		} else if (!found.has(file)) {
			problems.push(
				`URL_FILTER_DEBT still declares \`${file}\`, which no longer hand-rolls its URL filters (${row.owner}). ` +
					"Delete the row: an entry that outlives its finding silently excuses the next one.",
			);
		}
	}
	return problems;
}

// ── the scan ─────────────────────────────────────────────────────────────────────────────────

/**
 * Everything derived from one tree, plus every reason it should not be believed.
 *
 * @param {ReturnType<typeof fsIo>} io
 * @param {typeof F7_UNDRIVEN} [undriven] injectable so `--self-test` drives the whole pipeline
 *   over a fixture tree, which does not hold the console's two real exemptions
 */
export function scan(io, undriven = F7_UNDRIVEN, debt = FILTER_STANDARD_DEBT, floors = FLOORS, ceilings = LIST_STANDARD_CEILINGS) {
	const { sources, census, unterminated } = readConsole(io);

	/** @type {string[]} */
	const problems = [];

	// VACUITY, first. "Found nothing" and "read nothing" must never share an exit code.
	const total = census.reduce((n, [, c]) => n + c, 0);
	if (total === 0) problems.push("the console scan read ZERO modules — a broken root, not a console with no code.");
	for (const [root, n] of census) {
		if (n === 0) problems.push(`no modules under \`${root}\` — that root has moved or been renamed, and every predicate over it is now unmeasurable.`);
	}
	for (const anchor of [...ANCHORS, ...LIST_ANCHORS]) {
		if (!sources.has(anchor)) {
			problems.push(
				`\`${anchor}\` was not read. It is one of the modules the filter standard IS, so a scan that ` +
					"misses it has not read the console — whatever the file counts say.",
			);
		}
	}
	for (const file of unterminated) {
		problems.push(`${file}: a block comment is still open at EOF, so everything after the opener was blanked and this module's wiring was NOT read.`);
	}

	const surfaces = problems.length > 0 ? [] : deriveSurfaces(sources);
	if (problems.length === 0 && surfaces.length === 0) {
		problems.push(
			`no filter surfaces found under \`${STORE_DIR}\`. RUBRIC.md's family F is N/A for a page with no ` +
				"store, so an empty subject set scores the whole family `null` while looking exactly like a " +
				"clean board — which is the report this unit exists to stop producing.",
		);
	}
	for (const s of surfaces) {
		if (s.consumers.length === 0) {
			problems.push(
				`${s.file}: \`${s.symbol}\` is exported and nothing outside its own module names it. A filter ` +
					"store nobody reads is dead state, and it would otherwise score N/A on everything and vanish.",
			);
		}
	}

	const barPrimitives = problems.length > 0 ? new Set() : deriveBarPrimitives(io);
	if (problems.length === 0 && barPrimitives.size === 0) {
		problems.push(
			`no filter primitives found under \`${UI_DIR}\`. F4 asks whether a bar is built from them; with an ` +
				"empty vocabulary every bar fails, which is a verdict about this scan and not about any page.",
		);
	}

	const read = problems.length > 0 ? { builders: [], problems: [] } : readBuilders(io);
	const builders = read.builders;
	problems.push(...read.problems);
	if (problems.length === 0 && builders.length === 0) {
		problems.push(
			`no facet-bearing server builder found under ${BUILDER_DIRS.join(" or ")}. F7's subject set is empty, ` +
				"so the predicate cannot fail — and a predicate that cannot fail is the `—` this unit replaces.",
		);
	}
	// `deriveDrivenBuilders` RAISES on a missing or shapeless F7 test, and it is called even when
	// the scan already has problems: "the instrument is gone" must not be reportable as one more
	// line in a list nobody reads to the end.
	const driven = deriveDrivenBuilders(io);
	problems.push(...checkF7Subject(builders, driven, undriven));

	/** @type {Record<string, Record<string, {verdict: string, detail?: string}>>} */
	const perSurface = {};
	for (const s of surfaces) perSurface[s.symbol] = scoreSurface(s, sources, barPrimitives);

	// The per-surface GATE, and the floors under the census it is computed from. The floors come
	// FIRST because they are the question the gate cannot answer about itself: with every finding
	// fixed by deleting its surface, `checkConformance` is silent and correct.
	if (problems.length === 0) {
		for (const [what, got, floor] of /** @type {[string, number, number][]} */ ([
			["filter surface(s)", surfaces.length, floors.surfaces],
			["facet-bearing server builder(s)", builders.length, floors.builders],
			[`builder(s) driven by ${F7_TEST}`, driven.size, floors.driven],
		])) {
			if (got < floor) {
				problems.push(
					`the scan found ${got} ${what}, below this file's floor of ${floor}. Either a console list ` +
						"page went away — in which case lower the number in `FLOORS`, in this diff, where a " +
						"reviewer sees it — or the derivation stopped reaching them. A per-surface gate is " +
						"greenest when its subject set is empty, which is why the count is held from below.",
				);
			}
		}
		problems.push(...checkConformance(surfaces, perSurface, debt));
	}

	// The LIST standard (#7482): counts and paging, measured over every module and every surface,
	// gated by the per-surface ledger. Measured even when the scan already has problems, so a broken
	// derivation elsewhere does not hide a new pill; gated only on a clean read, like the rest.
	const keysetBuilders = problems.length > 0 ? new Set() : deriveKeysetBuilders(io);
	const list = measureListStandard(sources, surfaces, keysetBuilders);
	const ledger = readListLedger(io);
	problems.push(...ledger.problems);
	if (problems.length === 0) {
		const subjects = new Set([...sources.keys(), ...surfaces.map((s) => `store:${s.symbol}`)]);
		problems.push(...checkListStandard(list.findings, ledger.entries, subjects, ceilings));
	}

	// The params each surface writes — the live F8–F10 pass's subject detail. A surface whose URL
	// sync EXISTS and cannot be followed is a broken read and is reported; one with no URL sync at
	// all is F2's finding, already scored, and simply carries no params.
	/** @type {Record<string, ReturnType<typeof deriveUrlParams>>} */
	const urlParams = {};
	for (const s of surfaces) {
		const derived = deriveUrlParams(s, sources);
		if (derived.problem !== undefined) problems.push(derived.problem);
		urlParams[s.symbol] = derived;
	}

	return { sources, census, surfaces, builders, driven, barPrimitives, perSurface, urlParams, list, ledger, keysetBuilders, problems };
}

// ── the route join ───────────────────────────────────────────────────────────────────────────

/**
 * Family F's verdicts, per route.
 *
 * A route OWNS a surface when its page closure reaches both the surface's store module and at
 * least one module that names the surface's symbol — `ownedSurfaces()`, which reads the NAMERS and
 * not the hop-widened neighbourhood (#5066). Both halves are needed and the second is what
 * makes the join usable: seven settings surfaces share one store module, so the module alone
 * would hand all seven to every settings route.
 *
 * A route owning no surface is N/A `not-a-list-page` — RUBRIC.md's one declared reason for this
 * family, and structural exactly as it requires.
 *
 * F7 joins the route's own closure to the builder sets: a DRIVEN builder is a PASS (the test that
 * drives it is green, or the tree this ran on does not ship), an UNDRIVEN one is NOT MEASURED,
 * and a list page whose closure reaches no facet-bearing builder at all is a FAIL — it filters
 * server-side with no facet pass to be unfiltered.
 *
 * @param {ReturnType<typeof scan>} scanned
 * @param {Map<string, Set<string>>} pageClosures route → repo-relative files
 * @param {string[]} routeOrder
 * @returns {{route: string, predicate: string, verdict: "PASS"|"FAIL"|"N/A"|"NOT MEASURED", reason?: string, detail?: string}[]}
 */
export function scoreRoutes(scanned, pageClosures, routeOrder) {
	/** @type {{route: string, predicate: string, verdict: "PASS"|"FAIL"|"N/A"|"NOT MEASURED", reason?: string, detail?: string}[]} */
	const verdicts = [];

	for (const route of routeOrder) {
		const closure = pageClosures.get(route) ?? new Set();
		const owned = ownedSurfaces(scanned.surfaces, closure);

		if (owned.length === 0) {
			for (const id of PREDICATES) verdicts.push({ route, predicate: id, verdict: "N/A", reason: "not-a-list-page" });
			continue;
		}

		// F1–F6: the conjunction over the route's surfaces. A page carrying two list surfaces is
		// as good as its worst one — a filter bar that is not linkable is not excused by a sibling
		// on the same page that is.
		for (const id of PREDICATES.filter((p) => p !== "F7")) {
			const failures = owned
				.map((s) => ({ symbol: s.symbol, ...scanned.perSurface[s.symbol][id] }))
				.filter((v) => v.verdict === "FAIL");
			if (failures.length === 0) {
				verdicts.push({ route, predicate: id, verdict: "PASS" });
				continue;
			}
			verdicts.push({
				route,
				predicate: id,
				verdict: "FAIL",
				detail: failures.map((f) => `${f.symbol}: ${f.detail}`).join(" · "),
			});
		}

		// F7: the builders this page's closure actually reaches.
		//
		// The names below are read off the DERIVED builder records and rendered into the detail
		// string, never parsed back out of it. A guard that re-reads its own rendering is matching a
		// rendering rather than the thing, which this repo has shipped more than once.
		const reached = scanned.builders.filter((b) => closure.has(b.file));
		const drivenHere = reached.filter((b) => scanned.driven.has(b.name));
		const undrivenHere = reached.filter((b) => b.name in F7_UNDRIVEN);
		if (drivenHere.length > 0) {
			verdicts.push({
				route,
				predicate: "F7",
				verdict: "PASS",
				detail: `${drivenHere.map((b) => b.name).sort().join(", ")} — driven by ${F7_TEST}`,
			});
		} else if (undrivenHere.length > 0) {
			verdicts.push({
				route,
				predicate: "F7",
				verdict: "NOT MEASURED",
				reason: `the only facet-bearing builder(s) this page reaches (${undrivenHere.map((b) => b.name).sort().join(", ")}) are declared undriven — F7 is a behaviour and nothing ran it here`,
			});
		} else {
			verdicts.push({
				route,
				predicate: "F7",
				verdict: "FAIL",
				detail:
					`this page owns ${owned.map((s) => s.symbol).join(", ")} and its closure reaches no server read that ` +
					"returns facets — so its filter options come from somewhere other than the unfiltered universe",
			});
		}
	}
	return verdicts;
}

// ── the positive control ─────────────────────────────────────────────────────────────────────

/** The minimum well-formed console a fixture needs, so a fixture never trips a vacuity floor. */
function fixtureIo(overrides = {}) {
	/** @type {Record<string, string>} */
	const files = {
		"apps/console/lib/stores/create-filter-store.ts": "export function createFilterStore() {}",
		"apps/console/hooks/use-filter-url-sync.ts": "export function useFilterUrlSync() {}",
		"apps/console/hooks/use-debounced-value.ts": "export function useDebouncedValue() {}",
		"apps/console/lib/stores/use-widgets-filters.ts":
			'export const useWidgetFilters = createFilterStore({ name: "w", defaults: { search: "" } });',
		"apps/console/components/widgets-client.tsx": [
			"import { useWidgetFilters } from '@/lib/stores/use-widgets-filters';",
			'const DEFAULTS = { search: "", kinds: [] };',
			"const urlRead = useFilterUrlSync(useWidgetFilters, DEFAULTS);",
			"const q = useMemo(() => normalizeWidgetsQuery({ ...filters, search }), []);",
			"const search = useDebouncedValue(filters.search, 300, { urlRead });",
			"useQuery({ queryKey: qk.widgets(org, q), placeholderData: keepPreviousData });",
			'<SectionHeading title="Widgets" />',
			'<div className={isPlaceholderData ? "opacity-60" : ""}>',
			"<FilterBar><FilterSearch /><FacetFilter /><FilterBarReset /></FilterBar>",
		].join("\n"),
		// Ballast: one module per root that no predicate reads, so a mutation that DELETES the
		// fixture's client is testing the matcher and not the "this root emptied" floor.
		"apps/console/components/unrelated-card.tsx": "export function UnrelatedCard() { return null; }",
		"apps/console/lib/unrelated.ts": "export const UNRELATED = 1;",
		"apps/console/app/page.tsx": "export default function P() { return null; }",
		"apps/console/lib/queries/widgets.ts": [
			"export async function queryWidgetsPage(orgId, query) {",
			"\treturn { rows: [], nextCursor: null, facets: { kinds: [] }, universeEmpty: false };",
			"}",
		].join("\n"),
		// The list standard's half (#7482): the primitives, the read router, the procedure, and the
		// module that renders the widgets as a keyset list — written as a lane converting a surface
		// would write them, not as the matchers read.
		"apps/console/lib/queries/keyset.ts": "export function encodeKeysetCursor() {}",
		"apps/console/lib/query/use-keyset-list.ts": '"use client";\nexport function useKeysetList(p, f) { return useInfiniteQuery(p.infiniteOptions({})); }',
		"apps/console/components/list/list-footer.tsx": "export function ListFooter({ list }) { const ref = useInfiniteScrollSentinel({}); return null; }",
		"apps/console/lib/rpc/router.ts": 'import { widgetsRouter } from "@/lib/rpc/procedures/widgets";\nexport const router = { widgets: widgetsRouter };',
		"apps/console/lib/rpc/procedures/widgets.ts": [
			'import { queryWidgetsPage } from "@/lib/queries/widgets";',
			"export const widgetsRouter = { page: query.handler(({ input }) => queryWidgetsPage(org, input)) };",
		].join("\n"),
		"apps/console/components/widgets-list.tsx": [
			'"use client";',
			"import { useWidgetFilters } from '@/lib/stores/use-widgets-filters';",
			"export function WidgetsList({ query }) {",
			"\tconst reset = useWidgetFilters((s) => s.reset);",
			"\tconst list = useKeysetList(orpc.widgets.page, query);",
			"\treturn (<>",
			"\t\t<ul>{list.rows.map((r) => <li key={r.id}>{r.name}</li>)}</ul>",
			"\t\t<ListFooter list={list} />",
			"\t</>);",
			"}",
		].join("\n"),
		"packages/ui/src/filter-bar.tsx": "export function FilterBar() {}\nexport function FilterBarReset() {}",
		"packages/ui/src/filter-search.tsx": "export function FilterSearch() {}",
		"packages/ui/src/facet-filter.tsx": "export function FacetFilter() {}",
		[F7_TEST]: "const DRIVEN = {\n\tqueryWidgetsPage: { module: '@/lib/queries/widgets' },\n};",
		...overrides,
	};
	for (const [k, v] of Object.entries(overrides)) if (v === null) delete files[k];
	/** @type {ReturnType<typeof fsIo>} */
	return {
		readFile: (rel) => {
			if (!(rel in files)) throw Object.assign(new Error(`ENOENT ${rel}`), { code: "ENOENT" });
			return files[rel];
		},
		listDir: (rel) => {
			/** @type {Map<string, boolean>} */
			const seen = new Map();
			for (const f of Object.keys(files)) {
				if (!f.startsWith(`${rel}/`)) continue;
				const rest = f.slice(rel.length + 1);
				const cut = rest.indexOf("/");
				if (cut === -1) seen.set(rest, false);
				else seen.set(rest.slice(0, cut), true);
			}
			return [...seen].map(([name, dir]) => ({ name, dir }));
		},
		exists: (rel) => rel in files,
	};
}

/**
 * Every matcher, driven in BOTH directions over fixtures.
 *
 * The clean fixture is built to PASS all six, and each mutation below breaks exactly one. A guard
 * whose expected values are built out of its own matcher is tautological, so the fixture is
 * written as the console's own reference implementation reads — not as the regexes read.
 *
 * @returns {string[]} one line per broken control
 */
export function positiveControl() {
	/** @type {string[]} */
	const problems = [];
	const CLIENT = "apps/console/components/widgets-client.tsx";
	const STORE = "apps/console/lib/stores/use-widgets-filters.ts";

	// The fixture tree holds ONE of each thing the console has fifteen, eight and six of, so
	// `FLOORS` would refuse it on every control. The floors are a claim about the console, and
	// they get their own control below — where the fixture is the SUBJECT of the floor rather
	// than a casualty of it.
	const NO_FLOORS = { surfaces: 0, builders: 0, driven: 0 };

	/** @param {string} what @param {object} overrides @param {(v: Record<string, {verdict: string}>) => boolean} want */
	const drive = (what, overrides, want) => {
		const scanned = scan(fixtureIo(overrides), {}, {}, NO_FLOORS);
		if (scanned.problems.length > 0 && Object.keys(overrides).length === 0) {
			problems.push(`${what}: the clean fixture reported ${scanned.problems.length} problem(s) — ${scanned.problems[0]}`);
			return;
		}
		const v = scanned.perSurface.useWidgetFilters;
		if (v === undefined) {
			problems.push(`${what}: the fixture surface disappeared from the scan.`);
			return;
		}
		if (!want(v)) problems.push(`${what}: ${JSON.stringify(v)}`);
	};

	const clean = fixtureIo();
	const base = scan(clean, {}, {}, NO_FLOORS);
	if (base.problems.length > 0) problems.push(`the clean fixture is not clean: ${base.problems.join(" | ")}`);
	drive("the clean fixture passes every predicate", {}, (v) => PREDICATES.filter((p) => p !== "F7").every((p) => v[p].verdict === "PASS"));

	drive(
		"F1 fires on a bare zustand `create(`",
		{ [STORE]: 'export const useWidgetFilters = create({ search: "" });' },
		(v) => v.F1.verdict === "FAIL" && v.F2.verdict === "PASS",
	);
	drive(
		"F2 fires when the URL sync names ANOTHER store",
		{ [CLIENT]: clean.readFile(CLIENT).replace("useFilterUrlSync(useWidgetFilters,", "useFilterUrlSync(useOtherFilters,") },
		(v) => v.F2.verdict === "FAIL" && v.F3.verdict === "PASS",
	);
	drive(
		"F3 fires when the normalized query is not in the key",
		{ [CLIENT]: clean.readFile(CLIENT).replace("qk.widgets(org, q)", "qk.widgets(org)") },
		(v) => v.F3.verdict === "FAIL" && v.F2.verdict === "PASS",
	);
	drive(
		"F3 accepts a read-router key that carries the normalized query (ADR 0005, #6113)",
		{ [CLIENT]: clean.readFile(CLIENT).replace("qk.widgets(org, q)", "orpc.widgets.page.queryOptions({ input: q })") },
		(v) => v.F3.verdict === "PASS",
	);
	drive(
		"...and still fires when the read-router input is NOT the normalized query",
		{ [CLIENT]: clean.readFile(CLIENT).replace("qk.widgets(org, q)", "orpc.widgets.page.queryOptions({ input: {} })") },
		(v) => v.F3.verdict === "FAIL",
	);
	drive(
		"F3 accepts a read-router INFINITE key whose cursor input carries the normalized query (#6129)",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("qk.widgets(org, q)", "orpc.widgets.page.infiniteOptions({ input: (c) => ({ ...q, cursor: c }), initialPageParam: null })"),
		},
		(v) => v.F3.verdict === "PASS",
	);
	drive(
		"...and still fires when the infinite input is NOT the normalized query",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("qk.widgets(org, q)", "orpc.widgets.page.infiniteOptions({ input: (c) => ({ cursor: c }), initialPageParam: null })"),
		},
		(v) => v.F3.verdict === "FAIL",
	);
	drive(
		"F3 fires when a free-text surface never debounces",
		{ [CLIENT]: clean.readFile(CLIENT).replace("const search = useDebouncedValue(filters.search, 300, { urlRead });", "const search = filters.search;") },
		(v) => v.F3.verdict === "FAIL",
	);
	drive(
		"F3 fires when the search debounce is not told the URL was read (#5861)",
		{ [CLIENT]: clean.readFile(CLIENT).replace("useDebouncedValue(filters.search, 300, { urlRead });", "useDebouncedValue(filters.search, 300);") },
		(v) => v.F3.verdict === "FAIL" && v.F2.verdict === "PASS",
	);
	drive(
		"F3 is not satisfied by a `urlRead` OUTSIDE the debounce's own arguments",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("useDebouncedValue(filters.search, 300, { urlRead });", "useDebouncedValue(filters.search, 300);\nconst busy = !urlRead;"),
		},
		(v) => v.F3.verdict === "FAIL",
	);
	drive(
		"F3 does not ask a debounce over a LOCAL input for `urlRead`",
		{ [CLIENT]: clean.readFile(CLIENT).replace("const q = useMemo(", "const typed = useDebouncedValue(searchInput.trim());\nconst q = useMemo(") },
		(v) => v.F3.verdict === "PASS",
	);
	drive(
		"F3 does NOT ask a search-less surface to debounce",
		{
			[STORE]: 'export const useWidgetFilters = createFilterStore({ name: "w", defaults: { kinds: [] } });',
			[CLIENT]: clean.readFile(CLIENT).replace("const search = useDebouncedValue(filters.search, 300, { urlRead });", ""),
		},
		(v) => v.F3.verdict === "PASS",
	);
	drive(
		"F4 fires on a hand-rolled bar",
		{ [CLIENT]: clean.readFile(CLIENT).replace(/<FilterBar>.*<\/FilterBar>/, '<div className="flex gap-2"><input /></div>') },
		(v) => v.F4.verdict === "FAIL",
	);
	drive(
		"F4 passes on a ListToolbar, the shared row as data (#7738)",
		{ [CLIENT]: clean.readFile(CLIENT).replace(/<FilterBar>.*<\/FilterBar>/, "<ListToolbar\n\tsearch={search}\n\tfacets={facets}\n/>") },
		(v) => v.F4.verdict === "PASS",
	);
	drive(
		"F4 fires on a Radix Select in a ListToolbar's extra",
		{ [CLIENT]: clean.readFile(CLIENT).replace(/<FilterBar>.*<\/FilterBar>/, "<ListToolbar\n\tsearch={search}\n\textra={<Select />}\n/>") },
		(v) => v.F4.verdict === "FAIL",
	);
	drive(
		"F4 does not read a Select BELOW a ListToolbar as inside it",
		{ [CLIENT]: clean.readFile(CLIENT).replace(/<FilterBar>.*<\/FilterBar>/, "<ListToolbar\n\tsearch={search}\n/>\n<Select />") },
		(v) => v.F4.verdict === "PASS",
	);
	drive(
		"F4 fires on a Radix Select inside the bar",
		{ [CLIENT]: clean.readFile(CLIENT).replace("<FacetFilter />", "<FacetFilter /><Select />") },
		(v) => v.F4.verdict === "FAIL",
	);
	drive(
		"F4 accepts a ListToolbar built from config (#7734): its search and facets are the primitives",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace(
					/<FilterBar>.*<\/FilterBar>/,
					'<ListToolbar search={{ value: q, onChange: (v) => set("search", v) }} facets={[{ label: "Kind" }]} reset={{ count: n, onReset: reset }} />',
				),
		},
		(v) => v.F4.verdict === "PASS",
	);
	drive(
		"F4 fires on a Radix Select passed through a ListToolbar's `extra`",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace(/<FilterBar>.*<\/FilterBar>/, '<ListToolbar facets={[{ label: "Kind" }]} extra={<Select value={k} />} />'),
		},
		(v) => v.F4.verdict === "FAIL",
	);
	drive(
		"F4 does NOT charge a self-closing ListToolbar with a Select further down the file",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace(/<FilterBar>.*<\/FilterBar>/, '<ListToolbar facets={[{ label: "Kind" }]} />\n<RowEditor><Select value={role} /></RowEditor>'),
		},
		(v) => v.F4.verdict === "PASS",
	);
	drive(
		"F4 fires on a ListToolbar that carries only actions — no filter at all",
		{ [CLIENT]: clean.readFile(CLIENT).replace(/<FilterBar>.*<\/FilterBar>/, "<ListToolbar actions={<Button>New</Button>} />") },
		(v) => v.F4.verdict === "FAIL",
	);
	drive(
		"F5 fires when a count pill is planted (inverted by #7482: the pill is the defect now)",
		{ [CLIENT]: clean.readFile(CLIENT).replace('<SectionHeading title="Widgets" />', '<SectionHeading title="Widgets" count={n} />') },
		(v) => v.F5.verdict === "FAIL" && v.F4.verdict === "PASS",
	);
	drive(
		"F5 fires on a raw CountPill",
		{ [CLIENT]: clean.readFile(CLIENT).replace('<SectionHeading title="Widgets" />', '<SectionHeading title="Widgets" /><CountPill count={n} />') },
		(v) => v.F5.verdict === "FAIL",
	);
	drive(
		"F5 does NOT read a `count` prop of a CHILD element passed into the toolbar",
		{ [CLIENT]: clean.readFile(CLIENT).replace('<SectionHeading title="Widgets" />', '<PageToolbar actions={<Badge count={n} />} />') },
		(v) => v.F5.verdict === "PASS",
	);
	drive(
		'F5 fires on "N of M" prose',
		{ [CLIENT]: clean.readFile(CLIENT).replace("<FilterSearch />", "<FilterSearch />{shown} of {total}") },
		(v) => v.F5.verdict === "FAIL",
	);
	drive(
		"F3 and F6 accept `useKeysetList` keyed on the normalized query (it sets keepPreviousData itself)",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("useQuery({ queryKey: qk.widgets(org, q), placeholderData: keepPreviousData });", "const list = useKeysetList(orpc.widgets.page, q);"),
		},
		(v) => v.F3.verdict === "PASS" && v.F6.verdict === "PASS",
	);
	drive(
		"...and F6 still fires on a `useKeysetList` surface with no dim",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("useQuery({ queryKey: qk.widgets(org, q), placeholderData: keepPreviousData });", "const list = useKeysetList(orpc.widgets.page, q);")
				.replace('isPlaceholderData ? "opacity-60" : ""', '""'),
		},
		(v) => v.F6.verdict === "FAIL",
	);
	drive(
		"...and F3 still fires when `useKeysetList` is handed something other than the normalized query",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("useQuery({ queryKey: qk.widgets(org, q), placeholderData: keepPreviousData });", "const list = useKeysetList(orpc.widgets.page, {});"),
		},
		(v) => v.F3.verdict === "FAIL",
	);
	drive(
		"F6 fires without keepPreviousData",
		{ [CLIENT]: clean.readFile(CLIENT).replace("placeholderData: keepPreviousData", "placeholderData: undefined") },
		(v) => v.F6.verdict === "FAIL",
	);
	drive(
		"F6 fires when the dim is missing",
		{ [CLIENT]: clean.readFile(CLIENT).replace('isPlaceholderData ? "opacity-60" : ""', '""') },
		(v) => v.F6.verdict === "FAIL",
	);
	drive(
		"F6 admits the blessed URL→RSC variant",
		{
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace("placeholderData: keepPreviousData", "placeholderData: undefined")
				.replace('isPlaceholderData ? "opacity-60" : ""', 'isPending ? "opacity-60" : ""')
				.concat("\nconst [isPending, start] = useTransition();"),
		},
		(v) => v.F6.verdict === "PASS",
	);

	// ── THE LIST STANDARD (#7482), every rule in both directions ──────────────────────────────
	//
	// Each mutation plants exactly one defect into the clean fixture and must surface as exactly the
	// rule it is about; each negative form beside it is a shape the rule must NOT read. The ledger
	// controls then prove the gate: a declared finding passes, and every way a declaration can stop
	// being true fails.
	const LIST = "apps/console/components/widgets-list.tsx";
	const LEDGER = "apps/console/list-standard/widgets.json";
	const listText = clean.readFile(LIST);
	/** @param {object} overrides @param {typeof LIST_STANDARD_CEILINGS} [ceilings] */
	const listScan = (overrides, ceilings = LIST_STANDARD_CEILINGS) => scan(fixtureIo(overrides), {}, {}, NO_FLOORS, ceilings).problems;
	/** @param {string} what @param {object} overrides @param {RegExp} expect */
	const listFires = (what, overrides, expect) => {
		const got = listScan(overrides);
		if (!got.some((p) => expect.test(p))) problems.push(`${what}: expected ${expect}, got ${got.join(" | ") || "no problems"}`);
	};
	/** @param {string} what @param {object} overrides */
	const listQuiet = (what, overrides) => {
		const got = listScan(overrides);
		if (got.length > 0) problems.push(`${what}: expected no problems, got ${got.join(" | ")}`);
	};
	const withFooter = (extra) => listText.replace("\t\t<ListFooter list={list} />", `\t\t<ListFooter list={list} />\n${extra}`);

	listFires("count-pill fires on a planted SectionHeading count", { [LIST]: withFooter('<SectionHeading title="W" count={list.rows.length} />') }, /widgets-list\.tsx: 1 `count-pill`/);
	listFires(
		"count-pill fires on a raw CountPill in a module with NO list and NO filter store (tree-wide)",
		{ "apps/console/components/unrelated-card.tsx": "export function UnrelatedCard({ n }) { return <CountPill count={n} />; }" },
		/unrelated-card\.tsx: 1 `count-pill`/,
	);
	listQuiet("count-pill does not read a child's `count` passed into a toolbar prop", { [LIST]: withFooter("<PageToolbar actions={<Badge count={n} />} />") });
	listFires("count-prose fires on \"Showing {n} of {m}\"", { [LIST]: withFooter("<p>Showing {list.rows.length} of {total}</p>") }, /widgets-list\.tsx: 2 `count-prose`/);
	listFires("count-prose fires on \"{n} total\"", { [LIST]: withFooter("<p>{n} total</p>") }, /widgets-list\.tsx: 1 `count-prose`/);
	listQuiet("count-prose does not read \"Showing it again\" or a `total=` prop", { [LIST]: withFooter('<p>Showing it again</p><Pager page={p}\n\ttotal={n} />') });
	listFires(
		"page-slice fires on client page arithmetic",
		{ [LIST]: withFooter("{list.rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(String)}") },
		/widgets-list\.tsx: 1 `page-slice`/,
	);
	listFires(
		"render-window fires on `.slice(0, <state>)`",
		{ [LIST]: listText.replace("\tconst list =", "\tconst [shown, setShown] = useState(20);\n\tconst visible = rows.slice(0, shown);\n\tconst list =") },
		/widgets-list\.tsx: 1 `render-window`/,
	);
	listQuiet("render-window does not read a constant preview `.slice(0, PREVIEW)`", { [LIST]: listText.replace("\tconst list =", "\tconst preview = rows.slice(0, PREVIEW);\n\tconst list =") });
	listFires("page-url fires on a `pageFromUrl(` call", { [LIST]: listText.replace("\tconst list =", "\tconst page = pageFromUrl(searchParams);\n\tconst list =") }, /widgets-list\.tsx: 1 `page-url`/);
	listFires("grown-limit fires on a limit grown in client state", { [LIST]: listText.replace("\tconst list =", "\tconst more = () => setLimit(limit + 50);\n\tconst list =") }, /widgets-list\.tsx: 1 `grown-limit`/);
	listFires(
		"client-table fires on a client-mode DataTable in a module with no filter bar (the widened census)",
		{ "apps/console/components/ledger-table.tsx": "export function LedgerTable({ rows }) { return <DataTable columns={c} data={rows} />; }" },
		/ledger-table\.tsx: 1 `client-table`/,
	);
	listQuiet(
		"client-table does not read a server-mode DataTable",
		{ "apps/console/components/ledger-table.tsx": "export function LedgerTable() { const list = useKeysetList(orpc.widgets.page, {}); return <DataTable columns={c} keyset={list} />; }" },
	);
	listFires(
		"keyset-contract fires on a hand-rolled infinite query",
		{ "apps/console/components/feed.tsx": "export function Feed() { const q = useInfiniteQuery(opts); return null; }" },
		/feed\.tsx: 1 `keyset-contract`/,
	);
	listFires(
		"keyset-contract fires on a hand-rolled sentinel, generic form included",
		{ "apps/console/components/feed.tsx": "export function Feed() { const ref = useInfiniteScrollSentinel<HTMLDivElement>({}); return null; }" },
		/feed\.tsx: 1 `keyset-contract`/,
	);
	listFires("keyset-contract fires on a keyset list with no footer", { [LIST]: listText.replace("\t\t<ListFooter list={list} />\n", "") }, /widgets-list\.tsx: 1 `keyset-contract`/);
	listFires(
		"keyset-contract fires on a filter surface that never pages through useKeysetList",
		{ [LIST]: listText.replace("useKeysetList(orpc.widgets.page, query)", "useWidgetsQuery(query)") },
		/store:useWidgetFilters: 1 `keyset-contract`/,
	);
	// TWO STORES IN ONE MODULE, ONE WIRED (#7744): the alerts shape — one module holds a view per
	// store, and only one of them pages. The `useKeysetList` must be credited to the store its
	// filter argument is built from, never to every store whose neighbourhood holds the module.
	const CLIENT_TEXT = clean.readFile("apps/console/components/widgets-client.tsx");
	const twoStores = (gadgetRead) => ({
		[STORE]: `${clean.readFile(STORE)}\nexport const useGadgetFilters = createFilterStore({ name: "g", defaults: { search: "" } });`,
		"apps/console/components/widgets-client.tsx": `${CLIENT_TEXT}\nconst gadgetUrlRead = useFilterUrlSync(useGadgetFilters, DEFAULTS);`,
		[LIST]: [
			'"use client";',
			"import { useWidgetFilters, useGadgetFilters } from '@/lib/stores/use-widgets-filters';",
			"export function WidgetsList() {",
			"\tconst widgetFilters = useWidgetFilters((s) => s.filters);",
			"\tconst query = useMemo(() => normalizeWidgetsQuery(widgetFilters), [widgetFilters]);",
			"\tconst list = useKeysetList(orpc.widgets.page, query);",
			"\treturn (<>",
			"\t\t<ul>{list.rows.map((r) => <li key={r.id}>{r.name}</li>)}</ul>",
			"\t\t<ListFooter list={list} />",
			"\t</>);",
			"}",
			"export function GadgetsList() {",
			"\tconst gadgetFilters = useGadgetFilters((s) => s.filters);",
			"\tconst query = useMemo(() => normalizeGadgetsQuery(gadgetFilters), [gadgetFilters]);",
			`\t${gadgetRead}`,
			"\treturn (<>",
			"\t\t<ul>{rows.map((r) => <li key={r.id}>{r.name}</li>)}</ul>",
			"\t\t<ListFooter list={rows} />",
			"\t</>);",
			"}",
		].join("\n"),
	});
	{
		const got = listScan(twoStores("const rows = useGadgetsQuery(query);"));
		const keysetStores = got.filter((p) => /store:use\w+Filters: \d+ `keyset-contract`/.test(p));
		if (keysetStores.length !== 1 || !/store:useGadgetFilters: 1 `keyset-contract`/.test(keysetStores[0])) {
			problems.push(
				"keyset-contract attributes useKeysetList to the store it serves: with two stores in one module and only " +
					`useWidgetFilters paged, expected exactly store:useGadgetFilters to fire, got ${got.join(" | ") || "no problems"}`,
			);
		}
	}
	listQuiet("...and neither store fires once both page through useKeysetList", twoStores("const rows = useKeysetList(orpc.widgets.page, query);"));
	listFires(
		"keyset-builder fires when the procedure reads through no keyset builder",
		{ "apps/console/lib/rpc/procedures/widgets.ts": "export const widgetsRouter = { page: query.handler(() => listWidgets()) };" },
		/widgets-list\.tsx: 1 `keyset-builder`/,
	);
	listFires(
		"keyset-builder fires when the builder returns no nextCursor",
		{ "apps/console/lib/queries/widgets.ts": "export async function queryWidgetsPage(orgId, query) {\n\treturn { rows: [], facets: { kinds: [] } };\n}" },
		/widgets-list\.tsx: 1 `keyset-builder`/,
	);

	// The ledger, both directions. `bounded` is the only kind (LST-14 retired `debt` and `content`),
	// so the controls drive it over the paging rule it exists for: a client-mode table.
	const TABLE = "apps/console/components/ledger-table.tsx";
	const oneTable = "export function LedgerTable({ rows }) { return <DataTable columns={c} data={rows} />; }";
	const twoTables = "export function LedgerTable({ rows }) { return <><DataTable columns={c} data={rows} /><DataTable columns={c} data={rows} /></>; }";
	const pill = { [LIST]: withFooter('<SectionHeading title="W" count={list.rows.length} />') };
	const boundedRow = (findings, extra = {}) =>
		JSON.stringify({ kind: "bounded", decided: "the control", decision: "the control", bound: "the control", findings, ...extra });
	listQuiet("a DECLARED bounded client table passes", { [TABLE]: oneTable, [LEDGER]: boundedRow({ [TABLE]: { "client-table": 1 } }) });
	listFires(
		"a SECOND table in a module whose ledger declares one fails",
		{ [TABLE]: twoTables, [LEDGER]: boundedRow({ [TABLE]: { "client-table": 1 } }) },
		/2 `client-table` site\(s\), but .* declare\(s\) 1/,
	);
	listFires("a declaration that OUTLIVED its finding fails", { [LEDGER]: boundedRow({ [LIST]: { "client-table": 1 } }) }, /and 0 remain/);
	listFires(
		"a declaration naming a subject that does not exist fails",
		{ [TABLE]: oneTable, [LEDGER]: boundedRow({ [TABLE]: { "client-table": 1 }, "apps/console/components/gone.tsx": { "client-table": 1 } }) },
		/which is not a module or filter surface in this tree/,
	);
	listFires(
		"a `bounded` decision missing its bound fails",
		{ [TABLE]: oneTable, [LEDGER]: boundedRow({ [TABLE]: { "client-table": 1 } }, { bound: "" }) },
		/a bounded decision needs `bound`/,
	);
	listFires(
		"a `bounded` decision cannot excuse a count",
		{ ...pill, [LEDGER]: boundedRow({ [LIST]: { "count-pill": 1 } }) },
		/a `bounded` decision cannot excuse `count-pill`/,
	);
	listFires(
		"a retired `debt` file fails, whatever it names",
		{ ...pill, [LEDGER]: JSON.stringify({ kind: "debt", owner: "#7496", why: "x", findings: { [LIST]: { "count-pill": 1 } } }) },
		/`debt` was retired/,
	);
	listFires(
		"a retired `content` file fails, so a count cannot be parked as content",
		{ ...pill, [LEDGER]: JSON.stringify({ kind: "content", decided: "x", decision: "x", findings: { [LIST]: { "count-pill": 1 } } }) },
		/`content` was retired/,
	);
	{
		const over = listScan({ [TABLE]: oneTable, [LEDGER]: boundedRow({ [TABLE]: { "client-table": 1 } }) }, { bounded: 0 });
		if (!over.some((p) => /above the ceiling of 0/.test(p))) problems.push(`a decision file above its ceiling did not fail: ${over.join(" | ")}`);
	}
	listFires("a ledger file that is not JSON fails", { ...pill, [LEDGER]: "{ nope" }, /does not parse as JSON/);
	listFires("a ledger kind outside the set fails", { ...pill, [LEDGER]: JSON.stringify({ kind: "maybe", findings: {} }) }, /`kind` is `bounded`, not `maybe`/);
	listFires("a ledger rule outside the set fails", { [TABLE]: oneTable, [LEDGER]: boundedRow({ [TABLE]: { "client-table": 1, "count-pils": 1 } }) }, /which is not a list-standard rule/);
	listFires("a missing list primitive is a broken read", { "apps/console/components/list/list-footer.tsx": null }, /list-footer\.tsx` was not read/);

	// A comment must never satisfy a predicate. `use-settings-filters.ts` names `useFilterUrlSync`
	// in its own header three times, so without comment stripping seven surfaces pass F2 on prose.
	const commented = scan(
		fixtureIo({
			[CLIENT]: clean.readFile(CLIENT).replace("const urlRead = useFilterUrlSync(useWidgetFilters, DEFAULTS);", "// const urlRead = useFilterUrlSync(useWidgetFilters, DEFAULTS);"),
		}),
		{},
		{},
		NO_FLOORS,
	);
	if (commented.perSurface.useWidgetFilters.F2.verdict !== "FAIL") {
		problems.push("a COMMENTED-OUT `useFilterUrlSync(…)` satisfied F2 — comments are not being stripped before the matchers run.");
	}

	// ── THE GATE, in both directions (#4890) ──────────────────────────────────────────────────
	//
	// `checkConformance` is the thing that turned this file from a scoreboard into a check, and a
	// gate with no positive control is indistinguishable from a gate that never fires. So: an
	// undeclared finding must FAIL the run, a DECLARED one must not, and a declaration that
	// outlives its finding must fail too — the direction that otherwise goes quiet forever.
	const blanking = {
		[CLIENT]: clean.readFile(CLIENT).replace('isPlaceholderData ? "opacity-60" : ""', '""'),
	};
	const undeclared = scan(fixtureIo(blanking), {}, {}, NO_FLOORS);
	if (!undeclared.problems.some((p) => /`useWidgetFilters` fails F6/.test(p))) {
		problems.push(
			`an undeclared F6 finding did not fail the scan — it reported ${undeclared.problems.length} ` +
				`problem(s): ${undeclared.problems.join(" | ")}. F1–F6 would be scored, not gated.`,
		);
	}
	const DECLARED = { useWidgetFilters: { predicates: ["F6"], owner: "#0", why: "the control" } };
	const declared = scan(fixtureIo(blanking), {}, DECLARED, NO_FLOORS);
	if (declared.problems.length > 0) {
		problems.push(`a DECLARED F6 finding still failed the scan: ${declared.problems.join(" | ")}`);
	}
	const outlived = scan(clean, {}, DECLARED, NO_FLOORS);
	if (!outlived.problems.some((p) => /which now PASSES/.test(p))) {
		problems.push(
			"a declaration that OUTLIVED its finding did not fail the scan — the ledger would suppress " +
				`the next real regression on that surface silently and forever. Got: ${outlived.problems.join(" | ")}`,
		);
	}
	const ghost = scan(clean, {}, { useGhostFilters: { predicates: ["F6"], owner: "#0", why: "x" } }, NO_FLOORS);
	if (!ghost.problems.some((p) => /which is not a filter surface in this tree/.test(p))) {
		problems.push(`a declaration naming NO surface did not fail the scan: ${ghost.problems.join(" | ")}`);
	}

	// ── THE CENSUS FLOORS: the answer to greening the gate by DELETING the subject ────────────
	//
	// The escape the gate above cannot see: every per-surface verdict is derived, so removing the
	// surface removes the finding and every survivor still passes. The floors are what makes that
	// a red, and this drives the clean fixture against a floor one above what it holds.
	for (const [what, floors, expect] of [
		["surfaces", { ...NO_FLOORS, surfaces: 2 }, /found 1 filter surface\(s\), below this file's floor of 2/],
		["builders", { ...NO_FLOORS, builders: 2 }, /found 1 facet-bearing server builder\(s\), below/],
		["driven builders", { ...NO_FLOORS, driven: 2 }, /found 1 builder\(s\) driven by/],
	]) {
		const floored = scan(clean, {}, {}, floors);
		if (!floored.problems.some((p) => expect.test(p))) {
			problems.push(
				`the ${what} floor did not refuse a census below it — a surface could be DELETED to ` +
					`silence its finding. Got: ${floored.problems.join(" | ") || "no problems"}`,
			);
		}
	}

	// ── the vacuity floors, each one exercised ────────────────────────────────────────────────
	/** @param {string} what @param {object} overrides @param {RegExp} expect */
	const refuses = (what, overrides, expect) => {
		/** @type {ReturnType<typeof scan>} */
		let out;
		try {
			out = scan(fixtureIo(overrides), {}, {}, NO_FLOORS);
		} catch (err) {
			if (!expect.test(String(err.message))) problems.push(`${what}: raised, but not about that — ${err.message}`);
			return;
		}
		if (!out.problems.some((p) => expect.test(p))) {
			problems.push(`${what}: reported ${out.problems.length} problem(s), none matching ${expect} — ${out.problems.join(" | ")}`);
		}
	};
	refuses("an empty store directory", { [STORE]: null }, /no filter surfaces found/);
	refuses("a store nobody reads", { [CLIENT]: null, "apps/console/components/widgets-list.tsx": null }, /nothing outside its own module names it/);
	refuses("no facet-bearing builder", { "apps/console/lib/queries/widgets.ts": null }, /no facet-bearing server builder/);
	refuses(
		"a builder the F7 test does not drive",
		{ [F7_TEST]: "const DRIVEN = {\n};" },
		/does not drive it/,
	);
	refuses(
		"an F7 test driving a builder that does not exist",
		{ [F7_TEST]: "const DRIVEN = {\n\tqueryGhostsPage: { module: 'x' },\n};" },
		/which is not a facet-bearing server builder/,
	);
	// ── F7 through `keysetListPage` (#7533) ─────────────────────────────────────────────────
	// The builder below never writes a `facets` key in its own return: it hands them to the shared
	// helper. Each fixture is written the way the console's own builders read (jobs.ts's
	// `Promise.all` of a rows pass and a facet pass), not the way the tracer reads.
	const WIDGETS = "apps/console/lib/queries/widgets.ts";
	/** @param {string} facetsArg the helper's second argument @param {string} [passes] the bindings above it */
	const keysetBuilder = (facetsArg, passes = "const fetched = await rowsPass(orgId, query, page);") =>
		[
			"export async function queryWidgetsPage(orgId: string, query: WidgetsQuery, page: KeysetPageRequest): Promise<WidgetsPage> {",
			`\t${passes}`,
			"\tconst cut = keysetPage(fetched, page.limit, (r) => ({ at: r.at, id: r.id }));",
			`\treturn keysetListPage(cut, ${facetsArg});`,
			"}",
		].join("\n");
	const SEPARATE = "const [fetched, groups] = await Promise.all([rowsPass(orgId, query, page), page.cursor === undefined ? facetPass(orgId) : null]);";
	{
		const ok = scan(fixtureIo({ [WIDGETS]: keysetBuilder("groups === null ? null : { facets: tally(groups), universeEmpty: groups.length === 0 }", SEPARATE) }), {}, {}, NO_FLOORS);
		if (!ok.builders.some((b) => b.name === "queryWidgetsPage") || ok.problems.length > 0) {
			problems.push(
				"a `keysetListPage` builder whose facets come from a separate scope-only pass was not read as a clean " +
					`facet-bearing builder — builders ${JSON.stringify(ok.builders.map((b) => b.name))}, problems: ${ok.problems.join(" | ")}`,
			);
		}
	}
	refuses(
		"a `keysetListPage` builder whose facets are tallied from the FILTERED rows it hands out",
		{ [WIDGETS]: keysetBuilder("page.cursor === undefined ? { facets: tally(cut.rows), universeEmpty: cut.rows.length === 0 } : null") },
		/`queryWidgetsPage` hands `keysetListPage` facets built from `tally\(cut\.rows\)`, which reaches `cut` — the page of rows/,
	);
	refuses(
		"a `keysetListPage` builder whose facets come from the rows pass by way of a binding",
		{ [WIDGETS]: keysetBuilder("{ facets: tally(fetched), universeEmpty: false }") },
		/facets built from `tally\(fetched\)`, which reaches `query` — the WHOLE filter parameter \(declared `WidgetsQuery`\)/,
	);
	refuses(
		"a `keysetListPage` builder whose separate facet pass is handed the whole filter",
		{ [WIDGETS]: keysetBuilder("groups === null ? null : { facets: tally(groups), universeEmpty: false }", SEPARATE.replace("facetPass(orgId)", "facetPass(orgId, query)")) },
		/which reaches `query` — the WHOLE filter parameter/,
	);
	{
		const generic = scan(fixtureIo({ [WIDGETS]: keysetBuilder("{ facets: tally(groups), universeEmpty: false }", SEPARATE).replace("queryWidgetsPage(", "queryWidgetsPage<Row>(") }), {}, {}, NO_FLOORS);
		if (!generic.builders.some((b) => b.name === "queryWidgetsPage")) problems.push("a GENERIC builder (`queryWidgetsPage<Row>(…)`) dropped out of F7's subject set.");
	}
	refuses(
		"a `keysetListPage` builder whose every facets arm is null (a list with no filter bar) counted as facet-bearing",
		{ [WIDGETS]: keysetBuilder("page.cursor === undefined ? { facets: null, universeEmpty: cut.rows.length === 0 } : null") },
		/no facet-bearing server builder/,
	);
	refuses("a missing anchor module", { "apps/console/hooks/use-debounced-value.ts": null }, /was not read/);
	refuses(
		"an unterminated block comment",
		{ [CLIENT]: `/* open\n${clean.readFile(CLIENT)}` },
		/block comment is still open at EOF/,
	);

	// The F7 test having no DRIVEN table at all must RAISE, not read as zero driven builders.
	try {
		scan(fixtureIo({ [F7_TEST]: "// nothing here" }), {}, {}, NO_FLOORS);
		problems.push("an F7 test with no `DRIVEN` table was accepted — the subject check would then pass by finding nothing.");
	} catch (err) {
		if (!/no longer declares a `const DRIVEN` table/.test(String(err.message))) {
			problems.push(`an F7 test with no DRIVEN table raised the wrong error: ${err.message}`);
		}
	}
	try {
		scan(fixtureIo({ [F7_TEST]: null }), {}, {}, NO_FLOORS);
		problems.push("a MISSING F7 test was accepted — F7 would then be scored from nothing.");
	} catch (err) {
		if (!/is missing/.test(String(err.message))) problems.push(`a missing F7 test raised the wrong error: ${err.message}`);
	}

	// ── the URL params a surface writes, for the live F8–F10 pass ─────────────────────────────
	// Hand-expected: the fixture's defaults are `{ search: "", kinds: [] }`, so the answer is two
	// params, one of them a facet and one the free text — written here, not computed.
	const params = (io) => scan(io, {}, {}, NO_FLOORS).urlParams.useWidgetFilters;
	const cleanParams = params(clean);
	if (JSON.stringify(cleanParams.params) !== JSON.stringify([{ key: "search", param: "search", array: false }, { key: "kinds", param: "kinds", array: true }]) || cleanParams.search !== "search") {
		problems.push(`the clean fixture's URL params read as ${JSON.stringify(cleanParams)} — expected search + kinds[], with \`search\` the free-text param.`);
	}
	const renamed = params(
		fixtureIo({ [CLIENT]: clean.readFile(CLIENT).replace("useFilterUrlSync(useWidgetFilters, DEFAULTS);", 'useFilterUrlSync(useWidgetFilters, DEFAULTS, {\n\tsearch: "q",\n\tkinds: "kind",\n});') }),
	);
	if (renamed.search !== "q" || renamed.params.find((p) => p.key === "kinds")?.param !== "kind") {
		problems.push(`a third-argument RENAME was not followed — the live pass would drive \`search\` on a page that writes \`q\`: ${JSON.stringify(renamed)}`);
	}
	// A fourth (options) argument, reached past an `undefined` third: the params are still the
	// defaults' keys, unrenamed (#6740 — this shape once read as `params: []`).
	const withOptions = params(
		fixtureIo({ [CLIENT]: clean.readFile(CLIENT).replace("useFilterUrlSync(useWidgetFilters, DEFAULTS);", "useFilterUrlSync(useWidgetFilters, DEFAULTS, undefined, {\n\tretiredParams: RETIRED,\n});") }),
	);
	if (JSON.stringify(withOptions.params) !== JSON.stringify(cleanParams.params) || withOptions.search !== "search" || withOptions.problem !== undefined) {
		problems.push(`a fourth OPTIONS argument hid the params: ${JSON.stringify(withOptions)}`);
	}
	// A call shape nothing here follows must say UNREAD, never "writes no params".
	refuses(
		"a URL sync call whose arguments this reader cannot follow",
		{ [CLIENT]: clean.readFile(CLIENT).replace("useFilterUrlSync(useWidgetFilters, DEFAULTS);", "useFilterUrlSync(useWidgetFilters, pick(DEFAULTS));") },
		/arguments this reader does not follow/,
	);
	// Through an IMPORT, and past a same-named constant elsewhere with different keys: the console
	// declares `DEFAULT_ACTIVITY_FILTERS` twice, so resolving by name alone picks the wrong one.
	const imported = params(
		fixtureIo({
			[CLIENT]: clean
				.readFile(CLIENT)
				.replace('const DEFAULTS = { search: "", kinds: [] };', "import { DEFAULTS } from './widgets-query';"),
			// FIRST, and alphabetically first, so a by-name search meets the decoy before the real one.
			"apps/console/components/a-decoy-query.ts": 'export const DEFAULTS = { unrelated: [] };',
			"apps/console/components/widgets-query.ts": 'export const DEFAULTS: WidgetFilters = {\n\tsearch: "",\n\tsizes: [],\n};',
		}),
	);
	if (imported.params.map((p) => p.key).join(",") !== "search,sizes") {
		problems.push(`the defaults were not resolved THROUGH THE CALLER'S IMPORT: ${JSON.stringify(imported.params)}`);
	}
	refuses(
		"a URL sync whose defaults resolve to nothing",
		{ [CLIENT]: clean.readFile(CLIENT).replace('const DEFAULTS = { search: "", kinds: [] };', "") },
		/does not resolve to an object literal/,
	);

	// The route join: a page with no surface must be N/A, and a list page must not be.
	const joined = scoreRoutes(
		base,
		new Map([
			["/list", new Set([STORE, CLIENT, "apps/console/lib/queries/widgets.ts"])],
			["/plain", new Set(["apps/console/app/page.tsx"])],
		]),
		["/list", "/plain"],
	);
	const na = joined.filter((v) => v.route === "/plain");
	if (na.length !== PREDICATES.length || !na.every((v) => v.verdict === "N/A" && v.reason === "not-a-list-page")) {
		problems.push("a page with no filter store did not score N/A `not-a-list-page` on all seven predicates.");
	}
	if (na.some((v) => !NA_REASONS.includes(v.reason))) {
		problems.push("the route join emitted an N/A reason family F does not declare — RUBRIC.md's rule 1 makes that an error, not a verdict.");
	}
	const list = joined.filter((v) => v.route === "/list");
	if (!list.every((v) => v.verdict === "PASS")) {
		problems.push(`the clean fixture's list page did not pass every predicate: ${JSON.stringify(list.filter((v) => v.verdict !== "PASS"))}`);
	}
	const noBuilder = scoreRoutes(base, new Map([["/list", new Set([STORE, CLIENT])]]), ["/list"]);
	if (noBuilder.find((v) => v.predicate === "F7")?.verdict !== "FAIL") {
		problems.push("a list page whose closure reaches NO facet-bearing builder did not FAIL F7.");
	}

	// Ownership reads the NAMERS, not the hop-widened neighbourhood (#5066). The fixture's client
	// imports its own query hook, which does not name the store; the hop must admit that hook to
	// the neighbourhood (else this control proves nothing) and a page reaching only the store
	// module and that hook must NOT own the surface — the settings pages' phantom
	// `useActivityFilters`, in miniature.
	const HOP = "apps/console/lib/query/use-widgets-query.ts";
	const hopped = scan(
		fixtureIo({
			[CLIENT]: `import { useWidgetsQuery } from '@/lib/query/use-widgets-query';\n${clean.readFile(CLIENT)}`,
			[HOP]: "export function useWidgetsQuery(q) { return q; }\nexport function useOtherQuery() { return null; }",
		}),
		{},
		{},
		NO_FLOORS,
	);
	const hopSurface = hopped.surfaces.find((s) => s.symbol === "useWidgetFilters");
	if (hopSurface === undefined || !hopSurface.consumers.includes(HOP) || hopSurface.namers.includes(HOP)) {
		problems.push(
			`the ownership control's premise failed — the query hook should be a hop CONSUMER and not a NAMER: ${JSON.stringify(hopSurface)}`,
		);
	} else {
		if (ownedSurfaces(hopped.surfaces, new Set([STORE, HOP])).length !== 0) {
			problems.push("a page reaching only the store module and a HOP module owned the surface — the phantom-surface defect of #5066.");
		}
		if (ownedSurfaces(hopped.surfaces, new Set([STORE, CLIENT])).length !== 1) {
			problems.push("a page reaching the store module and a module that NAMES the store did not own the surface.");
		}
	}

	problems.push(...urlFilterControls());

	return problems;
}

/**
 * The `url-filter` rule, driven in both directions. The flagged fixtures are written as the two real
 * pages that motivated it were written (Classification before 2026-12-26, Connected agents), not as
 * the matcher reads; each clean one differs from a flagged one by exactly the clause under test.
 *
 * @returns {string[]} one line per broken control
 */
function urlFilterControls() {
	/** @type {string[]} */
	const problems = [];
	const PAGE = "apps/console/components/things/things-manager.tsx";
	const HAND_ROLLED = [
		'"use client";',
		'const SEARCH_PARAM = "search";',
		"export function ThingsManager() {",
		"\tconst searchParams = useSearchParams();",
		"\tconst urlSearch = searchParams.get(SEARCH_PARAM) ?? \"\";",
		"\tconst write = (s) => window.history.replaceState(null, \"\", hrefWithParamPatch(location.pathname, location.search, { [SEARCH_PARAM]: s }));",
		"\treturn null;",
		"}",
	].join("\n");
	/** @type {[string, string, boolean][]} what, text, expected */
	const cases = [
		["Classification's shape (a const-bound `search` param + `history.replaceState`)", HAND_ROLLED, true],
		["a literal `?statuses=` read with `router.replace`", HAND_ROLLED.replace("searchParams.get(SEARCH_PARAM)", 'searchParams.get("statuses")').replace("window.history.replaceState(null, \"\", ", "router.replace("), true],
		[
			"Connected agents' shape (a page-local `…FiltersFromUrl` / `…FiltersPatch` codec)",
			'"use client";\nexport function P() { const sp = useSearchParams(); const f = agentFiltersFromUrl(sp); const set = (n) => window.history.replaceState(null, "", agentFiltersPatch(n)); return null; }',
			true,
		],
		["the same page writing nothing (clause 2 absent)", HAND_ROLLED.replace(/\twindow[^\n]*|\tconst write[^\n]*/, ""), false],
		["the same page reading no params hook (clause 1 absent)", HAND_ROLLED.replace("useSearchParams()", "readParams()"), false],
		["a selection-only master/detail (`?selected=` through `selectionFromUrl`)", HAND_ROLLED.replace("searchParams.get(SEARCH_PARAM)", "selectionFromUrl(searchParams)"), false],
		["a navigation param that is not a filter (`?next=`)", HAND_ROLLED.replace('"search"', '"next"'), false],
		["a `.get(\"search\")` on a Map, not on the params", HAND_ROLLED.replace("searchParams.get(SEARCH_PARAM)", "cache.get(SEARCH_PARAM)"), false],
		["a page on the standard (calls `useFilterUrlSync`) reading a legacy param", `${HAND_ROLLED}\nconst urlRead = useFilterUrlSync(useThingsFilters, DEFAULTS);`, false],
		["a server module", HAND_ROLLED.replace('"use client";', ""), false],
	];
	for (const [what, text, want] of cases) {
		const file = what === "a server module" ? PAGE.replace(".tsx", ".ts") : PAGE;
		if (handRollsUrlFilters(file, text) !== want) {
			problems.push(`url-filter: ${what} — expected ${want ? "a finding" : "no finding"}, got the opposite.`);
		}
	}
	if (handRollsUrlFilters("apps/console/hooks/use-filter-url-sync.ts", HAND_ROLLED)) {
		problems.push("url-filter: the sanctioned hook itself was flagged.");
	}

	// The debt, both directions.
	const modules = new Set([PAGE, "apps/console/components/other.tsx"]);
	const ROW = { owner: "#0", decided: "2026-12-26", why: "x" };
	if (checkUrlFilters([PAGE], modules, {}).length !== 1) problems.push("url-filter: an undeclared finding did not fail the gate.");
	if (checkUrlFilters([PAGE], modules, { [PAGE]: ROW }).length !== 0) problems.push("url-filter: a declared finding still failed the gate.");
	if (checkUrlFilters([], modules, { [PAGE]: ROW }).length !== 1) problems.push("url-filter: a debt row that outlived its finding did not fail.");
	if (checkUrlFilters([], modules, { "apps/console/components/gone.tsx": ROW }).length !== 1) {
		problems.push("url-filter: a debt row naming a module that is gone did not fail.");
	}
	return problems;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Parse argv, refusing an unknown flag.
 *
 * `process.argv.includes("--self-test")` is how a typo becomes a full scan reported as a
 * self-test — `check-shared-surface.mjs` carries that incident. So the flags are parsed, and
 * anything unrecognised exits 2 before a byte of the tree is read.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
	const known = new Set(["--self-test", "--json"]);
	const unknown = argv.filter((a) => a.startsWith("-") && !known.has(a));
	if (unknown.length > 0) return { error: `unknown flag(s): ${unknown.join(", ")}. Known: ${[...known].join(", ")}.` };
	return { selfTest: argv.includes("--self-test"), json: argv.includes("--json") };
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.error !== undefined) {
		console.error(`::error::filter-standard: ${args.error}`);
		process.exit(2);
	}

	if (args.selfTest) {
		const problems = positiveControl();
		for (const p of problems) console.error(`FAIL - ${p}`);
		if (problems.length > 0) {
			console.error(`\n${problems.length} control(s) broken.`);
			process.exit(1);
		}
		console.log(
			"ok   - check-filter-standard: every F1–F6 matcher and every list-standard rule fires in both directions, the " +
				"per-surface ledger gates both ways, every vacuity floor refuses, and the route join emits only RUBRIC.md's declared N/A reason.",
		);
		return;
	}

	const scanned = scan(fsIo(REPO_ROOT));
	// The `url-filter` gate: a page writing filter params into the URL outside the store, which no
	// rule above can see because it starts from the store. Its debt names real console modules, so
	// it runs over the real tree only, never inside the fixture scans.
	const urlFilters = measureUrlFilters(scanned.sources);
	scanned.problems.push(...checkUrlFilters(urlFilters, new Set(scanned.sources.keys())));
	if (args.json) {
		console.log(
			JSON.stringify(
				{
					census: scanned.census,
					surfaces: scanned.surfaces.map((s) => ({
						symbol: s.symbol,
						file: s.file,
						factory: s.factory,
						consumers: s.consumers,
						namers: s.namers,
						// The URL half, for the live F8–F10 pass: every param this surface's
						// `useFilterUrlSync` call writes, and which of them is the free-text one.
						params: scanned.urlParams[s.symbol]?.params ?? [],
						searchParam: scanned.urlParams[s.symbol]?.search ?? null,
					})),
					builders: scanned.builders,
					driven: [...scanned.driven].sort(),
					undriven: Object.keys(F7_UNDRIVEN).sort(),
					perSurface: scanned.perSurface,
					// The list standard (#7482): measured site counts per (subject, rule), the census of
					// list modules, and the ledger that declares them.
					listStandard: {
						census: scanned.list.census,
						findings: Object.fromEntries([...scanned.list.findings].map(([subject, rules]) => [subject, Object.fromEntries(rules)])),
						keysetBuilders: [...scanned.keysetBuilders].sort(),
						ledger: scanned.ledger.entries,
					},
					urlFilters: { findings: urlFilters, debt: URL_FILTER_DEBT },
					problems: scanned.problems,
				},
				null,
				"\t",
			),
		);
		process.exit(scanned.problems.length > 0 ? 1 : 0);
	}

	// The census is printed on EVERY run, pass or fail. A collapse the floors above cannot see —
	// one root emptying while another grows — is then visible in the diff of two CI logs.
	const roots = scanned.census.map(([r, n]) => `${r.replace("apps/console/", "")} ${n}`).join(", ");
	for (const p of scanned.problems) console.error(`::error::filter-standard: ${p}`);
	if (scanned.problems.length > 0) {
		console.error(`\n${scanned.problems.length} problem(s) (modules per root — ${roots}).`);
		process.exit(1);
	}

	/** @type {Record<string, {pass: number, fail: number}>} */
	const tally = {};
	for (const id of PREDICATES.filter((p) => p !== "F7")) tally[id] = { pass: 0, fail: 0 };
	for (const verdicts of Object.values(scanned.perSurface)) {
		for (const [id, v] of Object.entries(verdicts)) tally[id][v.verdict === "PASS" ? "pass" : "fail"] += 1;
	}
	console.log(
		`✓ check-filter-standard: ${scanned.surfaces.length} filter surface(s) across ` +
			`${new Set(scanned.surfaces.map((s) => s.file)).size} store module(s); ${scanned.builders.length} ` +
			`facet-bearing server builder(s), ${scanned.driven.size} driven by ${F7_TEST} and ` +
			`${Object.keys(F7_UNDRIVEN).length} declared undriven. Per surface — ` +
			`${PREDICATES.filter((p) => p !== "F7").map((id) => `${id} ${tally[id].pass}/${tally[id].pass + tally[id].fail}`).join(", ")} ` +
			`(modules per root — ${roots}).`,
	);
	console.log(
		"  F1–F6 GATE here as of #4890: a surface that fails one fails this check, unless the finding is\n" +
			"  declared in `FILTER_STANDARD_DEBT` (empty, and meant to stay so). The census floors under that\n" +
			"  gate are the answer to greening it by DELETING a surface. `apps/console/scripts/audit-report.mjs`\n" +
			"  still joins the same verdicts to the route set for `ui-conformance-baseline.json`, which is now a\n" +
			"  per-route RECORD of a thing already enforced rather than the only place it was noticed.",
	);
	const bounded = scanned.ledger.entries.filter((e) => e.kind === "bounded").length;
	const sites = [...scanned.list.findings.values()].reduce((n, rules) => n + [...rules.values()].reduce((a, b) => a + b, 0), 0);
	console.log(
		`  LIST STANDARD (#7482): ${sites} count/paging site(s) across ${scanned.list.findings.size} subject(s), every one ` +
			`declared in ${LIST_LEDGER_DIR}/ as ${bounded}/${LIST_STANDARD_CEILINGS.bounded} bounded decision(s); ` +
			`${scanned.keysetBuilders.size} keyset builder(s). ` +
			"F5 is gated there, not by `FILTER_STANDARD_DEBT`.",
	);
	console.log(
		`  URL FILTERS: ${urlFilters.length} module(s) write filter params into the URL outside a filter store, each ` +
			`declared in \`URL_FILTER_DEBT\` with its open issue (${Object.values(URL_FILTER_DEBT).map((r) => r.owner).join(", ") || "none"}).`,
	);
	const declared = Object.entries(FILTER_STANDARD_DEBT);
	if (declared.length > 0) {
		console.log(
			`  ${declared.length} declared deviation(s), each owned: ` +
				declared
					.map(([symbol, row]) => `${symbol} ${row.predicates.join("+")} (${row.owner})`)
					.join(", "),
		);
	}
}

// This module is imported by `apps/console/scripts/audit-report.mjs`. Without the entrypoint
// guard an `import` of this file would be an INVOCATION of the guard, and could `process.exit`
// before the caller ran a line — the obstacle `check-shared-surface.mjs` still forces that file's
// callers to work around with a child process.
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
