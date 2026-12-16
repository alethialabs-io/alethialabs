// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The ENVIRONMENT machine, model-tested (PX-L5, #9383; spec §4.4 step 2). Pure: no database.
//
// 1 000 seeded sequences of up to 50 events (legal and illegal, a quarter picked from ALL events so
// stragglers and double-enqueues are generated) are applied to two things at once:
//
//   * the declared table (ENV_TRANSITIONS through ENVIRONMENT_MACHINE), which is what the set_env_status
//     CAS enforces in the database, and
//   * a REFERENCE MODEL written below as rules about the lifecycle ("an enqueue only off a settled
//     environment", "a runner's outcome only while a job is in flight", "nothing leaves RELEASED"),
//     independently of the table. A table edit the rules do not also make fails here, with its seed.
//
// A shadow of the infrastructure (none / maybe / live) and of the deploy stamp (`last_deployed_at`)
// follows each applied event, so the invariants that are about what EXISTS can be asked of a status:
// I3 (RELEASED accepts nothing; DESTROYED accepts no deploy without a fresh enqueue) and I7 (a status
// the UI renders as "not deployed" has nothing behind it: no live cluster, and no leftovers a failed
// apply may have created).
//
// A plan's success is settled the way the system settles it: the generator may fire any of
// `planSuccess`, `planSuccessDeployed` and `planSuccessPartial` (their from-sets are equal), and the
// world moves as `planSuccessContext` chooses from the footprint — ACTIVE for a deployed environment
// (#9424, fixed by #9433), FAILED for one whose deploy began applying and never succeeded (#9449),
// DRAFT otherwise. Before those fixes a plan returned a deployed or part-applied environment to DRAFT,
// and I7 was this file's tracked expected failure.
//
// Every failure prints its seed and a shrunk sequence. Replay one with EXERCISE_STATE_SEED=<seed>
// EXERCISE_STATE_SEQUENCES=1. The nightly (.github/workflows/exercise-state-nightly.yml) runs a
// fresh seed and 10x the sequences.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));

import { envLifecycleBadge, mayHoldResources } from "@/components/environments/environment-status";
import { ENV_TRANSITIONS, envFootprint, planSuccessContext } from "@/lib/db/env-status";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { ENVIRONMENT_ENQUEUE_EVENTS, ENVIRONMENT_IN_FLIGHT, ENVIRONMENT_MACHINE, type EnvironmentEvent } from "@/lib/state-machines/environment";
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

/** How many sequences, and from which seed: fixed on a PR, rotated by the nightly. */
const SEQUENCES = Number(process.env.EXERCISE_STATE_SEQUENCES ?? "1000");
const SEED = Number(process.env.EXERCISE_STATE_SEED ?? "20261216");
const MAX_LENGTH = 50;

type Infra = "none" | "maybe" | "live";

/** The model's world: the environment's status, what the cloud holds behind it, and its deploy stamp. */
interface World {
	readonly status: ProjectStatus;
	readonly infra: Infra;
	/** `last_deployed_at` is set: a DEPLOY success stamps it, a DESTROY success and markDestroyed clear it. */
	readonly deployed: boolean;
	/**
	 * A DEPLOY began applying and no DEPLOY or DESTROY succeeded since — the job-record witness
	 * `partialDeploySql` reads (#9449). markDestroyed writes no job, so it leaves this as it was.
	 */
	readonly partial: boolean;
}

const SETTLED: readonly ProjectStatus[] = ["DRAFT", "ACTIVE", "FAILED"];
const RUNNING: readonly ProjectStatus[] = ["QUEUED", "PROVISIONING"];

/**
 * The REFERENCE MODEL: what each event should do, written as lifecycle rules rather than as a table.
 * Returns the next status, or null when the event must be refused.
 */
