// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The COMPONENT machine, model-tested (PX-L5b, #9388; spec §4.4 step 2, ruling D6). Pure: no database.
//
// The component table (lib/state-machines/component.ts) fires every event from every state: the
// column carries no guard of its own, the environment's CAS is the guard. So the machine is tested
// in two halves:
//
//   * ALONE — the table is well-formed over its enum, agrees with reference rules written below, and
//     answers 1 000 seeded sequences; UPDATING, which nothing writes, stays unwritten.
//   * COUPLED TO THE ENVIRONMENT — invariant I8, "no component is ACTIVE under an environment that is
//     DESTROYED". The coupling is NOT restated by hand: which columns a deploy can leave ACTIVE, and
//     which columns each path to DESTROYED marks, are read from the write-site census
//     (scripts/exercise/state-census.mjs) — i.e. from the code. 1 000 seeded sequences of environment
//     events (ENV_TRANSITIONS, legal and illegal) then drive both machines at once, and I8 is checked
//     after every step.
//
// "Mark as destroyed" (app/server/actions/missing-cluster.ts) is the second path to DESTROYED, and it
// does NOT mark every column DESTROYED (#9466): its evidence is about the cluster, so what ran in the
// cluster is marked DESTROYED and a managed service or a BYO module still claiming to exist is moved
// to FAILED ("may still exist"). Both sets are read from the census; I8 holds when together they
// cover every column a deploy can leave ACTIVE.
//
// Every failure prints its seed and a shrunk sequence. Replay one with EXERCISE_STATE_SEED=<seed>
// EXERCISE_STATE_SEQUENCES=1.

import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));

import { ENV_TRANSITIONS } from "@/lib/db/env-status";
import { type ComponentStatus, componentStatus, type ProjectStatus } from "@/lib/db/schema/enums";
import {
	COMPONENT_EVENTS,
	COMPONENT_MACHINE,
	COMPONENT_UNWRITTEN,
	type ComponentEvent,
	componentEventForHealth,
	componentTarget,
} from "@/lib/state-machines/component";
import { ENVIRONMENT_MACHINE, type EnvironmentEvent } from "@/lib/state-machines/environment";
import {
	describeFailure,
	enabledEvents,
	eventsOf,
	machineProblems,
	reachableStates,
	runModel,
	type StepResult,
	step,
} from "@/lib/state-machines/table";
import { buildCensus, DECLARED } from "../../../../../scripts/exercise/state-census.mjs";
import { makeTree } from "../../../../../scripts/exercise/lib/tree.mjs";

/** How many sequences, and from which seed: fixed on a PR, rotated by the nightly. */
const SEQUENCES = Number(process.env.EXERCISE_STATE_SEQUENCES ?? "1000");
const SEED = Number(process.env.EXERCISE_STATE_SEED ?? "20261216");
const MAX_LENGTH = 50;

const ROOT = path.resolve(__dirname, "../../../../..");
const FINALIZER = { file: "apps/console/lib/jobs/finalize-deployment.ts", fn: "finalizeDeployment" };
const MARK_DESTROYED = { file: "apps/console/app/server/actions/missing-cluster.ts", fn: "markDestroyed" };

// ── what the code writes, read from the census ──────────────────────────────────────────────────

const census = buildCensus(makeTree(ROOT));
const machine = census.machines.find((m) => m.key === "component_status");
const sites = machine?.sites ?? [];

/** Sorted distinct values. */
function distinct(values: readonly string[]): string[] {
	return [...new Set(values)].sort();
}

/**
 * The columns a write can leave ACTIVE: an update naming ACTIVE, or one whose target is computed (a
 * health read-back may compute ACTIVE). Inserts write the initial state and are not counted.
 */
const ACTIVE_COLUMNS = distinct(
	sites.filter((s) => !s.kind.includes("insert") && (s.to.includes("ACTIVE") || s.dynamic !== null)).map((s) => s.column),
);

/** The columns the function `where` names marks DESTROYED. */
function destroyedBy(where: { file: string; fn: string }): string[] {
	return distinct(sites.filter((s) => s.file === where.file && s.fn === where.fn && s.to.includes("DESTROYED")).map((s) => s.column));
}

