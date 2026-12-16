// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The JOB machine, model-tested (PX-L5a, #9387; spec §4.4 step 2, ruling D6). Pure: no database.
//
// 1 000 seeded sequences of up to 50 events (legal and illegal; a quarter picked from ALL events, so
// late runner reports, double claims and cancels of finished jobs are generated) are applied to two
// things at once:
//
//   * the declared table (JOB_EVENTS through JOB_MACHINE), and
//   * a REFERENCE MODEL written below as rules about a job's life ("a runner reports only on a job it
//     holds", "nothing leaves a terminal status but a re-post of the same one", "recovery only takes a
//     held job"), independently of the table. A table edit the rules do not also make fails here.
//
// The world also carries what the SQL decides beyond the status: the attempts counter and the
// apply-started marker `recover_stale_jobs` reads (a stale job is requeued below the cap and before its
// apply started, and failed otherwise — #5162), whether a runner still holds the job (`runner_id`), the
// event that ended it, and the orphan-risk flag `update_job_status` sets when a runner reports SUCCESS
// or FAILED into a job that was CANCELLED, or failed by recovery, under it (#9468). Invariants checked
// after every step:
//
//   [I1] a terminal job status never changes (a same-status re-post is not a change);
//   [I5] a job whose runner is gone reaches a terminal status: recovery never requeues past the
//        attempts cap or after the apply started, and a killed runner's job ends within its attempts;
//   [I9] a runner's SUCCESS or FAILED into a CANCELLED job is refused by the table — the refusal is the
//        `update_job_status` branch that records the late report and flags orphan risk — so it is
//        never silently SUCCESS. The flag itself is written by SQL and checked against real Postgres by
//        tests/integration/exercise-state-job.test.ts. The same holds for a job recovery FAILED under a
//        live runner (#9468): its SUCCESS is refused, its FAILED is a late report rather than a re-post,
//        and either flags orphan risk (tests/integration/recovery-failed-live-runner.test.ts);
//   [I10] a job the console ends while a runner holds it is ended by one of RUNNER_STOP_EVENTS, which
//        the heartbeat returns to that runner to stop (#9468) — except the claim route's own refusal,
//        which answers the claim itself.
//
// The table is also held to the write-site census: every write of `jobs.status` the census finds is
// performed by a function `JOB_EVENT_WRITERS` names, with exactly the targets of the events it names.
//
// Replay a failure with EXERCISE_STATE_SEED=<seed> EXERCISE_STATE_SEQUENCES=1.

import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ProvisionJobStatus } from "@/lib/db/schema/enums";
import {
	JOB_EVENT_WRITERS,
	JOB_EVENTS,
	JOB_IN_FLIGHT,
	JOB_MACHINE,
	JOB_TERMINAL,
	type JobEvent,
	RUNNER_REPORT_EVENTS,
	RUNNER_REPORT_STATUSES,
	RUNNER_STOP_EVENTS,
	isRunnerReportStatus,
} from "@/lib/state-machines/job";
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
/** `jobs.max_attempts`'s column default. */
const MAX_ATTEMPTS = 5;

const ROOT = path.resolve(__dirname, "../../../../..");

const TERMINAL: readonly ProvisionJobStatus[] = JOB_TERMINAL;
const IN_FLIGHT: readonly ProvisionJobStatus[] = JOB_IN_FLIGHT;
/** The statuses a runner holds a job in (its `runner_id` is set). */
const HELD: readonly ProvisionJobStatus[] = ["CLAIMED", "PROCESSING"];

/** The model's world: the job's status and what the SQL decides from besides it. */
interface World {
	readonly status: ProvisionJobStatus;
	/** `jobs.attempts`: recoveries so far. */
	readonly attempts: number;
	/** `execution_metadata.apply_started_at` is set: the runner reported its apply started. */
	readonly applyStarted: boolean;
	/** How many PROCESSING reports landed since the claim: the second is the apply stage. */
	readonly stages: number;
	/** `execution_metadata.orphan_risk`. */
	readonly orphanRisk: boolean;
	/** `jobs.runner_id` is set: claimed, and not requeued since. A terminal job keeps it. */
	readonly runner: boolean;
	/** The event that ended the job, as the SQL settled it; null while it is in flight. */
	readonly endedBy: JobEvent | null;
}

