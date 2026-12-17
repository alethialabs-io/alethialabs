// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The APPLY-APPROVAL machine, model-tested (PX-L5d, #9390; spec §4.4 step 2, ruling D6). Pure: no
// database.
//
// 1 000 seeded sequences of up to 50 events (legal and illegal; a quarter picked from ALL events, so
// double decisions, a consume of an undecided or rejected request and a second consume are generated)
// are applied to two things at once:
//
//   * the declared table (APPLY_APPROVAL_EVENTS through APPLY_APPROVAL_MACHINE), and
//   * a REFERENCE MODEL written below as rules about an approval's life ("a request is decided once,
//     by a person", "only an approved request is used, and only once", "expiry and supersession void
//     only what is still live"), independently of the table. A table edit the rules do not also make
//     fails here.
//
// The world also carries what the queue gate decides beyond the status: who decided, and the jobs
// queued on the approval with the digest each was stamped with. Invariants checked after every step:
//
//   [I4] no job is queued without the approval being consumed by it, decided by a person, bound to
//        the approved plan digest; and an approval queues at most one job;
//   [term] a terminal approval status (rejected, expired, superseded, consumed) never changes;
//   [read] what the approvals API shows for a live row past its expiry or whose binding moved
//        (lib/approvals/read.ts, through settledApprovalStatus) is the status the writer would write.
//
// The table is also held to the write-site census: every write of `apply_approvals.status` the census
// finds is performed by a function `APPLY_APPROVAL_EVENT_WRITERS` names, with exactly the targets of the
// events it names. The database tier (tests/integration/exercise-state-approval.test.ts) drives the
// real decide and gate code under 16 concurrent actors.
//
// Replay a failure with EXERCISE_STATE_SEED=<seed> EXERCISE_STATE_SEQUENCES=1.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APPROVAL_STATUSES } from "@/lib/approvals/types";
import { applyApprovalStatus } from "@/lib/db/schema/enums";
import {
	APPLY_APPROVAL_EVENT_WRITERS,
	APPLY_APPROVAL_EVENTS,
	APPLY_APPROVAL_LIVE,
	APPLY_APPROVAL_MACHINE,
	APPLY_APPROVAL_TERMINAL,
	type ApplyApprovalEvent,
	type ApplyApprovalStatus,
	isLiveApproval,
	settledApprovalStatus,
} from "@/lib/state-machines/apply-approval";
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

const TERMINAL: readonly ApplyApprovalStatus[] = APPLY_APPROVAL_TERMINAL;
const LIVE: readonly ApplyApprovalStatus[] = APPLY_APPROVAL_LIVE;

/** The digest the approval was requested against. */
const APPROVED_DIGEST = "a".repeat(64);

/** A job the gate queued on the approval. */
interface QueuedJob {
	/** The plan digest the job was stamped with. */
	readonly digest: string;
}

/** The model's world: the approval's status and what the gate decides from besides it. */
interface World {
	readonly status: ApplyApprovalStatus;
	/** The approval's `approver_user_id` is set: a person decided it. */
	readonly decidedByPerson: boolean;
	/** `consumed_at` is set. */
	readonly consumedAt: boolean;
	/** The jobs queued on it. */
	readonly jobs: readonly QueuedJob[];
}

/**
 * The REFERENCE MODEL: what each event should do, as rules about an approval's life rather than as a
 * table. Returns the next status, or null when the event must be refused.
 */
function intended(status: ApplyApprovalStatus, event: ApplyApprovalEvent): ApplyApprovalStatus | null {
	const live = status === "pending" || status === "approved";
	switch (event) {
		case "approve":
			// a request is decided once: only one nobody has decided yet
			return status === "pending" ? "approved" : null;
		case "reject":
			return status === "pending" ? "rejected" : null;
		case "expire":
			// time voids only what still holds something
			return live ? "expired" : null;
		case "supersede":
			// a moved binding voids only what still holds something
			return live ? "superseded" : null;
		case "consume":
			// only a decided-yes request is used, and a used one is never used again
			return status === "approved" ? "consumed" : null;
	}
}

/** The world after a step: an approve records the person, a consume queues one job bound to the digest. */
function applyStep(w: World, r: StepResult<ApplyApprovalStatus, ApplyApprovalEvent>): World {
	if (!r.ok) return w;
	switch (r.event) {
		case "approve":
		case "reject":
			return { ...w, status: r.to, decidedByPerson: true };
		case "consume":
			return { ...w, status: r.to, consumedAt: true, jobs: [...w.jobs, { digest: APPROVED_DIGEST }] };
		case "expire":
		case "supersede":
			return { ...w, status: r.to };
	}
}

