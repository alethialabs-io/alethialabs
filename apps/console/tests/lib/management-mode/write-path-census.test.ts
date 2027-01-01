// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// EVERY WAY TO WRITE A PROJECT'S COMPONENT TABLES PASSES THE MANAGEMENT-MODE GATE (decision M18).
//
// In a git-managed project the only writer of the component tables is the sync; every other write is
// refused by `assertComponentWritable` / `guardComponentWrite` (lib/management-mode/gate.ts). This
// test reads the console's source (write-path-census.ts says how, and what it cannot see) and fails
// when a write to a component table is reachable from an entry point — a route handler, a page, a
// server action a client imports — without passing one of them.
//
// A write path that is not a design edit is EXEMPT, by unit, with its reason below. Both directions
// are checked: an exemption must still name a unit that exists and still leads to a write, so an
// entry cannot outlive the code it excused.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CensusSource, runCensus } from "./write-path-census";

/** apps/console. */
const CONSOLE = join(__dirname, "..", "..", "..");

/** The directories the console's code lives in. Tests and scripts are not write paths a user reaches. */
const SOURCE_ROOTS = ["app", "lib", "components", "hooks"];

const TABLES_FILE = "lib/db/schema/project-components.ts";

/** Tables in the components schema file that are not components. */
const NOT_COMPONENTS = [
	// The staged rows: what a git-managed project ACCEPTS, and what a change pull request renders from.
	"projectChanges",
	// The audit trail of writes, not a part of the design.
	"auditLog",
];

const GATES = [
	"lib/management-mode/gate.ts#assertComponentWritable",
	"lib/management-mode/gate.ts#guardComponentWrite",
];

/** Why a write path that reaches a component table is not refused in a git-managed project. */
type ExemptionKind =
	/** A job or scan reporting what happened — status, outputs, scan results, health, a bump's state.
	 * The spec keeps status in the database; these are not design edits. */
	| "runtime"
	/** Writes the components of a project being created, which is UI-managed until a switch flips it. */
	| "create"
	/** The local demo seed, never a request path. */
	| "seed";

/** The exempt units, `file#unit`, each with its kind and reason. */
const EXEMPT: Readonly<Record<string, { kind: ExemptionKind; reason: string }>> = {
	"app/server/actions/byo-charts.ts#scanByoChart": {
		kind: "runtime",
		reason: "queues a chart scan and marks the chart's scan state; the chart's settings are not written",
	},
	"app/server/actions/byo-iac.ts#scanIacSource": {
		kind: "runtime",
		reason: "queues an IaC scan and marks the source's scan state",
	},
	"app/server/actions/missing-cluster.ts#markDestroyed": {
		kind: "runtime",
		reason: "records that a cluster is gone from the cloud — a status, not a design change",
	},
	"lib/addons/chart-scan-finalize.ts#finalizeChartScan": {
		kind: "runtime",
		reason: "stores a finished chart scan's results",
	},
	"lib/addons/gitops-bump/service.ts#actorScopedBumpStore": {
		kind: "runtime",
		reason: "records a GitOps bump pull request's state on the add-on row (gitops_bump), nothing else",
	},
	"lib/addons/iac-scan-finalize.ts#finalizeIacScan": {
		kind: "runtime",
		reason: "stores a finished IaC scan's results",
	},
	"lib/addons/inspection-persistence.ts#recordAddonHealth": {
		kind: "runtime",
		reason: "stores an add-on's observed health",
	},
	"lib/git/rescan/store.ts#recordScannedSha": {
		kind: "runtime",
		reason: "records the commit a re-scan read (last_scanned_sha) on the source row; the source's settings are not written",
	},
	"lib/jobs/finalize-build.ts#finalizeBuild": {
		kind: "runtime",
		reason: "stores a finished BUILD's image references and status",
	},
	"lib/jobs/finalize-deployment.ts#finalizeDeployment": {
		kind: "runtime",
		reason: "stores a finished DEPLOY or DESTROY's outputs and statuses",
	},
	"lib/jobs/finalize-deployment.ts#setIacSourceStatus": {
		kind: "runtime",
		reason: "stores an IaC source's run status",
	},
	"lib/cli/create-cluster-shape.ts#insertCreateTimeClusters": {
		kind: "create",
		reason: "the cluster shape of a project the CLI is creating",
	},
	"lib/projects/create.ts#createProjectFromRequest": {
		kind: "create",
		reason: "the first design of a new project (every create surface: console, assistant, MCP, CLI)",
	},
	"lib/seed/builders.ts#seedComponents": {
		kind: "seed",
		reason: "the demo seed (scripts/seed-demo.ts)",
	},
};

