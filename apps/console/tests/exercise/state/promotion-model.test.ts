// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The PROMOTION machine, model-tested (PX-L5c, #9389; spec §4.4 step 2, ruling D6). Pure: no database.
//
// 1 000 seeded sequences of up to 50 events (legal and illegal; a quarter picked from ALL events, so a
// late DEPLOY success onto a cancelled promotion, a reject of a deploying one and a cancel of a
// finished one are generated) are applied to two things at once:
//
//   * the declared table (PROMOTION_EVENTS through PROMOTION_MACHINE), and
//   * a REFERENCE MODEL written below as rules about a promotion's life ("the gates are evaluated only
//     before the DEPLOY", "only a deploying promotion can succeed", "an approver rejects only what
//     waits for approval"), independently of the table. A table edit the rules do not also make fails.
//
// The world also carries what the gate evaluation decides from besides the status: how many approvals
// the target requires and how many have landed, and whether a hard gate fails. A gate event (park,
// block, deploy) settles the way `applyGateDecision` settles it, whichever of the three the generator
// fired: block on a hard failure, deploy once the approvals are in, park otherwise. Invariants checked
// after every step:
//
//   [I1]  a terminal promotion never changes (SUCCEEDED FAILED BLOCKED CANCELLED; the promotion's own
//         reading of I1, which the spec states for jobs);
//   [I4]  no promotion reaches DEPLOYING — so no DEPLOY job is enqueued — without every approval its
//         gates require and with a hard gate failing; and none SUCCEEDS without having deployed;
//   [slot] the states that hold the target's one-active-per-target slot are exactly the non-terminal
//         ones, so a promotion that ended always releases it and one that has not always holds it.
//
// The table is also held to the write-site census: every write of `environment_promotions.status` is
// a `transitionPromotion` call naming an event, an insert of PENDING_PLAN, or the entry point itself,
// and `PROMOTION_EVENT_WRITERS` names exactly the functions that fire each event.
//
// Replay a failure with EXERCISE_STATE_SEED=<seed> EXERCISE_STATE_SEQUENCES=1.

import path from "node:path";
import { describe, expect, it } from "vitest";
import { type PromotionStatus, promotionStatus } from "@/lib/db/schema/enums";
import { IN_FLIGHT as SLOT_HOLDING } from "@/lib/promotions/lifecycle";
import {
	PROMOTION_EVENT_WRITERS,
	PROMOTION_EVENTS,
	PROMOTION_GATE_EVENTS,
	PROMOTION_MACHINE,
	PROMOTION_TERMINAL,
	PROMOTION_UNWRITTEN,
	type PromotionEvent,
	promotionEventAllowed,
} from "@/lib/state-machines/promotion";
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
import { buildCensus } from "../../../../../scripts/exercise/state-census.mjs";
import { makeTree } from "../../../../../scripts/exercise/lib/tree.mjs";

/** How many sequences, and from which seed: fixed on a PR, rotated by the nightly. */
const SEQUENCES = Number(process.env.EXERCISE_STATE_SEQUENCES ?? "1000");
const SEED = Number(process.env.EXERCISE_STATE_SEED ?? "20261216");
const MAX_LENGTH = 50;

const ROOT = path.resolve(__dirname, "../../../../..");

const TERMINAL: readonly PromotionStatus[] = PROMOTION_TERMINAL;
/** Before the DEPLOY: the states the gates are evaluated in. */
const EVALUATING: readonly PromotionStatus[] = ["PENDING_PLAN", "PENDING_APPROVAL"];
/** Not yet ended. */
const OPEN: readonly PromotionStatus[] = ["PENDING_PLAN", "PENDING_APPROVAL", "DEPLOYING"];
const GATE_EVENTS: readonly PromotionEvent[] = PROMOTION_GATE_EVENTS;

/** The model's world: the promotion's status and what its gates decide from. */
interface World {
	readonly status: PromotionStatus;
	/** The approvals the target's rules (and its enforcing classifications) require: 0 when none. */
	readonly required: number;
	/** The approvals recorded so far. */
	readonly approved: number;
	/** A hard gate fails (predecessor out of sync, verify hard-fail, no plan digest, cloud not offered). */
	readonly hardFail: boolean;
	/** A DEPLOY job was enqueued for it (deploy_job_id is set). */
	readonly deployed: boolean;
	/** The approvals recorded when the DEPLOY was enqueued. */
	readonly approvedAtDeploy: number;
}