/** The runner's terminal outcome reports. */
const OUTCOME_REPORTS: readonly JobEvent[] = ["reportSuccess", "reportFailed"];

/** Every runner report. */
const REPORTS: readonly JobEvent[] = Object.values(RUNNER_REPORT_EVENTS);

/**
 * Whether a runner's report into `w` is a LATE report — the console ended the job under the runner
 * holding it, by a cancel or a recovery fail — which `update_job_status` records out of band and flags.
 */
function endedUnderRunner(w: World): boolean {
	return w.runner && (w.status === "CANCELLED" || (w.status === "FAILED" && w.endedBy === "recoverFail"));
}

/**
 * The REFERENCE MODEL: what each event should do, as rules about a job's life rather than as a table.
 * Returns the next status, or null when the event must be refused.
 */
function intended(status: ProvisionJobStatus, event: JobEvent): ProvisionJobStatus | null {
	switch (event) {
		case "claim":
			return status === "QUEUED" ? "CLAIMED" : null;
		case "refuseAtClaim":
			// claim_next_job fails, instead of handing out, a QUEUED job only a lapsed org's own runner could run
			return status === "QUEUED" ? "FAILED" : null;
		case "failAtClaim":
			// the claim route's refusal, only while the claim it refuses still stands
			return status === "CLAIMED" ? "FAILED" : null;
		case "reportProcessing":
			return HELD.includes(status) ? "PROCESSING" : null;
		case "reportSuccess":
		case "reportFailed":
		case "reportCancelled": {
			// a runner reports on a job it holds; a re-post of the terminal status it already wrote is idempotent
			const to: ProvisionJobStatus = event === "reportSuccess" ? "SUCCESS" : event === "reportFailed" ? "FAILED" : "CANCELLED";
			return HELD.includes(status) || status === to ? to : null;
		}
		case "cancel":
			// a person cancels any job that has not ended
			return IN_FLIGHT.includes(status) ? "CANCELLED" : null;
		case "expire":
			// the system withdraws only a job nobody claimed
			return status === "QUEUED" ? "CANCELLED" : null;
		case "recoverRequeue":
			return HELD.includes(status) ? "QUEUED" : null;
		case "recoverFail":
			return HELD.includes(status) ? "FAILED" : null;
	}
}

/** What `recover_stale_jobs` does to a held job: requeue it, or fail it at the cap or once its apply started. */
function recoverySettles(w: World): JobEvent {
	return w.applyStarted || w.attempts + 1 >= MAX_ATTEMPTS ? "recoverFail" : "recoverRequeue";
}

/** The event that really moved the job: a recovery settles the way the SQL settles it, whichever of its two events fired. */
function settledEvent(w: World, event: JobEvent): JobEvent {
	return event === "recoverRequeue" || event === "recoverFail" ? recoverySettles(w) : event;
}

/**
 * The world after a step. A recovery settles the way the SQL settles it, whichever of its two events
 * the generator fired. A runner's report into a job the console ended under it is a late report: its
 * SUCCESS or FAILED, or the PROCESSING that says its apply started, flags orphan risk (#9468) — even
 * where the table admits the report as a same-status self-move (a FAILED into a recovery-failed job).
 */
function applyStep(w: World, r: StepResult<ProvisionJobStatus, JobEvent>): World {
	if (endedUnderRunner(w) && REPORTS.includes(r.event)) {
		const stages = r.event === "reportProcessing" ? w.stages + 1 : w.stages;
		const late = OUTCOME_REPORTS.includes(r.event) || (r.event === "reportProcessing" && stages >= 2);
		// A same-status re-post (the runner's own CANCELLED) lands; nothing leaves the terminal status.
		return { ...w, stages, applyStarted: w.applyStarted || stages >= 2, orphanRisk: w.orphanRisk || late };
	}
	if (!r.ok) return w;
	if (r.event === "recoverRequeue" || r.event === "recoverFail") {
		const settled = recoverySettles(w);
		const to = JOB_EVENTS[settled].to;
		return settled === "recoverRequeue"
			? { ...w, status: to, attempts: w.attempts + 1, stages: 0, runner: false }
			: { ...w, status: to, attempts: w.attempts + 1, endedBy: settled };
	}
	if (r.event === "claim") return { ...w, status: r.to, stages: 0, runner: true };
	if (r.event === "reportProcessing") {
		const stages = w.stages + 1;
		return { ...w, status: r.to, stages, applyStarted: w.applyStarted || stages >= 2 };
	}
	const ended = TERMINAL.includes(r.to) && !TERMINAL.includes(r.from);
	return { ...w, status: r.to, endedBy: ended ? r.event : w.endedBy };
}