function intended(status: ProjectStatus, event: EnvironmentEvent): ProjectStatus | null {
	if (status === "RELEASED") return null; // terminal: nothing leaves it
	switch (event) {
		case "enqueuePlan":
		case "enqueueDeploy":
			// off a settled environment, or a destroyed one being brought back
			return SETTLED.includes(status) || status === "DESTROYED" ? "QUEUED" : null;
		case "enqueueAutoHeal":
			// re-applies what was deployed: only off a settled environment
			return SETTLED.includes(status) ? "QUEUED" : null;
		case "enqueueDestroy":
			// a teardown: off a settled environment, or a half-provisioned one
			return SETTLED.includes(status) || status === "PROVISIONING" ? "QUEUED" : null;
		case "deployStart":
			return RUNNING.includes(status) ? "PROVISIONING" : null;
		case "deploySuccess":
			return RUNNING.includes(status) ? "ACTIVE" : null;
		case "deployFailed":
		case "planFailed":
			return RUNNING.includes(status) ? "FAILED" : null;
		case "planSuccess":
			return RUNNING.includes(status) ? "DRAFT" : null;
		case "planSuccessDeployed":
			// a plan applies nothing: a deployed environment returns to ACTIVE
			return RUNNING.includes(status) ? "ACTIVE" : null;
		case "planSuccessPartial":
			// ...and one a failed apply may have left resources in returns to FAILED
			return RUNNING.includes(status) ? "FAILED" : null;
		case "destroyStart":
			// ACTIVE: a straggler deploy-success resurrected it while the destroy was already in flight
			return RUNNING.includes(status) || status === "ACTIVE" ? "DESTROYING" : null;
		case "destroySuccess":
			return status === "DESTROYING" || status === "QUEUED" ? "DESTROYED" : null;
		case "destroyFailed":
			return status === "DESTROYING" || status === "QUEUED" ? "FAILED" : null;
		case "markDestroyed":
			return SETTLED.includes(status) ? "DESTROYED" : null;
		case "release":
			return SETTLED.includes(status) ? "RELEASED" : null;
	}
}

/** What the cloud holds after an applied event. */
function infraAfter(infra: Infra, event: EnvironmentEvent): Infra {
	switch (event) {
		case "deploySuccess":
			return "live";
		case "deployStart":
			// the apply began: from here a failure may leave resources (deployFailed keeps this)
			return infra === "live" ? "live" : "maybe";
		case "destroyFailed":
			// a partial teardown leaves what was there; a teardown creates nothing
			return infra;
		case "destroySuccess":
		case "markDestroyed": // the cluster was found deleted outside Alethia
			return "none";
		default:
			return infra;
	}
}

/**
 * Whether the Environments page tells the reader nothing is deployed: the status's badge is idle or
 * disabled and the page does not say resources may exist. RELEASED is idle by design but its badge
 * says "Released", which the page documents as "its resources still run" — not "not deployed".
 */
function rendersNotDeployed(status: ProjectStatus): boolean {
	const badge = envLifecycleBadge(status);
	return (badge.tier === "idle" || badge.tier === "disabled") && !mayHoldResources(status) && status !== "RELEASED";
}

/** The deploy stamp after an applied event. */
function deployedAfter(deployed: boolean, event: EnvironmentEvent): boolean {
	if (event === "deploySuccess") return true;
	if (event === "destroySuccess" || event === "markDestroyed") return false;
	return deployed;
}

/** The partial-apply witness after an applied event (see `World.partial`). */
function partialAfter(partial: boolean, event: EnvironmentEvent): boolean {
	if (event === "deployStart") return true;
	if (event === "deploySuccess" || event === "destroySuccess") return false;
	return partial;
}

/** The plan-success events: the generator may fire any of them; the system picks one. */
const PLAN_SUCCESS_EVENTS: readonly EnvironmentEvent[] = ["planSuccess", "planSuccessDeployed", "planSuccessPartial"];

/**
 * The world after an applied step. A plan's success moves the world as the system settles it —
 * `planSuccessContext` picks the event from the footprint — whichever of the three the generator fired.
 */
function applyStep(w: World, r: StepResult<ProjectStatus, EnvironmentEvent>): World {
	if (!r.ok) return w;
	const event = PLAN_SUCCESS_EVENTS.includes(r.event) ? planSuccessContext(envFootprint(w.deployed, w.partial)) : r.event;
	return {
		status: ENV_TRANSITIONS[event].to,
		infra: infraAfter(w.infra, event),
		deployed: deployedAfter(w.deployed, event),
		partial: partialAfter(w.partial, event),
	};
}

/** Runs the model and returns its report. */
function run(sequences: number, seed: number) {
	const report = runModel<ProjectStatus, EnvironmentEvent, World>({
		machine: ENVIRONMENT_MACHINE,
		sequences,
		maxLength: MAX_LENGTH,
		seed,
		start: () => ({ status: "DRAFT", infra: "none", deployed: false, partial: false }),
		stateOf: (w) => w.status,
		apply: applyStep,
		invariants: (w, r: StepResult<ProjectStatus, EnvironmentEvent>) => {
			const v: string[] = [];
			const want = intended(r.from, r.event);
			if (r.ok && want !== r.to) v.push(`table≠reference: ${r.event} from ${r.from} → ${r.to}, the rules say ${want ?? "refuse"}`);
			if (!r.ok && want !== null) v.push(`table≠reference: ${r.event} from ${r.from} refused, the rules say → ${want}`);
			// I3
			if (r.from === "RELEASED" && r.ok) v.push(`I3: ${r.event} left RELEASED`);
			if (r.from === "DESTROYED" && r.ok && r.event !== "enqueuePlan" && r.event !== "enqueueDeploy") {
				v.push(`I3: ${r.event} moved a DESTROYED environment without a fresh enqueue`);
			}
			// I2 (the env half): an enqueue never succeeds while a job is in flight
			if (r.ok && ENVIRONMENT_ENQUEUE_EVENTS.includes(r.event) && ENVIRONMENT_IN_FLIGHT.includes(r.from) && r.from !== "PROVISIONING") {
				v.push(`I2: ${r.event} enqueued a second job on a ${r.from} environment`);
			}
			// I7: a live cluster (a deploy that succeeded and was not torn down) is never shown as not
			// deployed, and neither are the leftovers a failed apply may have created (#9449)
			if (rendersNotDeployed(w.status) && w.infra === "live") {
				v.push(`I7: ${w.status} renders as not deployed over a live cluster`);
			}
			if (rendersNotDeployed(w.status) && w.infra === "maybe") {
				v.push(`I7: ${w.status} renders as not deployed over what a failed apply may have left`);
			}
			return v;
		},
	});
	return { report };
}