/**
 * The REFERENCE MODEL: what each event should do, as rules about a promotion's life rather than as a
 * table. Returns the next status, or null when the event must be refused.
 */
function intended(status: PromotionStatus, event: PromotionEvent): PromotionStatus | null {
	switch (event) {
		case "planRefused":
			// the PLAN is refused while the promotion is being set up, before anything was evaluated
			return status === "PENDING_PLAN" ? "FAILED" : null;
		case "park":
			return EVALUATING.includes(status) ? "PENDING_APPROVAL" : null;
		case "block":
			return EVALUATING.includes(status) ? "BLOCKED" : null;
		case "deploy":
			return EVALUATING.includes(status) ? "DEPLOYING" : null;
		case "deploySucceeded":
			// only the DEPLOY the promotion enqueued can finish it
			return status === "DEPLOYING" ? "SUCCEEDED" : null;
		case "jobFailed":
			// either phase's job can fail while the promotion has not ended
			return OPEN.includes(status) ? "FAILED" : null;
		case "jobCancelled":
			// a cancelled PLAN or DEPLOY ends the promotion that waited on it, which releases its target's
			// slot (#9492); one that already ended keeps its ending
			return OPEN.includes(status) ? "CANCELLED" : null;
		case "reject":
			// an approver decides only what waits for a decision
			return status === "PENDING_APPROVAL" ? "CANCELLED" : null;
		case "cancel":
			return OPEN.includes(status) ? "CANCELLED" : null;
	}
}

/** What `applyGateDecision` decides for this world: block on a hard failure, deploy once approved, else park. */
function gateDecision(w: World): PromotionEvent {
	if (w.hardFail) return "block";
	return w.approved >= w.required ? "deploy" : "park";
}

/**
 * The world after a step. A gate event settles the way the gate evaluation does; one fired from
 * PENDING_APPROVAL is an approver's approval landing first (applyPromotionApproval).
 */
function applyStep(w: World, r: StepResult<PromotionStatus, PromotionEvent>): World {
	if (!r.ok) return w;
	if (GATE_EVENTS.includes(r.event)) {
		const evaluated = r.from === "PENDING_APPROVAL" ? { ...w, approved: Math.min(w.required, w.approved + 1) } : w;
		const decided = gateDecision(evaluated);
		const s = step(PROMOTION_MACHINE, evaluated.status, decided);
		if (!s.ok) throw new Error(`the gate decided ${decided} from ${evaluated.status}, which the table refuses`);
		return decided === "deploy"
			? { ...evaluated, status: s.to, deployed: true, approvedAtDeploy: evaluated.approved }
			: { ...evaluated, status: s.to };
	}
	return { ...w, status: r.to };
}

/** The invariants after one step, as sentences. */
function invariants(before: World, w: World, r: StepResult<PromotionStatus, PromotionEvent>): string[] {
	const v: string[] = [];
	const want = intended(r.from, r.event);
	if (r.ok && want !== r.to) v.push(`table≠reference: ${r.event} from ${r.from} → ${r.to}, the rules say ${want ?? "refuse"}`);
	if (!r.ok && want !== null) v.push(`table≠reference: ${r.event} from ${r.from} refused, the rules say → ${want}`);
	// [I1]
	if (TERMINAL.includes(before.status) && w.status !== before.status) v.push(`I1: terminal ${before.status} became ${w.status} by ${r.event}`);
	// [I4]
	if (w.status === "DEPLOYING" || w.status === "SUCCEEDED") {
		if (!w.deployed) v.push(`I4: ${w.status} with no DEPLOY enqueued`);
		if (w.approvedAtDeploy < w.required) v.push(`I4: deployed with ${w.approvedAtDeploy} of ${w.required} approvals`);
		if (w.hardFail) v.push("I4: deployed past a failing hard gate");
	}
	if (w.status === "SUCCEEDED" && before.status !== "SUCCEEDED" && before.status !== "DEPLOYING") {
		v.push(`I4: SUCCEEDED from ${before.status}, without deploying`);
	}
	// [slot]
	const holds = SLOT_HOLDING.some((s) => s === w.status);
	if (holds === TERMINAL.includes(w.status)) v.push(`slot: ${w.status} ${holds ? "holds" : "releases"} the target's slot`);
	return v;
}