/** The columns the function `where` names moves to FAILED. */
function failedBy(where: { file: string; fn: string }): string[] {
	return distinct(sites.filter((s) => s.file === where.file && s.fn === where.fn && s.to.includes("FAILED")).map((s) => s.column));
}

const DESTROYED_BY_FINALIZER = destroyedBy(FINALIZER);
const DESTROYED_BY_MARK = destroyedBy(MARK_DESTROYED);
/** What "Mark as destroyed" flags as possibly still existing: a managed service, a BYO module (#9466). */
const FLAGGED_BY_MARK = failedBy(MARK_DESTROYED);

// ── the component machine alone ─────────────────────────────────────────────────────────────────

/** The REFERENCE RULES: the status each event names, written apart from the table. */
function intendedTarget(event: ComponentEvent): ComponentStatus {
	switch (event) {
		case "reattach":
			return "PENDING";
		case "applyStart":
			return "CREATING";
		case "applySucceeded":
			return "ACTIVE";
		case "applyFailed":
			return "FAILED";
		case "destroyStart":
			return "DESTROYING";
		case "destroySucceeded":
			return "DESTROYED";
	}
}

describe("the component machine (declared: COMPONENT_EVENTS)", () => {
	it("is a well-formed machine over its enum, less the states nothing writes", () => {
		expect(machineProblems(COMPONENT_MACHINE)).toEqual([]);
		expect(COMPONENT_MACHINE.table).toBe(COMPONENT_EVENTS);
		expect(COMPONENT_MACHINE.states).toEqual(componentStatus.enumValues.filter((s) => !COMPONENT_UNWRITTEN.includes(s)));
		expect(reachableStates(COMPONENT_MACHINE)).toEqual(COMPONENT_MACHINE.states);
	});

	it("agrees with the reference rules on every (state, event) pair: every event, from every written state", () => {
		const disagreements: string[] = [];
		for (const s of COMPONENT_MACHINE.states) {
			const enabled = enabledEvents(COMPONENT_MACHINE, s);
			for (const e of eventsOf(COMPONENT_MACHINE)) {
				if (!enabled.includes(e)) disagreements.push(`${e} refused from ${s}`);
				else if (COMPONENT_EVENTS[e].to !== intendedTarget(e)) disagreements.push(`${e} from ${s}: table ${COMPONENT_EVENTS[e].to}, rules ${intendedTarget(e)}`);
			}
		}
		expect(disagreements).toEqual([]);
	});

	it(`answers ${SEQUENCES} seeded sequences of up to ${MAX_LENGTH} events, never into an unwritten state (seed ${SEED})`, () => {
		const report = runModel<ComponentStatus, ComponentEvent, ComponentStatus>({
			machine: COMPONENT_MACHINE,
			sequences: SEQUENCES,
			maxLength: MAX_LENGTH,
			seed: SEED,
			start: () => "PENDING",
			stateOf: (w) => w,
			apply: (w, r) => (r.ok ? r.to : w),
			invariants: (w, r) => {
				const v: string[] = [];
				if (COMPONENT_UNWRITTEN.includes(w)) v.push(`${r.event} reached the unwritten state ${w}`);
				if (r.ok && r.to !== intendedTarget(r.event)) v.push(`table≠reference: ${r.event} → ${r.to}`);
				if (!r.ok) v.push(`${r.event} refused from ${r.from}: the column has no guard, so nothing may refuse`);
				return v;
			},
		});
		const message = report.failures.slice(0, 3).map(describeFailure).join("\n\n");
		expect(report.failures, `${message}`).toEqual([]);
		const never = Object.entries(report.applied).filter(([, n]) => n === 0).map(([e]) => e);
		expect(never).toEqual([]);
	});

	it("computes a written target from an ArgoCD health reading: Healthy, Progressing, Degraded; nothing else", () => {
		expect(["Healthy", "Progressing", "Degraded", "Missing", "Unknown", undefined].map((h) => {
			const e = componentEventForHealth(h);
			return e === null ? null : componentTarget(e);
		})).toEqual(["ACTIVE", "CREATING", "FAILED", null, null, null]);
	});
});