/** Every .ts/.tsx under the source roots, as census sources. */
function readSources(): CensusSource[] {
	const out: CensusSource[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(join(CONSOLE, dir))) {
			if (name === "node_modules") continue;
			const path = `${dir}/${name}`;
			if (statSync(join(CONSOLE, path)).isDirectory()) walk(path);
			else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) {
				out.push({ path, text: readFileSync(join(CONSOLE, path), "utf8") });
			}
		}
	};
	for (const root of SOURCE_ROOTS) walk(root);
	return out;
}

const census = runCensus(readSources(), {
	tablesFile: TABLES_FILE,
	notComponents: NOT_COMPONENTS,
	gates: GATES,
	exempt: new Set(Object.keys(EXEMPT)),
});

describe("component-table write paths", () => {
	it("every write reachable from an entry point passes the management-mode gate", () => {
		const report = census.uncovered.map(
			({ site, chain }) => `${site.method}(${site.table}) at ${site.unit}:${site.line}\n    via ${chain.join("\n     -> ")}`,
		);
		expect(report, "a component-table write path that skips the gate (call assertComponentWritable / guardComponentWrite, or exempt it here with a reason)").toEqual([]);
	});

	it("every exemption still names a unit that leads to a write", () => {
		const stale = Object.keys(EXEMPT).filter((unit) => !census.units.has(unit) || !census.reachesWrite.has(unit));
		expect(stale, "exemptions whose unit is gone or no longer writes a component table").toEqual([]);
	});

	it("an exempted unit does not also call the gate", () => {
		const both = Object.keys(EXEMPT).filter((unit) => census.gated.has(unit));
		expect(both, "gated units listed as exempt — drop the exemption").toEqual([]);
	});

	it("is not blind: it sees the writers the design paths are known to reach", () => {
		const writers = new Set(census.sites.map((s) => s.unit));
		const unseen = [
			"lib/projects/write-components.ts#writeComponents",
			// The design write's rename step (#10694, which retired clearComponents' delete-everything for an
			// upsert by identity; its deletes of what a design removed are writeComponents' own sites).
			"lib/projects/write-components.ts#renameRow",
			"lib/cli/project-components.ts#updateProjectComponent",
			"lib/cli/project-components.ts#deleteProjectComponent",
			"app/server/actions/addons.ts#enableAddon",
		].filter((unit) => !writers.has(unit));
		expect(unseen).toEqual([]);
		// A mutating CLI route's body is its `handle<Method>` function: the exported method is
		// `withCliIdempotency(handle<Method>)` (lib/cli/idempotency.ts), which references it.
		const ungated = [
			"app/api/cli/projects/[id]/design/route.ts#handlePost",
			"app/api/cli/projects/[id]/components/[kind]/route.ts#handlePost",
			"app/api/cli/projects/[id]/components/[kind]/route.ts#handleDelete",
			"app/api/cli/projects/[id]/components/[kind]/[name]/route.ts#handlePatch",
			"app/api/cli/projects/[id]/components/[kind]/[name]/route.ts#handleDelete",
			"app/server/actions/staged-changes.ts#applyStagedChanges",
			"app/server/actions/projects.ts#duplicateEnvironment",
			"lib/git/pr-loop/candidate-writes.ts#applyCandidateWrites",
		].filter((unit) => !census.gated.has(unit));
		expect(ungated).toEqual([]);
	});

	it("staging is NOT gated: staged rows are what a git-managed project accepts", () => {
		expect(census.gated.has("app/server/actions/staged-changes.ts#stageChanges")).toBe(false);
		expect(census.gated.has("app/server/actions/staged-changes.ts#discardStagedChanges")).toBe(false);
	});
});