/** The world a promotion starts in, from its seeded stream: inserted PENDING_PLAN against some rules. */
function fresh(rng: () => number): World {
	return {
		status: "PENDING_PLAN",
		required: Math.floor(rng() * 3),
		approved: 0,
		hardFail: rng() < 0.2,
		deployed: false,
		approvedAtDeploy: 0,
	};
}

/** Runs the model and returns its report. */
function run(sequences: number, seed: number) {
	let before: World | null = null;
	return runModel<PromotionStatus, PromotionEvent, World>({
		machine: PROMOTION_MACHINE,
		sequences,
		maxLength: MAX_LENGTH,
		seed,
		start: fresh,
		stateOf: (w) => w.status,
		apply: (w, r) => {
			before = w;
			return applyStep(w, r);
		},
		invariants: (w, r) => invariants(before ?? w, w, r),
	});
}

describe("the promotion machine (declared: PROMOTION_EVENTS)", () => {
	it("is a well-formed machine over its written states", () => {
		expect(machineProblems(PROMOTION_MACHINE)).toEqual([]);
		expect(PROMOTION_MACHINE.table).toBe(PROMOTION_EVENTS);
		expect(reachableStates(PROMOTION_MACHINE)).toEqual(PROMOTION_MACHINE.states);
		expect([...PROMOTION_MACHINE.terminal].sort()).toEqual(["BLOCKED", "CANCELLED", "FAILED", "SUCCEEDED"]);
		// The written states are the enum less the unwritten ones, in the enum's order.
		expect([...PROMOTION_MACHINE.states, ...PROMOTION_UNWRITTEN].sort()).toEqual([...promotionStatus.enumValues].sort());
	});

	it("agrees with the reference rules on every (state, event) pair", () => {
		const disagreements: string[] = [];
		for (const s of PROMOTION_MACHINE.states) {
			const enabled = enabledEvents(PROMOTION_MACHINE, s);
			for (const e of eventsOf(PROMOTION_MACHINE)) {
				const want = intended(s, e);
				const got = enabled.includes(e) ? PROMOTION_MACHINE.table[e].to : null;
				if (want !== got) disagreements.push(`${e} from ${s}: table ${got ?? "refuses"}, rules ${want ?? "refuse"}`);
				expect(promotionEventAllowed(e, s), `${e} from ${s}`).toBe(got !== null);
			}
		}
		expect(disagreements).toEqual([]);
	});

	it(`answers ${SEQUENCES} seeded sequences of up to ${MAX_LENGTH} events with no violation (seed ${SEED})`, () => {
		const report = run(SEQUENCES, SEED);
		const message = report.failures.slice(0, 3).map(describeFailure).join("\n\n");
		expect(report.failures, `${message}`).toEqual([]);
		// Every event was applied somewhere: an event the generator never fired was never tested.
		const never = Object.entries(report.applied).filter(([, n]) => n === 0).map(([e]) => e);
		expect(never).toEqual([]);
		expect(report.refused).toBeGreaterThan(0);
	});

	it("[I1] no event leaves a terminal promotion", () => {
		for (const s of TERMINAL) expect(enabledEvents(PROMOTION_MACHINE, s), `${s}`).toEqual([]);
		// The writes that used to overwrite an ending: a DEPLOY success onto a cancelled promotion, a
		// cancel or a reject onto a finished one, a late gate evaluation onto any ending.
		for (const s of TERMINAL) {
			for (const e of ["deploySucceeded", "cancel", "reject", "jobFailed", "jobCancelled", ...GATE_EVENTS] satisfies PromotionEvent[]) {
				expect(step(PROMOTION_MACHINE, s, e).ok, `${e} from ${s}`).toBe(false);
			}
		}
	});

	it("[I4] the gate events share one from-set, so the evaluation can always act on what it decided", () => {
		const froms = GATE_EVENTS.map((e) => [...PROMOTION_EVENTS[e].from].sort().join(","));
		expect(new Set(froms).size).toBe(1);
		expect(froms[0]).toBe([...EVALUATING].sort().join(","));
	});

	it("[I4] a promotion needing two approvals deploys on the second, never the first", () => {
		let w: World = { ...fresh(() => 0), required: 2, hardFail: false };
		const trail: PromotionStatus[] = [];
		for (const e of ["park", "park", "park"] satisfies PromotionEvent[]) {
			w = applyStep(w, step(PROMOTION_MACHINE, w.status, e));
			trail.push(w.status);
		}
		// PLAN done → parked; first approval → still parked; second → DEPLOYING.
		expect(trail).toEqual(["PENDING_APPROVAL", "PENDING_APPROVAL", "DEPLOYING"]);
		expect(w.approvedAtDeploy).toBe(2);
	});

	it("[slot] the slot-holding states (IN_FLIGHT) are the open states plus the unwritten APPROVED", () => {
		const open = PROMOTION_MACHINE.states.filter((s) => !TERMINAL.includes(s));
		expect([...SLOT_HOLDING].sort()).toEqual([...open, ...PROMOTION_UNWRITTEN].sort());
		for (const s of TERMINAL) expect(SLOT_HOLDING.some((x) => x === s), `${s}`).toBe(false);
	});
});

