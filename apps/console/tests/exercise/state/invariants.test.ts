// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// THE INVARIANTS I1–I10 AS A REGISTRY THAT IS ITSELF A TEST (PX-L5, #9383; spec §4.4).
//
// "Each is a test, not prose." The spec's ten invariants are listed below with the test that checks
// each, by file and by the text the test carries (its `[In]` tag, or the title of a test that predates
// this registry). This file fails when
//
//   * an invariant names no test and no follow-up issue — a gap must be visible, never silent;
//   * a named test file is gone, or no longer carries the text — a renamed test does not quietly drop
//     an invariant;
//   * an invariant marked EXPECTED TO FAIL does not name its finding in the test that encodes it — the
//     expectation has to be traceable to the issue that will remove it.
//
// What each tier means: `pure` runs on every PR (unit job), `db` runs against real Postgres in the
// integration job and nightly (.github/workflows/exercise-state-nightly.yml), `api` is the nightly
// API tier (test/exercise/state/api/, #9427): seeded user-action sequences against the ephemeral
// console, read back after every step. An `api` file is named relative to apps/console.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DB_ACTORS } from "./invariants-db";

const CONSOLE = path.resolve(__dirname, "../../..");

interface Check {
	/** The tier the check runs in. */
	readonly tier: "pure" | "db" | "api";
	/** The test file, relative to apps/console. */
	readonly file: string;
	/** Text the file must contain: the invariant's tag, or the title of the test that checks it. */
	readonly contains: string;
}

interface Invariant {
	readonly id: string;
	/** The spec's wording, abridged. */
	readonly statement: string;
	readonly checks: readonly Check[];
	/** Set when the invariant is known to fail today: the finding that tracks it. */
	readonly expectedFail?: string;
	/** Set when no tier checks it yet: the issue that will. */
	readonly followUp?: string;
}

const INVARIANTS: readonly Invariant[] = [
	{
		id: "I1",
		statement: "A terminal job status (SUCCESS FAILED CANCELLED) never changes.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/job-model.test.ts", contains: "[I1]" },
			{ tier: "db", file: "tests/integration/exercise-state-job.test.ts", contains: "[I1]" },
			// The promotion machine (#9493): a terminal promotion never moves either.
			{ tier: "pure", file: "tests/exercise/state/promotion-model.test.ts", contains: "[I1]" },
			{ tier: "db", file: "tests/integration/exercise-state-promotion.test.ts", contains: "[I1]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I1]" },
		],
	},
	{
		id: "I2",
		statement: "At most one in-flight job mutates one environment's state at a time.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/environment-model.test.ts", contains: "I2:" },
			{ tier: "db", file: "tests/integration/exercise-state-environment.test.ts", contains: "[I2]" },
			{ tier: "db", file: "tests/integration/exercise-state-job.test.ts", contains: "[I2]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I2]" },
		],
	},
	{
		id: "I3",
		statement: "RELEASED and DESTROYED accept no deploy without a fresh enqueue from a legal state; RELEASED accepts nothing.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/environment-model.test.ts", contains: "I3:" },
			{ tier: "db", file: "tests/integration/exercise-state-environment.test.ts", contains: "[I3]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I3]" },
		],
	},
	{
		id: "I4",
		statement: "No apply or destroy job starts without a consumed approval bound to that plan digest.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/apply-approval-model.test.ts", contains: "[I4]" },
			{ tier: "db", file: "tests/integration/exercise-state-approval.test.ts", contains: "[I4]" },
			// A promotion's deploy is bound to its approval and plan digest the same way (#9493).
			{ tier: "pure", file: "tests/exercise/state/promotion-model.test.ts", contains: "[I4]" },
			{ tier: "db", file: "tests/integration/exercise-state-promotion.test.ts", contains: "[I4]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I4]" },
		],
	},
	{
		id: "I5",
		statement: "Every in-flight job eventually reaches a terminal status within its ceiling, including after its runner is killed.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/job-model.test.ts", contains: "[I5]" },
			{ tier: "db", file: "tests/integration/exercise-state-job.test.ts", contains: "[I5]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I5]" },
		],
	},
	{
		id: "I6",
		statement: "What the console, the CLI and MCP each report for one environment at one instant agrees.",
		// The console's read (`environments.overview`) and the CLI's wire against the database. The MCP
		// leg (`get_resource`) needs an OAuth access token no harness mints yet; see the driver's header.
		checks: [
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I6]" },
		],
	},
	{
		id: "I7",
		statement: "A status the UI renders as not deployed has no live cluster behind it.",
		checks: [{ tier: "pure", file: "tests/exercise/state/environment-model.test.ts", contains: "I7" }],
	},
	{
		id: "I8",
		statement: "No component is ACTIVE under an environment that is DESTROYED.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/component-model.test.ts", contains: "[I8]" },
			{ tier: "db", file: "tests/integration/exercise-state-environment.test.ts", contains: "[I8]" },
			{ tier: "db", file: "tests/integration/exercise-state-component.test.ts", contains: "[I8]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I8]" },
		],
	},
	{
		id: "I9",
		statement: "A cancelled job the runner nonetheless finished is flagged as orphan risk, never silently SUCCESS.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/job-model.test.ts", contains: "[I9]" },
			{ tier: "db", file: "tests/integration/exercise-state-job.test.ts", contains: "[I9]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I9]" },
		],
	},
	{
		id: "I10",
		statement: "Every refusal of an illegal event is a 409 with the transition context, never a 500.",
		checks: [
			{ tier: "pure", file: "tests/exercise/state/invariants-i10.test.ts", contains: "[I10]" },
			{ tier: "pure", file: "tests/api/jobs/status-route.test.ts", contains: "answers 409 when the RPC refuses the post for ownership" },
			{ tier: "db", file: "tests/integration/exercise-state-job.test.ts", contains: "JOB_NOT_OWNED_SQLSTATE" },
			// #9468: an event that ends a job its runner still holds is one the heartbeat tells it to stop.
			{ tier: "pure", file: "tests/exercise/state/job-model.test.ts", contains: "[I10]" },
			{ tier: "api", file: "../../test/exercise/state/api/driver.mts", contains: "[I10]" },
		],
	},
];