/** The invariants after one step, as sentences. */
function invariants(w: World, r: StepResult<ApplyApprovalStatus, ApplyApprovalEvent>): string[] {
	const v: string[] = [];
	const want = intended(r.from, r.event);
	if (r.ok && want !== r.to) v.push(`table≠reference: ${r.event} from ${r.from} → ${r.to}, the rules say ${want ?? "refuse"}`);
	if (!r.ok && want !== null) v.push(`table≠reference: ${r.event} from ${r.from} refused, the rules say → ${want}`);
	// [term]
	if (TERMINAL.includes(r.from) && w.status !== r.from) v.push(`term: terminal ${r.from} became ${w.status} by ${r.event}`);
	// [I4]
	if (w.jobs.length > 0) {
		if (w.status !== "consumed") v.push(`I4: a job is queued on an approval that is ${w.status}, not consumed`);
		if (!w.decidedByPerson) v.push("I4: a job is queued on an approval no person decided");
		if (w.jobs.some((j) => j.digest !== APPROVED_DIGEST)) v.push("I4: a queued job is not bound to the approved plan digest");
	}
	if (w.jobs.length > 1) v.push(`I4: one approval queued ${w.jobs.length} jobs`);
	// The database's `apply_approvals_consumed_shape`: consumed exactly when consumed_at is set.
	if ((w.status === "consumed") !== w.consumedAt) v.push(`consumed_shape: status ${w.status} with consumed_at ${w.consumedAt ? "set" : "unset"}`);
	// [read]
	for (const e of ["expire", "supersede"] satisfies ApplyApprovalEvent[]) {
		const shown = settledApprovalStatus(w.status, e);
		const written = intended(w.status, e) ?? w.status;
		if (shown !== written) v.push(`read: a ${w.status} row the ${e} rule leaves ${written} is shown as ${shown}`);
	}
	return v;
}

/** The world an approval starts in: requested, pending. */
const FRESH: World = { status: "pending", decidedByPerson: false, consumedAt: false, jobs: [] };

/** Runs the model and returns its report. */
function run(sequences: number, seed: number) {
	return runModel<ApplyApprovalStatus, ApplyApprovalEvent, World>({
		machine: APPLY_APPROVAL_MACHINE,
		sequences,
		maxLength: MAX_LENGTH,
		seed,
		start: () => FRESH,
		stateOf: (w) => w.status,
		apply: applyStep,
		invariants,
	});
}