/** The invariants after one step, as sentences. */
function invariants(before: World, w: World, r: StepResult<ProvisionJobStatus, JobEvent>): string[] {
	const v: string[] = [];
	const want = intended(r.from, r.event);
	if (r.ok && want !== r.to) v.push(`table≠reference: ${r.event} from ${r.from} → ${r.to}, the rules say ${want ?? "refuse"}`);
	if (!r.ok && want !== null) v.push(`table≠reference: ${r.event} from ${r.from} refused, the rules say → ${want}`);
	// [I1]
	if (TERMINAL.includes(r.from) && w.status !== r.from) v.push(`I1: terminal ${r.from} became ${w.status} by ${r.event}`);
	// [I5]
	if ((r.event === "recoverRequeue" || r.event === "recoverFail") && r.ok) {
		if (w.status === "QUEUED" && before.applyStarted) v.push("I5: a job whose apply started was requeued (#5162)");
		if (w.status === "QUEUED" && w.attempts >= MAX_ATTEMPTS) v.push(`I5: requeued at ${w.attempts} attempts, past the cap of ${MAX_ATTEMPTS}`);
	}
	if (IN_FLIGHT.includes(w.status) && w.attempts > MAX_ATTEMPTS) v.push(`I5: in flight after ${w.attempts} recoveries`);
	// [I9]
	if (endedUnderRunner(before) && OUTCOME_REPORTS.includes(r.event)) {
		const ended = `a ${before.status} job ended by ${before.endedBy ?? "?"}`;
		if (r.ok && r.to !== r.from) v.push(`I9: ${r.event} moved ${ended}`);
		if (!w.orphanRisk) v.push(`I9: ${r.event} into ${ended} was not flagged as orphan risk`);
	}
	if (r.from === "CANCELLED" && OUTCOME_REPORTS.includes(r.event) && r.ok) v.push(`I9: ${r.event} was applied to a CANCELLED job`);
	// [I10]
	const settled = settledEvent(before, r.event);
	if (r.ok && before.runner && HELD.includes(r.from) && TERMINAL.includes(w.status) && !REPORTS.includes(settled)) {
		const stops: readonly JobEvent[] = RUNNER_STOP_EVENTS;
		if (settled !== "failAtClaim" && !stops.includes(settled)) {
			v.push(`I10: ${settled} ended a job its runner still holds, and the runner is never told to stop`);
		}
	}
	return v;
}

/** The world a job starts in: inserted QUEUED. */
const FRESH: World = { status: "QUEUED", attempts: 0, applyStarted: false, stages: 0, orphanRisk: false, runner: false, endedBy: null };

/** Runs the model and returns its report. */
function run(sequences: number, seed: number) {
	let before = FRESH;
	return runModel<ProvisionJobStatus, JobEvent, World>({
		machine: JOB_MACHINE,
		sequences,
		maxLength: MAX_LENGTH,
		seed,
		start: () => FRESH,
		stateOf: (w) => w.status,
		apply: (w, r) => {
			before = w;
			return applyStep(w, r);
		},
		invariants: (w, r) => invariants(before, w, r),
	});
}

