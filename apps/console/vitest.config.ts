// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The default (unit + component) Vitest project — jsdom, mocked, no external services, runs
// everywhere (local + CI). The real-Postgres integration suite is a SEPARATE config
// (vitest.integration.config.ts, `pnpm test:integration`) so it stays opt-in and never blocks
// the fast suite. Coverage is opt-in via the `--coverage` flag (the `test` script sets it; CI
// uploads lcov to Codecov). See TESTING.md for the strategy (the Testing Trophy).

import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	css: {
		postcss: {},
	},
	test: {
		environment: "jsdom",
		setupFiles: ["./tests/setup.ts"],
		// Co-located capability-service tests (the Wave-2 per-cloud lanes ship `services/<cloud>.test.ts`
		// next to the enumeration code) run alongside the central `tests/**` suite — without this glob
		// they'd be silently skipped.
		include: [
			"./tests/**/*.test.{ts,tsx}",
			"./lib/cloud-providers/capabilities/**/*.test.{ts,tsx}",
		],
		// The integration suite needs a live Postgres — it runs via its own config.
		exclude: ["**/node_modules/**", "**/tests/integration/**"],
		// Vitest's default is 5000ms, and this suite ran on it until #1475: the runner-token tests
		// mint real RSA-2048 assertions and measured ~4.3-4.4s in isolation — a ~600ms margin that a
		// contended CI worker eats, timing out 7 tests on an unrelated PR. The keygen is now cached
		// (tests/fixtures/rsa-keys.ts) and that is the actual fix; this is the margin for the cost a
		// cache cannot remove — cold transform of a Next route under a saturated worker pool.
		//
		// Deliberately NOT huge. An over-generous per-test budget is how @repo/ui lost the ability to
		// report WHICH assertion hung (#1402): tight enough that a real hang still fails fast, wide
		// enough that honest work is never guillotined.
		testTimeout: 20_000,
		css: false,
		coverage: {
			provider: "v8",
			// text → terminal, html → local browse, lcov + json-summary → the CI coverage badge.
			// "json" writes coverage-final.json — the RAW statement map, and the artefact the
			// coverage ratchet (scripts/ts-coverage.mjs) measures. It is in vitest's DEFAULT
			// reporter set, but naming any `reporter` array REPLACES that default, so it has to
			// be listed explicitly here. json-summary stays for scripts/coverage-badge.mjs.
			reporter: ["text", "html", "lcov", "json-summary", "json"],
			reportsDirectory: "./coverage",
			// Scope to our business LOGIC — the layer unit/action tests target. Presentational
			// components (components/**) are intentionally excluded: UI is covered by the focused
			// @repo/ui component tests + e2e, so counting ~24k untested view lines here would make
			// the badge read a misleadingly low number. (The component tests still run.)
			//
			// These globs are NOT anchored at this directory, and since vitest 4 that matters.
			// Vitest 4 matches `include` against each file's ABSOLUTE path with picomatch
			// `contains: true`, so `lib/**` matches any loaded file with a `lib/` segment anywhere
			// in its path. Vitest 3 matched root-relative paths. The one file set this changed on
			// #5048 is `scripts/lib/**`, which tests/ imports, so it is now measured as its own
			// directory. That widens what is measured and hides nothing, so it is accepted rather
			// than excluded. Untested files are still found by a glob rooted here, so an untested
			// file under some other `lib/` directory stays out of the measurement.
			include: ["lib/**", "app/server/actions/**"],
			// EVERY entry below also has an entry in ./coverage-exclusions.yaml, and the two are
			// checked against each other in both directions by `pnpm check:coverage-exclusions`.
			// The comments here are the argument; the manifest is the CLAIM, and the guard re-reads
			// each named suite's imports rather than trusting the prose. #3262 exists because one of
			// these comments was wrong for eight weeks and nothing could tell.
			exclude: [
				"**/*.d.ts",
				"lib/db/migrations/**",
				"lib/db/seed/**",
				"**/*.config.*",
				"tests/**",
				// WAS: "Mid-refactor: the spec→project rework is in flight … the same skip we apply
				// to their tests … re-include + cover once the refactor lands."
				//
				// The refactor landed. `app/server/actions/specs.ts` and `.../zones.ts` were
				// deleted by 18f6b55e on 2026-06-30 — so two of these globs had been excluding
				// NOTHING for eight weeks, which is why an exclusion that matches zero files has
				// to be an error rather than a shrug.
				//
				// And the parenthetical was never true. `tests/lib/scanner/{schema,
				// suggest-bindings,to-project,to-project-services}.test.ts` and
				// `tests/lib/stores/use-canvas-store-{containers,keyless}.test.ts` were not
				// skipped — they ran on every PR, importing `@/lib/scanner/*` and the canvas
				// store directly (that store is now `lib/canvas/store/`, #7129). Their coverage
				// was being computed by v8 and then discarded by this scope. So the badge was not merely excluding
				// untested code; it was throwing away tests that were already passing.
				//
				// `lib/scanner/**` and `use-canvas-store.ts` were re-included first, and CI measured
				// the console at 67.09% -> 67.29% — it went UP, because their tests were already
				// running and this scope was discarding the result.
				//
				// The last three — lib/ai/tools/scanner.ts, app/server/actions/scanner.ts and
				// app/server/actions/clusters.ts — are re-included now, and they are the opposite
				// case: nothing EXECUTES any of them, so measuring them moves the number DOWN. They
				// were split out precisely so the two directions would be separately attributable
				// rather than netting out inside one commit.
				//
				// "nothing executes them" rather than "no test names them", because two of the
				// three ARE named — `tests/lib/ai/tools/registry.test.ts:23,29` and
				// `read.test.ts:18,46`, four times, including a literal
				// `import { getClusters } from "@/app/server/actions/clusters"`. Every one of those
				// is a `vi.mock`, which REPLACES the module, so the real code never runs and v8
				// records nothing for it. The distinction matters for whoever closes the gap: the
				// remedy is a test that exercises these modules, and adding another `vi.mock`
				// would satisfy "a test names it" while changing the coverage by zero.
				//
				// Publishing that drop is the point. An exclusion that keeps untested code out of
				// the denominator does not make the code tested, it makes the badge wrong; and the
				// ratchet (#2649) can only hold a floor under surface it can see. There is nothing
				// left here to re-include as a WHOLE FILE. Per EXPORT there is: 24 of the 79 runtime
				// exports the entries below hide are carried by no test at all, and they are recorded
				// one by one in ./coverage-exclusions.yaml under `baseline:`, where they are
				// shrink-only. "Every remaining exclusion is a tier-separation claim with a named
				// suite behind it" was the true-sounding version of that, and it was false by 24.
				// Real-SQL modules verified by the integration tier (tests/integration/*, real
				// Postgres) — mocked unit tests can't exercise their WHERE/joins/CTEs, so they're
				// scoped to that tier and excluded from the unit badge (same tier-separation as
				// e2e-covered components).
				//
				// `lib/queries/**` USED TO BE ONE GLOB, and the claim it carried — "Each has a green
				// integration suite" — was true of six of its twelve files and false of the other
				// six. Measured by which suite actually names each module:
				//
				//   named by an integration suite   classification 2 · cluster-for-env 1 ·
				//                                   evidence 1 · projects 1 · runner-usage 3 ·
				//                                   usage-counts 3
				//   named by NONE                   capabilities · cli-config ·
				//                                   project-components-read · runner-capabilities ·
				//                                   signing · support
				//
				// Three of the six unproven ones have UNIT tests whose coverage this exclusion was
				// then discarding — against a rationale that says mocked unit tests cannot exercise
				// this code. And the hole was not academic: cli-config.ts was covered by nothing at
				// all, and was hiding a real defect (#2663 — an unordered LIMIT 1 over a non-unique
				// project_name, reachable from three authenticated CLI routes).
				//
				// So the glob is SPLIT rather than dropped. A directory-wide exclusion is precisely
				// how six unproven files hid behind six proven ones: one line asserted twelve
				// things, and nobody could see which of them were true. Per-file entries make each
				// claim separately checkable and separately falsifiable.
				"lib/queries/classification.ts",
				"lib/queries/cluster-for-env.ts",
				"lib/queries/evidence.ts",
				"lib/queries/evidence-export.ts",
				"lib/queries/projects.ts",
				"lib/queries/runner-usage.ts",
				"lib/queries/usage-counts.ts",
				"lib/billing/ai-quota.ts",
				"lib/evidence/pending-exception.ts",
				"lib/billing/queries.ts",
				"lib/fleet/queue.ts",
				"lib/fleet/pools-db.ts",
				"lib/authz/postgres-rbac-pdp.ts",
				"lib/authz/seed.ts",
				// B2c reconcilers: real-SQL convergence and reap verified by tests/integration/
				// reconcile-b2c.test.ts (real Postgres). The loop host + heartbeat seam stay in scope
				// (unit-covered by tests/lib/reconcile/*).
				"lib/reconcile/converge.ts",
				"lib/reconcile/reap.ts",
				// CORRECTED by #3262. This line used to say reconcile-b2c.test.ts verifies "GC" too.
				// It does not: that suite never imports `@/lib/reconcile/gc`, and its retention-GC
				// tests call the SQL directly (`select public.gc_job_logs(...)`), so the TypeScript
				// wrappers never execute. gc.ts is PARTLY proven — `gcAuthzActivityLog` is executed by
				// tests/integration/authz-activity-{gc,worm}.test.ts — and `gcJobLogs`/`gcFleetActions`
				// are executed by nothing at all; their only test reference is a `vi.mock` in
				// tests/lib/reconcile/loop.test.ts, which REPLACES the module so the real code never
				// runs. Its FOURTH export, `EFFECTIVE_RETENTION_DAYS`, is named by no test at all —
				// production reads it from lib/retention/health.ts. All three halves are recorded in
				// coverage-exclusions.yaml, one under tier_separation and two under baseline, where
				// they are shrink-only. (Three, not two: "gc.ts's three exports" was itself an
				// off-by-one in the first draft of this correction.)
				"lib/reconcile/gc.ts",
				// ADR 0003 slice 5's claim state machine: four service-role transactions (acceptance,
				// heartbeat, finalize, expiry) whose locks and compare-and-sets only real Postgres can
				// race — tests/integration/agent-turn-claims.test.ts. Its pure guards are unit-tested
				// (tests/lib/agent/turn-claims.test.ts), and are excluded with the file they live in.
				"lib/agent/turn-claims.ts",
				// BYOC B2.3 probe dispatch + ingest/query: real-SQL, verified by tests/integration/
				// probes-b23.test.ts. The pure scheduler (lib/probes/schedule.ts) stays in scope,
				// unit-covered by tests/lib/probes/schedule.test.ts.
				"lib/probes/dispatch.ts",
				"lib/probes/persistence.ts",
			],
			// Thresholds are report-only for now; ratchet up as suites land (see TESTING.md).
		},
	},
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "."),
			// `server-only` throws under Vitest; alias to an empty stub so server-only-importing
			// modules (lib/billing/ai-guard, ai-quota, lib/queries/*) are unit-testable.
			"server-only": path.resolve(__dirname, "tests/integration/server-only-stub.ts"),
		},
	},
});