// ── the census holds the code to the table ──────────────────────────────────────────────────────

describe("the component machine's write sites (census)", () => {
	it("governs every column typed component_status", () => {
		const declared = DECLARED.find((d) => d.enum === "component_status");
		expect(machine?.columns.length ?? 0).toBeGreaterThanOrEqual(16);
		expect(distinct(declared?.columns ?? [])).toEqual(distinct(machine?.columns ?? []));
	});

	it("writes no state outside the table: UPDATING has no write site", () => {
		// The day something writes UPDATING, give it an event and take it out of COMPONENT_UNWRITTEN.
		for (const unwritten of COMPONENT_UNWRITTEN) {
			expect(sites.filter((s) => s.to.includes(unwritten)).map((s) => s.id)).toEqual([]);
		}
	});

	it("names every write as an event, the initial insert, a componentTarget write or a named escape", () => {
		const verdicts = sites.filter((s) => !/^(?:event |initial$|checked by componentTarget$|ESCAPE$)/.test(s.verdict));
		expect(verdicts.map((s) => `${s.id}: ${s.verdict}`)).toEqual([]);
	});

	it("[I8] a successful DESTROY marks DESTROYED every column a deploy can leave ACTIVE", () => {
		expect(ACTIVE_COLUMNS).toContain("project_cluster.status");
		expect(ACTIVE_COLUMNS.filter((c) => !DESTROYED_BY_FINALIZER.includes(c))).toEqual([]);
	});

	it('[I8] "Mark as destroyed" marks DESTROYED or flags FAILED every column a deploy can leave ACTIVE (#9466)', () => {
		expect(DESTROYED_BY_MARK).toContain("project_cluster.status");
		expect(DESTROYED_BY_MARK).toContain("project_addons.status");
		expect(ACTIVE_COLUMNS.filter((c) => !DESTROYED_BY_MARK.includes(c) && !FLAGGED_BY_MARK.includes(c))).toEqual([]);
		// A BYO module is cloud resources, not the cluster: flagged, never recorded destroyed.
		expect(FLAGGED_BY_MARK).toContain("project_iac_sources.status");
		expect(DESTROYED_BY_MARK).not.toContain("project_iac_sources.status");
	});
});

// ── the component machine coupled to the environment: I8 over the joint machine ────────────────

/** The world: the environment's status, every component column's status, and how it became DESTROYED. */
interface World {
	readonly env: ProjectStatus;
	readonly components: ReadonlyMap<string, ComponentStatus>;
	/** The environment event that last moved it into DESTROYED. */
	readonly destroyedVia: EnvironmentEvent | null;
}

/** `columns` set to `status`. */
function setAll(components: ReadonlyMap<string, ComponentStatus>, columns: readonly string[], status: ComponentStatus): Map<string, ComponentStatus> {
	const next = new Map(components);
	for (const c of columns) next.set(c, status);
	return next;
}

const IAC = ["project_iac_sources.status"];

/**
 * The component writes an APPLIED environment event makes, as the code makes them. A refused event
 * writes nothing: the deploy writeback runs only after its `deploySuccess` CAS moved the environment,
 * the DESTROY writeback and the BYO module's pin only while the environment is in the event's from-set.
 * A deploy's success is modelled at its worst for I8: every column a deploy can leave ACTIVE goes ACTIVE.
 */
function componentsAfter(components: ReadonlyMap<string, ComponentStatus>, event: EnvironmentEvent): ReadonlyMap<string, ComponentStatus> {
	switch (event) {
		case "deployStart":
			return setAll(components, IAC, componentTarget("applyStart"));
		case "deploySuccess":
			return setAll(components, ACTIVE_COLUMNS, componentTarget("applySucceeded"));
		case "deployFailed":
			return setAll(components, IAC, componentTarget("applyFailed"));
		case "destroyStart":
			return setAll(components, IAC, componentTarget("destroyStart"));
		case "destroySuccess":
			return setAll(components, DESTROYED_BY_FINALIZER, componentTarget("destroySucceeded"));
		case "markDestroyed":
			return markedDestroyed(components);
		default:
			return components;
	}
}