describe("the job machine (declared: JOB_EVENTS)", () => {
	it("is a well-formed machine over its own enum", () => {
		expect(machineProblems(JOB_MACHINE)).toEqual([]);
		expect(JOB_MACHINE.table).toBe(JOB_EVENTS);
		expect(reachableStates(JOB_MACHINE)).toEqual(JOB_MACHINE.states);
		expect([...JOB_MACHINE.terminal].sort()).toEqual(["CANCELLED", "FAILED", "SUCCESS"]);
	});

	it("agrees with the reference rules on every (state, event) pair", () => {
		const disagreements: string[] = [];
		for (const s of JOB_MACHINE.states) {
			const enabled = enabledEvents(JOB_MACHINE, s);
			for (const e of eventsOf(JOB_MACHINE)) {
				const want = intended(s, e);
				const got = enabled.includes(e) ? JOB_MACHINE.table[e].to : null;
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

	it("[I1] no event leaves a terminal status; only a runner's re-post of the same status is accepted", () => {
		for (const s of TERMINAL) {
			for (const e of enabledEvents(JOB_MACHINE, s)) {
				expect(JOB_MACHINE.table[e].to, `${e} from ${s}`).toBe(s);
			}
		}
	});

	it("[I5] a killed runner's job ends within its attempts: claims and recoveries alone reach a terminal status", () => {
		for (const start of IN_FLIGHT) {
			let w: World = { ...FRESH, status: start };
			let steps = 0;
			while (!TERMINAL.includes(w.status) && steps < 4 * MAX_ATTEMPTS) {
				// Nobody reports: the runner that claims it dies every time, and recovery finds it.
				const event: JobEvent = w.status === "QUEUED" ? "claim" : recoverySettles(w);
				const r = step(JOB_MACHINE, w.status, event);
				expect(r.ok, `${event} from ${w.status}`).toBe(true);
				w = applyStep(w, r);
				steps++;
			}
			expect(w.status, `from ${start}`).toBe("FAILED");
			expect(w.attempts).toBe(MAX_ATTEMPTS);
		}
	});

	it("[I5] a job whose apply started is failed for reconciliation, never requeued (#5162)", () => {
		let w: World = FRESH;
		for (const e of ["claim", "reportProcessing", "reportProcessing", "recoverRequeue"] satisfies JobEvent[]) {
			const r = step(JOB_MACHINE, w.status, e);
			expect(r.ok, `${e} from ${w.status}`).toBe(true);
			w = applyStep(w, r);
		}
		expect(w.status).toBe("FAILED");
		expect(w.attempts).toBe(1);
	});

	it("[I9] a runner's late SUCCESS or FAILED into a CANCELLED job is refused, and so flagged, never SUCCESS", () => {
		for (const e of OUTCOME_REPORTS) {
			const r = step(JOB_MACHINE, "CANCELLED", e);
			expect(r.ok, `${e}`).toBe(false);
			const after = applyStep({ ...FRESH, status: "CANCELLED", runner: true, endedBy: "cancel" }, r);
			expect(after).toMatchObject({ status: "CANCELLED", orphanRisk: true });
		}
		// The runner's own CANCELLED re-post still lands (it carries its orphan-risk metadata).
		expect(step(JOB_MACHINE, "CANCELLED", "reportCancelled").ok).toBe(true);
	});

	it("[I9] a live runner's late SUCCESS or FAILED into a job recovery FAILED at the cap is flagged, and the job stays FAILED (#9468)", () => {
		// Claimed, then recovered four times by the stalled-but-alive rule, each time reclaimed; the fifth
		// recovery fails it with the runner still holding it.
		let w: World = FRESH;
		for (let i = 0; i < MAX_ATTEMPTS; i++) {
			w = applyStep(w, step(JOB_MACHINE, w.status, "claim"));
			w = applyStep(w, step(JOB_MACHINE, w.status, "recoverRequeue"));
		}
		expect(w).toMatchObject({ status: "FAILED", attempts: MAX_ATTEMPTS, runner: true, endedBy: "recoverFail", orphanRisk: false });
		for (const e of OUTCOME_REPORTS) {
			const after = applyStep(w, step(JOB_MACHINE, w.status, e));
			expect(after, `${e}`).toMatchObject({ status: "FAILED", orphanRisk: true });
		}
		// The apply-started PROCESSING (its second stage) is late too, and flags it.
		const once = applyStep(w, step(JOB_MACHINE, w.status, "reportProcessing"));
		expect(once.orphanRisk).toBe(false);
		expect(applyStep(once, step(JOB_MACHINE, once.status, "reportProcessing"))).toMatchObject({ status: "FAILED", orphanRisk: true });
	});

	it("[I10] the events that end a job under its runner are exactly the stop events, and each leaves a terminal status", () => {
		const fromHeld = eventsOf(JOB_MACHINE).filter((e) => {
			const from: readonly ProvisionJobStatus[] = JOB_EVENTS[e].from;
			return !REPORTS.includes(e) && e !== "failAtClaim" && from.some((f) => HELD.includes(f)) && TERMINAL.includes(JOB_EVENTS[e].to);
		});
		expect([...fromHeld].sort()).toEqual([...RUNNER_STOP_EVENTS].sort());
	});

	it("names each runner report's event, and each report moves the job to the status reported", () => {
		expect([...RUNNER_REPORT_STATUSES].sort()).toEqual(Object.keys(RUNNER_REPORT_EVENTS).sort());
		for (const s of RUNNER_REPORT_STATUSES) {
			expect(isRunnerReportStatus(s)).toBe(true);
			expect(JOB_EVENTS[RUNNER_REPORT_EVENTS[s]].to).toBe(s);
			expect(JOB_EVENT_WRITERS[RUNNER_REPORT_EVENTS[s]]).toEqual(["update_job_status"]);
		}
		for (const bad of ["QUEUED", "CLAIMED", "success", "", null, 1]) expect(isRunnerReportStatus(bad), `${String(bad)}`).toBe(false);
	});
});

describe("the job table against the write-site census", () => {
	const census = buildCensus(makeTree(ROOT));
	const job = census.machines.find((m) => m.key === "provision_job_status");
	// The writes that move a job: not the inserts (the census holds them to the initial state), not a TS
	// call of a SQL function (its writes are the function's own sites), and not a wrapper's forwarding.
	const writes = (job?.sites ?? []).filter((s) => !s.kind.includes("insert") && !s.kind.startsWith("rpc:") && !s.verdict.startsWith("wrapper"));
	const events = eventsOf(JOB_MACHINE);
	const named = new Set<string>(events.flatMap((e) => [...JOB_EVENT_WRITERS[e]]));

	/**
	 * Where the SQL's guard is deliberately WIDER than the table, with why that is unreachable. Each is
	 * pinned at the database tier.
	 */
	const SQL_WIDER: Readonly<Record<string, readonly ProvisionJobStatus[]>> = {
		// update_job_status admits any non-terminal status, but also requires runner_id = the reporting
		// runner, which a QUEUED job never carries (claim_next_job sets it with CLAIMED, recover_stale_jobs
		// clears it with QUEUED). tests/integration/exercise-state-job.test.ts: a report on a QUEUED job is
		// refused as not owned.
		update_job_status: ["QUEUED"],
	};

	it("is declared to the census and leaves no write of jobs.status outside it", () => {
		expect(job?.declared).toContain("apps/console/lib/state-machines/job.ts");
		expect((job?.sites ?? []).filter((s) => s.verdict.startsWith("UNDECLARED")).map((s) => s.id)).toEqual([]);
		expect(writes.length).toBeGreaterThan(0);
	});

	it("names the function behind every write, and every name is a write", () => {
		const unnamed = [...new Set(writes.map((s) => s.fn))].filter((fn) => !named.has(fn));
		expect(unnamed, "a write of jobs.status no event names in JOB_EVENT_WRITERS").toEqual([]);
		const stale = [...named].filter((fn) => !writes.some((s) => s.fn === fn));
		expect(stale, "a JOB_EVENT_WRITERS name the census finds no write in").toEqual([]);
	});

	it("gives each writer exactly the targets of the events that name it, from no wider a from-set", () => {
		const problems: string[] = [];
		for (const fn of named) {
			const mine = events.filter((e) => JOB_EVENT_WRITERS[e].some((n) => n === fn));
			const sites = writes.filter((s) => s.fn === fn);
			const declaredTo = new Set<string>(mine.map((e) => JOB_EVENTS[e].to));
			const declaredFrom = new Set<string>(mine.flatMap((e) => JOB_EVENTS[e].from));
			// Targets: a site whose target is read as literals must write exactly what its events declare.
			const literal = sites.filter((s) => s.dynamic === null);
			const writtenTo = new Set<string>(literal.flatMap((s) => s.to));
			if (literal.length === sites.length) {
				const missing = [...declaredTo].filter((t) => !writtenTo.has(t));
				if (missing.length > 0) problems.push(`${fn}: declared to ${missing.join(", ")}, never written`);
			}
			for (const t of writtenTo) if (!declaredTo.has(t)) problems.push(`${fn}: writes ${t}, which no event it performs moves to`);
			// From-sets: the guard's states must be states some event of the writer moves from.
			const wider = new Set<string>(SQL_WIDER[fn] ?? []);
			for (const s of sites) {
				for (const f of s.from ?? []) {
					if (!declaredFrom.has(f) && !wider.has(f)) problems.push(`${s.id}: moves from ${f}, which no event it performs moves from`);
				}
			}
		}
		expect(problems).toEqual([]);
	});
});
