// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cluster upgrade tables hold the version read-back's closed vocabularies as CHECK constraints
// generated from the lists in lib/db/schema/upgrades.ts. This holds those lists equal to the Go
// reader's (packages/core/upgrade/readback), through the fixture its vocabulary_fixture_test.go writes
// from the reader itself, and equal to the console's read-back parser (lib/clusters/version-readback.ts)
// — so the three copies are one set, and a word added on any side without the others fails here. It
// also holds each CHECK constraint to the list it was generated from, and the index predicates to the
// live and waiting state lists.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { versionReadbackSchema } from "@/lib/clusters/version-readback";
import {
	clusterUpgradeRuns,
	clusterUpgradeStages,
	READBACK_DRIFT_STATUSES,
	READBACK_METHODS,
	READBACK_STATES,
	READBACK_SUPPORT_SOURCES,
	UPGRADE_PREFLIGHT_OUTCOMES,
	UPGRADE_RUN_KINDS,
	UPGRADE_RUN_LIVE_STATES,
	UPGRADE_RUN_STATES,
	UPGRADE_RUN_WAITING_STATES,
	UPGRADE_STAGE_FINAL_STATES,
	UPGRADE_STAGE_KINDS,
	UPGRADE_STAGE_STATES,
} from "@/lib/db/schema";
import type { UpgradePreflightFinding } from "@/types/jsonb.types";

const FIXTURE = join(__dirname, "../../../../../packages/core/upgrade/readback/testdata/vocabulary.json");

const fixture = z
	.object({
		state: z.array(z.string()),
		drift: z.array(z.string()),
		support_source: z.array(z.string()),
		method: z.array(z.string()),
	})
	.parse(JSON.parse(readFileSync(FIXTURE, "utf8")));

type Table = Parameters<typeof getTableConfig>[0];

/** The SQL text of a drizzle SQL object, raw chunks joined. */
function sqlText(value: { queryChunks: unknown[] }): string {
	return value.queryChunks.map((c) => (typeof c === "object" && c !== null && "value" in c ? String(c.value) : "")).join("");
}

/** The SQL text of one named CHECK constraint on a table. */
function checkSql(table: Table, name: string): string {
	const found = getTableConfig(table).checks.find((c) => c.name === name);
	if (!found) throw new Error(`no check ${name}`);
	return sqlText(found.value);
}

/** The WHERE predicate of one named index on a table. */
function indexWhere(table: Table, name: string): string {
	const found = getTableConfig(table).indexes.find((i) => i.config.name === name);
	if (!found?.config.where) throw new Error(`no partial index ${name}`);
	return sqlText(found.config.where);
}

/** The quoted members of the first `IN (…)` in a SQL text, in order. */
function inMembers(text: string): string[] {
	const m = /IN \(([^)]*)\)/.exec(text);
	if (!m) throw new Error(`no IN list in ${text}`);
	return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** Every key of the finding shape, optional ones included: TypeScript refuses a missing or extra key. */
const FINDING_KEYS: Required<UpgradePreflightFinding> = {
	check: "",
	outcome: "pass",
	code: "",
	subject: "",
	evidence_ref: "",
	acknowledged_by: "",
	acknowledged_at: "",
};

describe("the upgrade tables' read-back vocabularies are the Go reader's", () => {
	it.each([
		["state", READBACK_STATES, fixture.state],
		["drift", READBACK_DRIFT_STATUSES, fixture.drift],
		["support source", READBACK_SUPPORT_SOURCES, fixture.support_source],
		["method", READBACK_METHODS, fixture.method],
	] as const)("%s equals the Go list, in Go's order", (_name, ts, go) => {
		expect(go.length).toBeGreaterThan(0);
		expect([...ts]).toEqual(go);
	});

	it("and the console's read-back parser accepts exactly the same words", () => {
		const shape = versionReadbackSchema.shape;
		expect(shape.state.options).toEqual([...READBACK_STATES]);
		expect(shape.drift.shape.status.options).toEqual([...READBACK_DRIFT_STATUSES]);
		const support = shape.support.unwrap();
		expect(support.shape.source.options).toEqual([...READBACK_SUPPORT_SOURCES]);
	});
});

describe("each CHECK is generated from its list", () => {
	it.each([
		[clusterUpgradeRuns, "cluster_upgrade_runs_kind", UPGRADE_RUN_KINDS],
		[clusterUpgradeRuns, "cluster_upgrade_runs_state", UPGRADE_RUN_STATES],
		[clusterUpgradeRuns, "cluster_upgrade_runs_from_version_method", READBACK_METHODS],
		[clusterUpgradeRuns, "cluster_upgrade_runs_from_drift", READBACK_DRIFT_STATUSES],
		[clusterUpgradeRuns, "cluster_upgrade_runs_to_version_source", READBACK_SUPPORT_SOURCES],
		[clusterUpgradeRuns, "cluster_upgrade_runs_finished_when_final", UPGRADE_RUN_LIVE_STATES],
		[clusterUpgradeStages, "cluster_upgrade_stages_kind", UPGRADE_STAGE_KINDS],
		[clusterUpgradeStages, "cluster_upgrade_stages_state", UPGRADE_STAGE_STATES],
		[clusterUpgradeStages, "cluster_upgrade_stages_read_back_state", READBACK_STATES],
		[clusterUpgradeStages, "cluster_upgrade_stages_read_back_method", READBACK_METHODS],
		[clusterUpgradeStages, "cluster_upgrade_stages_finished_when_final", UPGRADE_STAGE_FINAL_STATES],
	] as const)("%#: %s", (table, name, list) => {
		expect(inMembers(checkSql(table, name))).toEqual([...list]);
	});

	it("the pre-flight findings CHECK names every outcome, and the finding shape has the keys the CHECK reads", () => {
		const text = checkSql(clusterUpgradeRuns, "cluster_upgrade_runs_preflight_findings_shape");
		const outcomes = [...text.matchAll(/@\.outcome == "([a-z]+)"/g)].map((m) => m[1]);
		expect(outcomes).toEqual([...UPGRADE_PREFLIGHT_OUTCOMES]);
		expect(text).toContain("IS TRUE");
		const keys = Object.keys(FINDING_KEYS);
		expect(keys).toContain("check");
		expect(keys).toContain("outcome");
		const outcome: UpgradePreflightFinding["outcome"] = FINDING_KEYS.outcome;
		expect(UPGRADE_PREFLIGHT_OUTCOMES).toContain(outcome);
	});
});

describe("the index predicates are the state lists", () => {
	it("one live run per cluster covers every live state", () => {
		expect(inMembers(indexWhere(clusterUpgradeRuns, "uq_cluster_upgrade_runs_live"))).toEqual([...UPGRADE_RUN_LIVE_STATES]);
	});

	it("the waiting index covers the live states that wait on a person", () => {
		expect(inMembers(indexWhere(clusterUpgradeRuns, "idx_cluster_upgrade_runs_waiting"))).toEqual([...UPGRADE_RUN_WAITING_STATES]);
		for (const s of UPGRADE_RUN_WAITING_STATES) expect(UPGRADE_RUN_LIVE_STATES).toContain(s);
	});

	it("every live and final state is a run state, and none is both", () => {
		const final = UPGRADE_RUN_STATES.filter((s) => !UPGRADE_RUN_LIVE_STATES.some((l) => l === s));
		expect(final).toEqual(["succeeded", "failed", "refused", "abandoned", "rolled_back"]);
		for (const s of UPGRADE_STAGE_FINAL_STATES) expect(UPGRADE_STAGE_STATES).toContain(s);
	});
});