describe("the apply-approval machine (declared: APPLY_APPROVAL_EVENTS)", () => {
	it("is a well-formed machine over its own enum, and the API's status list is that enum", () => {
		expect(machineProblems(APPLY_APPROVAL_MACHINE)).toEqual([]);
		expect(APPLY_APPROVAL_MACHINE.table).toBe(APPLY_APPROVAL_EVENTS);
		expect(reachableStates(APPLY_APPROVAL_MACHINE)).toEqual(APPLY_APPROVAL_MACHINE.states);
		expect([...APPLY_APPROVAL_MACHINE.terminal].sort()).toEqual(["consumed", "expired", "rejected", "superseded"]);
		expect([...APPROVAL_STATUSES]).toEqual([...applyApprovalStatus.enumValues]);
		expect([...LIVE, ...TERMINAL].sort()).toEqual([...APPLY_APPROVAL_MACHINE.states].sort());
	});

	it("agrees with the reference rules on every (state, event) pair", () => {
		const disagreements: string[] = [];
		for (const s of APPLY_APPROVAL_MACHINE.states) {
			const enabled = enabledEvents(APPLY_APPROVAL_MACHINE, s);
			for (const e of eventsOf(APPLY_APPROVAL_MACHINE)) {
				const want = intended(s, e);
				const got = enabled.includes(e) ? APPLY_APPROVAL_MACHINE.table[e].to : null;
				if (want !== got) disagreements.push(`${e} from ${s}: table ${got ?? "refuses"}, rules ${want ?? "refuse"}`);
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

	it("[I4] only an approved approval is consumed, it is consumed once, and nothing else reaches consumed", () => {
		for (const s of APPLY_APPROVAL_MACHINE.states) {
			expect(step(APPLY_APPROVAL_MACHINE, s, "consume").ok, `consume from ${s}`).toBe(s === "approved");
		}
		const into = eventsOf(APPLY_APPROVAL_MACHINE).filter((e) => APPLY_APPROVAL_EVENTS[e].to === "consumed");
		expect(into).toEqual(["consume"]);
		// …and the only way into approved is a person's decision.
		const intoApproved = eventsOf(APPLY_APPROVAL_MACHINE).filter((e) => APPLY_APPROVAL_EVENTS[e].to === "approved");
		expect(intoApproved).toEqual(["approve"]);
	});

	it("[term] no event leaves a terminal status", () => {
		for (const s of TERMINAL) expect(enabledEvents(APPLY_APPROVAL_MACHINE, s), `${s}`).toEqual([]);
	});

	it("[read] the effective status the API shows is the status expiry or supersession would write", () => {
		for (const s of APPLY_APPROVAL_MACHINE.states) {
			expect(isLiveApproval(s), `${s}`).toBe(s === "pending" || s === "approved");
			expect(settledApprovalStatus(s, "expire"), `expire ${s}`).toBe(isLiveApproval(s) ? "expired" : s);
			expect(settledApprovalStatus(s, "supersede"), `supersede ${s}`).toBe(isLiveApproval(s) ? "superseded" : s);
		}
	});

	it("names as LIVE exactly the statuses the live-request unique indexes hold", () => {
		const schema = readFileSync(path.join(ROOT, "apps/console/lib/db/schema/agent-surface.ts"), "utf8");
		const predicates = [...schema.matchAll(/status IN \(([^)]*)\)/g)].map((m) => m[1]);
		expect(predicates.length).toBeGreaterThanOrEqual(2);
		for (const p of predicates) {
			const listed = [...p.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
			expect(listed).toEqual([...LIVE].sort());
		}
	});
});

describe("the apply-approval table against the write-site census", () => {
	const census = buildCensus(makeTree(ROOT));
	const approval = census.machines.find((m) => m.key === "apply_approval_status");
	// The writes that move an approval: of the governed column, not the inserts (the census holds them
	// to the initial state).
	const writes = (approval?.sites ?? []).filter((s) => s.column === "apply_approvals.status" && !s.kind.includes("insert"));
	const events = eventsOf(APPLY_APPROVAL_MACHINE);
	const named = new Set<string>(events.flatMap((e) => [...APPLY_APPROVAL_EVENT_WRITERS[e]]));

	it("is declared to the census and leaves no write of apply_approvals.status outside it", () => {
		expect(approval?.declared).toContain("apps/console/lib/state-machines/apply-approval.ts");
		expect((approval?.sites ?? []).filter((s) => s.verdict.startsWith("UNDECLARED")).map((s) => s.id)).toEqual([]);
		expect(writes.length).toBeGreaterThan(0);
		// An insert writes the initial state only.
		const inserts = (approval?.sites ?? []).filter((s) => s.column === "apply_approvals.status" && s.kind.includes("insert"));
		expect(inserts.filter((s) => s.verdict !== "initial").map((s) => s.id)).toEqual([]);
	});

	it("names the function behind every write, and every name is a write", () => {
		const unnamed = [...new Set(writes.map((s) => s.fn))].filter((fn) => !named.has(fn));
		// A write of apply_approvals.status no event names in APPLY_APPROVAL_EVENT_WRITERS:
		expect(unnamed).toEqual([]);
		const stale = [...named].filter((fn) => !writes.some((s) => s.fn === fn));
		// An APPLY_APPROVAL_EVENT_WRITERS name the census finds no write in:
		expect(stale).toEqual([]);
	});

	it("gives each writer exactly the targets of the events that name it, from no wider a from-set", () => {
		const problems: string[] = [];
		for (const fn of named) {
			const mine = events.filter((e) => APPLY_APPROVAL_EVENT_WRITERS[e].some((n) => n === fn));
			const sites = writes.filter((s) => s.fn === fn);
			const declaredTo = new Set<string>(mine.map((e) => APPLY_APPROVAL_EVENTS[e].to));
			const declaredFrom = new Set<string>(mine.flatMap((e) => APPLY_APPROVAL_EVENTS[e].from));
			const literal = sites.filter((s) => s.dynamic === null);
			const writtenTo = new Set<string>(literal.flatMap((s) => s.to));
			if (literal.length === sites.length) {
				const missing = [...declaredTo].filter((t) => !writtenTo.has(t));
				if (missing.length > 0) problems.push(`${fn}: declared to ${missing.join(", ")}, never written`);
			}
			for (const t of writtenTo) if (!declaredTo.has(t)) problems.push(`${fn}: writes ${t}, which no event it performs moves to`);
			for (const s of sites) {
				if (s.from === null) problems.push(`${s.id}: its guard names no from-state`);
				for (const f of s.from ?? []) {
					if (!declaredFrom.has(f)) problems.push(`${s.id}: moves from ${f}, which no event it performs moves from`);
				}
			}
		}
		expect(problems).toEqual([]);
	});
});