// The instrument itself, on sources small enough to read: each case is one way a write path could
// slip past, and the census must say so.
describe("the census", () => {
	const TABLES = `import { pgTable } from "drizzle-orm/pg-core";
export const projectNetwork = pgTable("project_network", {});
export const projectChanges = pgTable("project_changes", {});`;
	const GATE = `export async function assertComponentWritable() {}
export async function guardComponentWrite() {}`;
	const BARREL = `export * from "./components";`;

	/** Runs the census over the fixed schema and gate plus `extra` files. */
	function run(extra: Record<string, string>, exempt: string[] = []) {
		const sources: CensusSource[] = [
			{ path: "lib/db/schema/components.ts", text: TABLES },
			{ path: "lib/db/schema/index.ts", text: BARREL },
			{ path: "lib/gate.ts", text: GATE },
			...Object.entries(extra).map(([path, text]) => ({ path, text })),
		];
		return runCensus(sources, {
			tablesFile: "lib/db/schema/components.ts",
			notComponents: ["projectChanges"],
			gates: ["lib/gate.ts#assertComponentWritable", "lib/gate.ts#guardComponentWrite"],
			exempt: new Set(exempt),
		});
	}

	it("flags a route that writes a component table without the gate", () => {
		const r = run({
			"app/route.ts": `import { projectNetwork } from "@/lib/db/schema";
export async function POST() { await db.insert(projectNetwork).values({}); }`,
		});
		expect(r.uncovered.map((u) => u.site.unit)).toEqual(["app/route.ts#POST"]);
	});

	it("passes the same route once it calls the gate", () => {
		const r = run({
			"app/route.ts": `import { projectNetwork } from "@/lib/db/schema";
import { guardComponentWrite } from "@/lib/gate";
export async function POST() { await guardComponentWrite(); await db.insert(projectNetwork).values({}); }`,
		});
		expect(r.uncovered).toEqual([]);
	});

	it("follows a helper to its callers, and flags the one caller that skips the gate", () => {
		const r = run({
			"lib/write.ts": `import * as schema from "@/lib/db/schema";
export async function writeIt(tx) { await tx.delete(schema.projectNetwork); }`,
			"app/a.ts": `import { writeIt } from "@/lib/write";
import { assertComponentWritable as gate } from "../lib/gate";
export async function gated(tx) { await gate(); await writeIt(tx); }`,
			"app/b.ts": `import { writeIt as w } from "@/lib/write";
export const ungated = async (tx) => w(tx);`,
		});
		expect(r.uncovered.map((u) => u.chain)).toEqual([["app/b.ts#ungated", "lib/write.ts#writeIt"]]);
	});

	it("follows a client component's import of a server action", () => {
		const r = run({
			"app/actions.ts": `"use server";
import { projectNetwork } from "@/lib/db/schema";
export async function save(tx) { await tx.update(projectNetwork).set({}); }`,
			"components/card.tsx": `"use client";
import { save } from "@/app/actions";
export function Card() { return <button onClick={() => save()} />; }`,
		});
		expect(r.uncovered.map((u) => u.chain)).toEqual([["components/card.tsx#Card", "app/actions.ts#save"]]);
	});

	it("counts the kind registry's table handle as a component table", () => {
		const r = run({ "app/route.ts": `export async function DELETE() { await db.delete(def.table); }` });
		expect(r.uncovered.map((u) => u.site.table)).toEqual(["<registry>.table"]);
	});

	it("does not count the staged rows, and stops at an exempt unit", () => {
		const r = run(
			{
				"app/stage.ts": `import { projectChanges, projectNetwork } from "@/lib/db/schema";
export async function stage(tx) { await tx.insert(projectChanges).values({}); }
export async function finalize(tx) { await tx.update(projectNetwork).set({}); }`,
			},
			["app/stage.ts#finalize"],
		);
		expect(r.sites.map((s) => s.unit)).toEqual(["app/stage.ts#finalize"]);
		expect(r.uncovered).toEqual([]);
	});

	it("does not read a type position as a reference", () => {
		const r = run({
			"lib/write.ts": `import { projectNetwork } from "@/lib/db/schema";
export async function writeIt(tx) { await tx.insert(projectNetwork).values({}); }`,
			"app/gated.ts": `import { writeIt } from "@/lib/write";
import { guardComponentWrite } from "@/lib/gate";
export async function run() { await guardComponentWrite(); await writeIt(); }`,
			"app/types.ts": `import { writeIt } from "@/lib/write";
export type Args = Parameters<typeof writeIt>;
export function describe(x: Args) { return x; }`,
		});
		expect(r.uncovered).toEqual([]);
	});
});