describe("the environment machine (declared: ENV_TRANSITIONS)", () => {
	it("is a well-formed machine over its own enum", () => {
		expect(machineProblems(ENVIRONMENT_MACHINE)).toEqual([]);
		expect(ENVIRONMENT_MACHINE.table).toBe(ENV_TRANSITIONS);
		expect(reachableStates(ENVIRONMENT_MACHINE)).toEqual(ENVIRONMENT_MACHINE.states);
	});

	it("agrees with the reference rules on every (state, event) pair", () => {
		const disagreements: string[] = [];
		for (const s of ENVIRONMENT_MACHINE.states) {
			const enabled = enabledEvents(ENVIRONMENT_MACHINE, s);
			for (const e of eventsOf(ENVIRONMENT_MACHINE)) {
				const want = intended(s, e);
				const got = enabled.includes(e) ? ENVIRONMENT_MACHINE.table[e].to : null;
				if (want !== got) disagreements.push(`${e} from ${s}: table ${got ?? "refuses"}, rules ${want ?? "refuse"}`);
			}
		}
		expect(disagreements).toEqual([]);
	});

	it(`answers ${SEQUENCES} seeded sequences of up to ${MAX_LENGTH} events with no untracked violation (seed ${SEED})`, () => {
		const { report } = run(SEQUENCES, SEED);
		const message = report.failures.slice(0, 3).map(describeFailure).join("\n\n");
		expect(report.failures, `${message}`).toEqual([]);
		// Every event was applied somewhere: an event the generator never fired was never tested.
		const never = Object.entries(report.applied).filter(([, n]) => n === 0).map(([e]) => e);
		expect(never).toEqual([]);
		expect(report.refused).toBeGreaterThan(0);
	});

	it("I7: a plan on a deployed environment returns it to ACTIVE, not to an idle Draft", () => {
		// The #9424 witness, spelled out: deploy, then a plan that succeeds.
		const witness: EnvironmentEvent[] = ["enqueueDeploy", "deployStart", "deploySuccess", "enqueuePlan", "planSuccess"];
		let world: World = { status: "DRAFT", infra: "none", deployed: false, partial: false };
		for (const e of witness) {
			const r = step(ENVIRONMENT_MACHINE, world.status, e);
			expect(r.ok, `${e} from ${world.status}`).toBe(true);
			world = applyStep(world, r);
		}
		expect(world).toEqual({ status: "ACTIVE", infra: "live", deployed: true, partial: false });
		expect(rendersNotDeployed(world.status)).toBe(false);
	});

	it("I7: a plan after a first deploy that failed mid-apply returns it to FAILED, not to an idle Draft", () => {
		// The #9449 witness: the first deploy begins applying and fails, then a plan succeeds.
		const witness: EnvironmentEvent[] = ["enqueueDeploy", "deployStart", "deployFailed", "enqueuePlan", "planSuccess"];
		let world: World = { status: "DRAFT", infra: "none", deployed: false, partial: false };
		for (const e of witness) {
			const r = step(ENVIRONMENT_MACHINE, world.status, e);
			expect(r.ok, `${e} from ${world.status}`).toBe(true);
			world = applyStep(world, r);
		}
		expect(world).toEqual({ status: "FAILED", infra: "maybe", deployed: false, partial: true });
		expect(rendersNotDeployed(world.status)).toBe(false);
	});

	it("I3: RELEASED accepts no event and DESTROYED leaves only through a fresh enqueue", () => {
		expect(enabledEvents(ENVIRONMENT_MACHINE, "RELEASED")).toEqual([]);
		expect(enabledEvents(ENVIRONMENT_MACHINE, "DESTROYED").sort()).toEqual(["enqueueDeploy", "enqueuePlan"]);
	});
});