describe("the promotion table against the write-site census", () => {
	const census = buildCensus(makeTree(ROOT));
	const promotion = census.machines.find((m) => m.key === "promotion_status");
	const sites = promotion?.sites ?? [];
	const calls = sites.filter((s) => s.kind === "call:transitionPromotion");
	const events = eventsOf(PROMOTION_MACHINE);
	const named = new Set<string>(events.flatMap((e) => [...PROMOTION_EVENT_WRITERS[e]]));

	it("is declared to the census and leaves no write of environment_promotions.status outside it", () => {
		expect(promotion?.declared).toContain("apps/console/lib/state-machines/promotion.ts");
		expect(sites.filter((s) => s.verdict.startsWith("UNDECLARED")).map((s) => s.id)).toEqual([]);
		// Every site is an event through the entry point, an insert of the initial state, or the entry point.
		const other = sites.filter(
			(s) => !(s.kind === "call:transitionPromotion" && s.verdict.startsWith("event ")) && s.verdict !== "initial" && s.verdict !== "ESCAPE",
		);
		expect(other.map((s) => `${s.id}: ${s.verdict}`)).toEqual([]);
		expect(sites.filter((s) => s.verdict === "ESCAPE").map((s) => s.id)).toEqual(["apps/console/lib/promotions/transition.ts › transitionPromotion"]);
		expect(calls.length).toBeGreaterThan(0);
	});

	it("finds no write of an unwritten state (APPROVED)", () => {
		const unwritten: readonly string[] = PROMOTION_UNWRITTEN;
		expect(sites.filter((s) => s.to.some((t) => unwritten.includes(t))).map((s) => s.id)).toEqual([]);
		for (const e of events) expect(unwritten.includes(PROMOTION_EVENTS[e].to), `${e}`).toBe(false);
	});

	it("names the function behind every event, and each function fires exactly the events named for it", () => {
		const fired = new Map<string, Set<string>>();
		for (const s of calls) {
			const set = fired.get(s.fn) ?? new Set<string>();
			if (s.event !== null) set.add(s.event);
			fired.set(s.fn, set);
		}
		const unnamed = [...fired.keys()].filter((fn) => !named.has(fn));
		expect(unnamed, "a transitionPromotion caller no event names in PROMOTION_EVENT_WRITERS").toEqual([]);
		const problems: string[] = [];
		for (const fn of named) {
			const declared = events.filter((e) => PROMOTION_EVENT_WRITERS[e].some((n) => n === fn)).sort();
			const actual = [...(fired.get(fn) ?? [])].sort();
			if (declared.join(",") !== actual.join(",")) problems.push(`${fn}: declared ${declared.join("|") || "nothing"}, fires ${actual.join("|") || "nothing"}`);
		}
		expect(problems).toEqual([]);
		// Every call names its event as a literal: a computed event could be any of them.
		expect(calls.filter((s) => s.event === null).map((s) => s.id)).toEqual([]);
	});
});