/**
 * "Mark as destroyed" as the code writes it, on a cloud with managed services (the path that leaves
 * the most standing): a column it only ever marks DESTROYED goes DESTROYED; a column it may flag keeps
 * PENDING / DESTROYED / FAILED and otherwise goes FAILED — never DESTROYED, nobody checked it.
 */
function markedDestroyed(components: ReadonlyMap<string, ComponentStatus>): ReadonlyMap<string, ComponentStatus> {
	const next = setAll(components, DESTROYED_BY_MARK.filter((c) => !FLAGGED_BY_MARK.includes(c)), componentTarget("destroySucceeded"));
	for (const c of FLAGGED_BY_MARK) {
		const now = next.get(c);
		if (now === "ACTIVE" || now === "CREATING" || now === "UPDATING" || now === "DESTROYING") next.set(c, componentTarget("applyFailed"));
	}
	return next;
}

/** The world after a step of the environment machine. */
function applyStep(w: World, r: StepResult<ProjectStatus, EnvironmentEvent>): World {
	if (!r.ok) return w;
	const env = ENV_TRANSITIONS[r.event].to;
	return {
		env,
		components: componentsAfter(w.components, r.event),
		destroyedVia: env === "DESTROYED" && w.env !== "DESTROYED" ? r.event : env === "DESTROYED" ? w.destroyedVia : null,
	};
}

describe("I8 over the environment and component machines together", () => {
	it(`[I8] ${SEQUENCES} seeded environment sequences of up to ${MAX_LENGTH} events leave no component ACTIVE under a DESTROYED environment (seed ${SEED})`, () => {
		const start = new Map(machine?.columns.map((c): [string, ComponentStatus] => [c, "PENDING"]) ?? []);
		const report = runModel<ProjectStatus, EnvironmentEvent, World>({
			machine: ENVIRONMENT_MACHINE,
			sequences: SEQUENCES,
			maxLength: MAX_LENGTH,
			seed: SEED,
			start: () => ({ env: "DRAFT", components: start, destroyedVia: null }),
			stateOf: (w) => w.env,
			apply: applyStep,
			invariants: (w) => {
				if (w.env !== "DESTROYED") return [];
				const v: string[] = [];
				for (const [column, status] of w.components) {
					if (status !== "ACTIVE") continue;
					v.push(`I8: ${column} ACTIVE under a DESTROYED environment (reached by ${w.destroyedVia ?? "?"})`);
				}
				return v;
			},
		});
		const message = report.failures.slice(0, 3).map(describeFailure).join("\n\n");
		expect(report.failures, `${message}`).toEqual([]);
		// The generator really reached the places I8 is about.
		expect(report.applied.destroySuccess).toBeGreaterThan(0);
		expect(report.applied.deploySuccess).toBeGreaterThan(0);
		expect(report.applied.markDestroyed).toBeGreaterThan(0);
	});

	it("[I8] a straggler deploy success after a teardown changes no component", () => {
		const components = new Map<string, ComponentStatus>([["project_cluster.status", "PENDING"]]);
		let w: World = { env: "DRAFT", components, destroyedVia: null };
		const lifecycle: EnvironmentEvent[] = ["enqueueDeploy", "deployStart", "deploySuccess", "enqueueDestroy", "destroyStart", "destroySuccess"];
		for (const e of lifecycle) {
			const r = step(ENVIRONMENT_MACHINE, w.env, e);
			expect(r.ok, `${e} from ${w.env}`).toBe(true);
			w = applyStep(w, r);
		}
		expect(w.env).toBe("DESTROYED");
		expect(w.components.get("project_cluster.status")).toBe("DESTROYED");
		const straggler = step(ENVIRONMENT_MACHINE, w.env, "deploySuccess");
		expect(straggler.ok).toBe(false);
		expect(applyStep(w, straggler)).toBe(w);
	});
});