describe("the state-machine invariants I1–I10", () => {
	it("are exactly the spec's ten, in order", () => {
		expect(INVARIANTS.map((i) => i.id)).toEqual(Array.from({ length: 10 }, (_, n) => `I${n + 1}`));
	});

	it.each(INVARIANTS)("$id is checked by a test, or names the issue that will check it", (inv) => {
		expect(inv.checks.length > 0 || inv.followUp !== undefined, `${inv.id} has no test and no follow-up`).toBe(true);
		for (const c of inv.checks) {
			const abs = path.join(CONSOLE, c.file);
			expect(existsSync(abs), `${inv.id}: ${c.file} is gone`).toBe(true);
			expect(readFileSync(abs, "utf8"), `${inv.id}: ${c.file} no longer carries ${c.contains}`).toContain(c.contains);
		}
		if (inv.expectedFail) {
			const issue = inv.expectedFail.replace(/^.*\/issues\//, "#");
			const named = inv.checks.some((c) => {
				const text = readFileSync(path.join(CONSOLE, c.file), "utf8");
				return text.includes(inv.expectedFail ?? "") || text.includes(issue);
			});
			expect(named, `${inv.id} is expected to fail but no test names ${inv.expectedFail}`).toBe(true);
		}
	});

	it("holds the database tier to the spec's ceiling of 16 concurrent actors", () => {
		// Spec §4.4: "the database tier must hold under 16 concurrent actors". Every db-tier check races
		// through the shared DB_ACTORS, so lowering the number in one place cannot quietly weaken a file.
		expect(DB_ACTORS).toBe(16);
		const dbFiles = new Set(INVARIANTS.flatMap((i) => i.checks.filter((c) => c.tier === "db").map((c) => c.file)));
		for (const file of dbFiles) {
			expect(readFileSync(path.join(CONSOLE, file), "utf8"), `${file} does not race through DB_ACTORS`).toContain("DB_ACTORS");
		}
	});

	it("keeps the never-dropped four (I1–I4) on the pure or database tier", () => {
		// Spec §8: I1–I4 are never cut. They may not live only in the nightly API tier.
		for (const id of ["I1", "I2", "I3", "I4"]) {
			const inv = INVARIANTS.find((i) => i.id === id);
			expect(inv?.checks.some((c) => c.tier !== "api"), `${id}`).toBe(true);
		}
	});
});
