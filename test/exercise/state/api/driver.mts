// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE STATE-MACHINE API TIER (PX-L5e, #9427; product-exercise spec §4.4 step 4, invariant I6).
//
// Seeded random sequences of user actions against the ephemeral console, read back after every step.
// Each sequence gets a fresh world (world.mts): an organization, a service token, a stub runner and one
// environment of the demo catalog. A step is one to four actions issued at once (the spec's ceiling of
// four concurrent actors): the user's plan, destroy plan, approval requests, deploy, destroy and cancel
// over the CLI's HTTP API; the person's approve and reject; the runner's claim, start, success,
// failure and death. After every step the invariants are read back from the API and the database:
//
//   I1  a terminal job status never changes;
//   I2  at most one PLAN, DEPLOY or DESTROY is in flight on the environment;
//   I3  a DESTROYED environment holds no in-flight deploy or destroy it did not enqueue afresh;
//   I4  every DEPLOY and DESTROY job consumed an approval bound to its plan and that plan's digest;
//   I5  a killed runner's job leaves the runner (requeued or failed) within the recovery loop's tick, and
//       at the end of a sequence every job reaches a terminal status once a live runner works the queue;
//   I6  the console's read (`environments.overview`), the CLI's (`GET /api/cli/projects/:id/environments`)
//       and the database agree on the environment's status at one instant;
//   I8  no component is ACTIVE under a DESTROYED environment;
//   I9  a job the runner finished after it was cancelled stays CANCELLED and is flagged as orphan risk;
//   I10 no action is answered with a 5xx: a refusal is a 4xx (409 for a state conflict), never a crash.
//
// I6's MCP leg (`get_resource`) is NOT read here: the remote MCP endpoint takes only an OAuth access
// token from Better Auth's MCP flow, and no harness mints one yet (the PX-L4 MCP nightly is
// dispatch-only for the same reason). The two reads that exist are compared with the database.
//
// A failing sequence prints its seed, is SHRUNK (model.mts `shrink`, each candidate on a fresh world)
// and printed again in replayable form:
//
//   EXERCISE_STATE_API_SEED=<seed> EXERCISE_STATE_API_SEQUENCES=1              (regenerates it)
//   EXERCISE_STATE_API_REPLAY='<the printed JSON>'                             (the shrunk sequence)
//
// Concurrency makes a replay faithful in its actions, not in their interleaving: four actions issued
// at once land in whatever order the console serves them.
//
// Environment: ALETHIA_CONSOLE_ORIGIN (default http://localhost:3000), EXERCISE_STATE_API_SEED,
// EXERCISE_STATE_API_SEQUENCES (default 8), EXERCISE_STATE_API_STEPS (default 25),
// EXERCISE_STATE_API_SHRINK_RUNS (default 20), EXERCISE_STATE_API_SHRINK_SECONDS (default 900),
// EXERCISE_STATE_API_REPORT (a JSON report path). `--self-test` runs model.mts's self-test only.
//
// Run from apps/console, so the console's tsconfig paths resolve, with NODE_PATH at the committed
// `server-only` stubs (the console modules it loads import that Next.js marker):
//   NODE_PATH=$PWD/apps/console/scripts/e2e/node-stubs pnpm -C apps/console exec tsx ../../test/exercise/state/api/driver.mts

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

import {
	type Action,
	type ActionKind,
	type InvariantId,
	type Step,
	type Violation,
	choose,
	formatSequence,
	generateSequence,
	parseSequence,
	selfTest,
	shrink,
} from "./model.mts";
import {
	type Answer,
	type JobRow,
	type World,
	asConsole,
	asRunner,
	asUser,
	decide,
	excerpt,
	field,
	lapseRunner,
	readActiveComponents,
	readApprovals,
	readEnv,
	readJobs,
	seedWorld,
	text,
	uuid,
} from "./world.mts";

const IN_FLIGHT = ["QUEUED", "CLAIMED", "PROCESSING"];
const TERMINAL = ["SUCCESS", "FAILED", "CANCELLED"];
/** The job types that move the environment's state (ENV_TRANSITIONS' enqueue events). */
const ENV_MUTATING = ["PLAN", "DEPLOY", "DESTROY"];
/** How long a killed runner's job may take to leave it: one recovery tick (60 s) plus margin. */
const RECOVERY_WAIT_MS = 100_000;

/** Reads an integer from the environment, or the default. */
function intEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) throw new Error(`${name}=${raw} is not a non-negative integer`);
	return n;
}

/** What one action did, for the report and for I10. */
interface Outcome {
	readonly kind: ActionKind;
	readonly what: string;
	readonly status: number | "refused" | "decided" | "noop" | "threw";
	readonly detail?: string;
}

/** Counts across the whole run, so a run that never reached the interesting states cannot read green. */
interface Coverage {
	actions: Record<string, number>;
	answers: Record<string, number>;
	jobStatuses: Record<string, number>;
	envStatuses: Record<string, number>;
	/** Answers that mean the HARNESS is wrong, not the product: an unauthenticated call or a wrong method. */
	harnessErrors: string[];
	i6Measured: number;
	i6Unmeasured: number;
	i6Skipped: number;
	kills: number;
	/** Sequences that ended with the environment in flight and no job (a cancel's leftover). */
	stranded: number;
	/** For each, how long the convergence backstop took to settle it. */
	strandedSettledSeconds: number[];
}

const coverage: Coverage = { actions: {}, answers: {}, jobStatuses: {}, envStatuses: {}, harnessErrors: [], i6Measured: 0, i6Unmeasured: 0, i6Skipped: 0, kills: 0, stranded: 0, strandedSettledSeconds: [] };

/** Adds one to a counter. */
function bump(counter: Record<string, number>, key: string): void {
	counter[key] = (counter[key] ?? 0) + 1;
}

/** The stub runner's memory of what it holds, and what the invariants need to remember between steps. */
interface RunState {
	held: Set<string>;
	started: Set<string>;
	terminalSeen: Map<string, string>;
	finishedAfterCancel: Map<string, string>;
	killTimeouts: string[];
	i6Failures: string[];
	seenJobs: Set<string>;
	seenEnvStatuses: Set<string>;
}

/** A fresh run state. */
function newState(): RunState {
	return {
		held: new Set(),
		started: new Set(),
		terminalSeen: new Map(),
		finishedAfterCancel: new Map(),
		killTimeouts: [],
		i6Failures: [],
		seenJobs: new Set(),
		seenEnvStatuses: new Set(),
	};
}

/** A digest the stub reports for a plan: stable per job, a real SHA-256 shape. */
function planDigest(jobId: string): string {
	return createHash("sha256").update(`px-api-plan:${jobId}`).digest("hex");
}

/**
 * The candidate an action works on: usually the newest (what a person would pick), one time in four
 * any of them by the pick, so stale plans and approvals are exercised too.
 */
function newestMostly<T>(items: readonly T[], pick: number): T | undefined {
	if (items.length === 0) return undefined;
	return pick % 4 === 0 ? choose(items, Math.floor(pick / 4)) : items[items.length - 1];
}

/** An outcome from an HTTP answer. */
function answered(kind: ActionKind, what: string, a: Answer): Outcome {
	return { kind, what, status: a.status, detail: a.status >= 300 ? excerpt(a.body) : undefined };
}

/**
 * The runner's heartbeat. When `obey` it does what the real runner does with the stop list
 * (`cancelIfRunning`): tears the job down and reports CANCELLED, which is what settles the
 * environment. Otherwise it ignores the list, as a runner that is wedged or about to die does.
 */
async function heartbeat(w: World, s: RunState, obey: boolean): Promise<Answer> {
	const a = await asRunner(w, "/api/runners/heartbeat", { version: "px-api-stub", providers: [] });
	const stop = field(a.body, "cancelled_job_ids");
	if (obey && Array.isArray(stop)) {
		for (const id of stop) {
			if (typeof id !== "string" || !s.held.has(id)) continue;
			await asRunner(w, `/api/jobs/${uuid(id)}/status`, { status: "CANCELLED", error_message: "Cancelled by user" }, "PUT");
			s.held.delete(id);
			s.started.delete(id);
		}
	}
	return a;
}

/** Posts a status for a held job, recording whether it was cancelled beforehand (I9). */
async function report(w: World, s: RunState, jobId: string, status: "PROCESSING" | "SUCCESS" | "FAILED"): Promise<Answer> {
	const jobs = await readJobs(w);
	const job = jobs.find((j) => j.id === jobId);
	const before = job?.status ?? "?";
	let metadata: Record<string, unknown> | undefined;
	if (status === "SUCCESS" && job?.job_type === "PLAN") {
		metadata = job.destroy_plan
			? { plan_file_sha256: planDigest(jobId) }
			: { verify_receipt: { receipt: { plan_sha256: planDigest(jobId) } }, plan_file_sha256: planDigest(jobId) };
	}
	const a = await asRunner(
		w,
		`/api/jobs/${uuid(jobId)}/status`,
		{
			status,
			error_message: status === "FAILED" ? "px-api tier: the generated sequence failed this job" : undefined,
			execution_metadata: metadata,
		},
		"PUT",
	);
	// Only a report the route served (applied, or refused as a conflict) reached update_job_status.
	const served = a.status === 200 || a.status === 409;
	if (served && (status === "SUCCESS" || status === "FAILED") && before === "CANCELLED") s.finishedAfterCancel.set(jobId, status);
	return a;
}

/** Runs one action against the world. */
async function act(w: World, s: RunState, action: Action): Promise<Outcome> {
	const { kind, pick } = action;
	bump(coverage.actions, kind);
	switch (kind) {
		case "plan":
		case "planDestroy": {
			const a = await asUser(w, "POST", "/api/jobs", {
				job_type: "PLAN",
				configuration_id: w.projectId,
				environment_id: w.envId,
				...(kind === "planDestroy" ? { destroy_plan: true } : {}),
			});
			return answered(kind, kind === "plan" ? "PLAN" : "PLAN (destroy)", a);
		}
		case "requestDeploy":
		case "requestDestroy": {
			const destroy = kind === "requestDestroy";
			const plans = (await readJobs(w)).filter((j) => j.job_type === "PLAN" && j.status === "SUCCESS" && j.destroy_plan === destroy);
			// With no plan of the right mode, ask for an approval of the other mode's plan: an illegal
			// request the console must refuse with a 4xx.
			const pool = plans.length > 0 ? plans : (await readJobs(w)).filter((j) => j.job_type === "PLAN");
			const plan = newestMostly(pool, pick);
			if (!plan) return { kind, what: "no plan to ask about", status: "noop" };
			const a = await asUser(w, "POST", "/api/approvals", { plan_job_id: plan.id, operation: destroy ? "destroy" : "deploy" });
			return answered(kind, `approval for plan ${plan.id.slice(0, 8)}`, a);
		}
		case "deploy":
		case "destroy": {
			const destroy = kind === "destroy";
			const approvals = (await readApprovals(w)).filter((x) => x.status === "approved" && x.operation === (destroy ? "destroy" : "deploy"));
			const approval = newestMostly(approvals, pick);
			if (!approval) {
				// No approval to present: send the request without one. A service token is refused (4xx).
				const plan = choose((await readJobs(w)).filter((j) => j.job_type === "PLAN").reverse(), pick);
				const a = await asUser(w, "POST", "/api/jobs", {
					job_type: destroy ? "DESTROY" : "DEPLOY",
					configuration_id: w.projectId,
					environment_id: w.envId,
					...(plan && !destroy ? { plan_job_id: plan.id } : {}),
				});
				return answered(kind, `${destroy ? "DESTROY" : "DEPLOY"} without an approval`, a);
			}
			const a = await asUser(w, "POST", "/api/jobs", {
				job_type: destroy ? "DESTROY" : "DEPLOY",
				configuration_id: w.projectId,
				environment_id: w.envId,
				approval_id: approval.id,
				...(destroy ? {} : { plan_job_id: approval.plan_job_id }),
			});
			return answered(kind, `${destroy ? "DESTROY" : "DEPLOY"} with approval ${approval.id.slice(0, 8)}`, a);
		}
		case "cancel": {
			const jobs = await readJobs(w);
			const live = jobs.filter((j) => IN_FLIGHT.includes(j.status));
			// Nothing in flight: cancel a finished job, which must be refused, not crash.
			const job = choose(live.length > 0 ? live : jobs, pick);
			if (!job) return { kind, what: "no job to cancel", status: "noop" };
			const a = await asUser(w, "POST", `/api/cli/jobs/${uuid(job.id)}/cancel`, {});
			return answered(kind, `cancel ${job.job_type} ${job.id.slice(0, 8)} (${job.status})`, a);
		}
		case "approve":
		case "reject": {
			const all = await readApprovals(w);
			const pending = all.filter((x) => x.status === "pending");
			const target = pending.length > 0 ? newestMostly(pending, pick) : choose(all, pick);
			if (!target) return { kind, what: "no approval to decide", status: "noop" };
			try {
				const d = await decide(w, target.id, kind);
				return d.ok
					? { kind, what: `${kind} ${target.operation} ${target.id.slice(0, 8)}`, status: "decided" }
					: { kind, what: `${kind} ${target.operation} ${target.id.slice(0, 8)} (${target.status})`, status: "refused", detail: d.code };
			} catch (err) {
				return { kind, what: `${kind} ${target.id.slice(0, 8)}`, status: "threw", detail: err instanceof Error ? err.message : String(err) };
			}
		}
		case "claim": {
			const hb = await heartbeat(w, s, pick % 3 !== 0);
			if (hb.status >= 500) return answered(kind, "heartbeat", hb);
			const a = await asRunner(w, "/api/jobs/claim", {});
			const job = field(a.body, "job");
			const id = text(job, "id");
			if (id) s.held.add(id);
			return answered(kind, id ? `claimed ${text(job, "job_type") ?? "?"} ${id.slice(0, 8)}` : "claimed nothing", a);
		}
		case "start":
		case "succeed":
		case "fail": {
			const jobId = choose([...s.held], pick);
			if (!jobId) return { kind, what: "holds no job", status: "noop" };
			if (kind === "start") {
				s.started.add(jobId);
				return answered(kind, `PROCESSING ${jobId.slice(0, 8)}`, await report(w, s, jobId, "PROCESSING"));
			}
			if (!s.started.has(jobId)) {
				const p = await report(w, s, jobId, "PROCESSING");
				s.started.add(jobId);
				if (p.status >= 500) return answered(kind, `PROCESSING ${jobId.slice(0, 8)}`, p);
			}
			const status = kind === "succeed" ? "SUCCESS" : "FAILED";
			const a = await report(w, s, jobId, status);
			s.held.delete(jobId);
			return answered(kind, `${status} ${jobId.slice(0, 8)}`, a);
		}
		case "kill": {
			const held = [...s.held];
			if (held.length === 0) return { kind, what: "holds no job", status: "noop" };
			coverage.kills++;
			await lapseRunner(w);
			const deadline = Date.now() + RECOVERY_WAIT_MS;
			let stuck = held;
			while (Date.now() < deadline) {
				const jobs = await readJobs(w);
				stuck = held.filter((id) => {
					const j = jobs.find((x) => x.id === id);
					return j !== undefined && (j.status === "CLAIMED" || j.status === "PROCESSING") && j.runner_id === w.runnerId;
				});
				if (stuck.length === 0) break;
				await new Promise((r) => setTimeout(r, 3000));
			}
			// The runner restarts: it holds nothing, and its next heartbeat makes it live again.
			s.held.clear();
			s.started.clear();
			if (stuck.length > 0) s.killTimeouts.push(...stuck);
			return { kind, what: `killed the runner holding ${held.length} job(s)`, status: stuck.length > 0 ? "noop" : "decided", detail: stuck.length > 0 ? `${stuck.length} still held after ${RECOVERY_WAIT_MS / 1000}s` : undefined };
		}
	}
}

/** The environment's status as the CLI's wire reports it, or a reason it could not be read. */
async function cliStatus(w: World): Promise<string | { error: string }> {
	const a = await asUser(w, "GET", `/api/cli/projects/${uuid(w.projectId)}/environments`);
	const envs = field(a.body, "environments");
	if (a.status !== 200 || !Array.isArray(envs)) return { error: `CLI read answered ${a.status}: ${excerpt(a.body)}` };
	const env = envs.find((e) => text(e, "id") === w.envId);
	return text(env, "status") ?? { error: "the CLI read does not list the environment" };
}

/** The environment's status as the console's read router reports it, or a reason it could not be read. */
async function consoleStatus(w: World): Promise<string | { error: string }> {
	const a = await asConsole(w, "environments/overview", { project: w.projectSlug });
	const facts = field(field(a.body, "json"), "facts");
	if (a.status !== 200 || facts === undefined) return { error: `console read answered ${a.status}: ${excerpt(a.body)}` };
	return text(field(facts, w.envId), "status") ?? { error: "the console read has no facts for the environment" };
}

/** The invariants, read back after a step. `final` adds the end-of-sequence checks (I5's drain). */
async function check(w: World, s: RunState, outcomes: readonly Outcome[]): Promise<Violation[]> {
	const v: Violation[] = [];
	// [I10] no answer is a 5xx, and no decision throws instead of refusing.
	for (const o of outcomes) {
		bump(coverage.answers, `${o.kind}:${String(o.status)}`);
		if (typeof o.status === "number" && o.status >= 500) v.push({ invariant: "I10", detail: `${o.kind} (${o.what}) answered ${o.status}: ${o.detail ?? ""}` });
		if (o.status === "threw") v.push({ invariant: "I10", detail: `${o.kind} (${o.what}) threw instead of refusing: ${o.detail ?? ""}` });
		if ((o.status === 401 || o.status === 405) && coverage.harnessErrors.length < 10) {
			coverage.harnessErrors.push(`${o.kind} (${o.what}) answered ${o.status}: ${o.detail ?? ""}`);
		}
	}
	for (const id of s.killTimeouts.splice(0)) {
		v.push({ invariant: "I5", detail: `job ${id.slice(0, 8)} was still held by the killed runner after the recovery window` });
	}

	const jobs = await readJobs(w);
	const env = await readEnv(w);
	for (const j of jobs) {
		if (!s.seenJobs.has(`${j.id}:${j.status}`)) {
			s.seenJobs.add(`${j.id}:${j.status}`);
			bump(coverage.jobStatuses, `${j.job_type}:${j.status}`);
		}
	}
	if (!s.seenEnvStatuses.has(env.status)) {
		s.seenEnvStatuses.add(env.status);
		bump(coverage.envStatuses, env.status);
	}

	// [I1]
	for (const j of jobs) {
		const seen = s.terminalSeen.get(j.id);
		if (seen !== undefined && seen !== j.status) v.push({ invariant: "I1", detail: `${j.job_type} ${j.id.slice(0, 8)} was ${seen}, is now ${j.status}` });
		if (seen === undefined && TERMINAL.includes(j.status)) s.terminalSeen.set(j.id, j.status);
	}
	// [I2]
	const inFlight = jobs.filter((j) => ENV_MUTATING.includes(j.job_type) && IN_FLIGHT.includes(j.status));
	if (inFlight.length > 1) {
		v.push({ invariant: "I2", detail: `${inFlight.length} jobs in flight: ${inFlight.map((j) => `${j.job_type} ${j.id.slice(0, 8)} ${j.status}`).join(", ")}` });
	}
	// [I3]
	if (env.status === "DESTROYED" || env.status === "RELEASED") {
		const applying = inFlight.filter((j) => j.job_type !== "PLAN");
		if (applying.length > 0) v.push({ invariant: "I3", detail: `the environment is ${env.status} while ${applying.map((j) => `${j.job_type} ${j.id.slice(0, 8)}`).join(", ")} is in flight` });
	}
	// [I4]
	const approvals = await readApprovals(w);
	const byId = new Map(jobs.map((j): [string, JobRow] => [j.id, j]));
	for (const j of jobs.filter((x) => x.job_type === "DEPLOY" || x.job_type === "DESTROY")) {
		const consumed = approvals.find((a) => a.consumed_job_id === j.id && a.status === "consumed");
		if (!consumed) {
			v.push({ invariant: "I4", detail: `${j.job_type} ${j.id.slice(0, 8)} (${j.status}) consumed no approval` });
			continue;
		}
		const plan = consumed.plan_job_id ? byId.get(consumed.plan_job_id) : undefined;
		if (!plan || j.plan_job_id !== plan.id || !j.plan_sha256 || j.plan_sha256 !== plan.plan_sha256) {
			v.push({ invariant: "I4", detail: `${j.job_type} ${j.id.slice(0, 8)} is not bound to its approval's plan and digest (job plan ${j.plan_job_id?.slice(0, 8) ?? "none"} ${j.plan_sha256?.slice(0, 8) ?? "no digest"}, approval plan ${plan?.id.slice(0, 8) ?? "none"} ${plan?.plan_sha256?.slice(0, 8) ?? "no digest"})` });
		}
	}
	// [I8]
	if (env.status === "DESTROYED") {
		const active = await readActiveComponents(w);
		if (active.length > 0) v.push({ invariant: "I8", detail: `ACTIVE under a DESTROYED environment: ${active.join(", ")}` });
	}
	// [I9]
	for (const [id, reported] of s.finishedAfterCancel) {
		const j = byId.get(id);
		if (j && (j.status !== "CANCELLED" || !j.orphan_risk)) {
			v.push({ invariant: "I9", detail: `a ${reported} report into CANCELLED ${j.job_type} ${id.slice(0, 8)} left it ${j.status}, orphan_risk=${String(j.orphan_risk)}` });
		}
	}
	// [I6] one instant is a window the database did not move in.
	const before = await readEnv(w);
	const [cli, consoleRead] = await Promise.all([cliStatus(w), consoleStatus(w)]);
	const after = await readEnv(w);
	if (typeof cli !== "string" || typeof consoleRead !== "string") {
		coverage.i6Unmeasured++;
		const why = [cli, consoleRead].flatMap((r) => (typeof r === "string" ? [] : [r.error])).join("; ");
		if (s.i6Failures.length < 3) s.i6Failures.push(why);
	} else if (before.status !== after.status || before.updated_at !== after.updated_at) {
		coverage.i6Skipped++;
	} else {
		coverage.i6Measured++;
		if (cli !== before.status || consoleRead !== before.status) {
			v.push({ invariant: "I6", detail: `database ${before.status}, CLI ${cli}, console ${consoleRead}` });
		}
	}
	return v;
}

/**
 * Works the queue to the end with a live, obedient runner ([I5]): heartbeat, claim, start and succeed
 * until nothing is in flight or `rounds` pass. What is still in flight after that never ended.
 */
async function drain(w: World, s: RunState, rounds: number): Promise<Violation[]> {
	for (let r = 0; r < rounds; r++) {
		await heartbeat(w, s, true);
		const claimed = await asRunner(w, "/api/jobs/claim", {});
		const id = text(field(claimed.body, "job"), "id");
		if (id) s.held.add(id);
		for (const jobId of [...s.held]) {
			if (!s.started.has(jobId)) await report(w, s, jobId, "PROCESSING");
			await report(w, s, jobId, "SUCCESS");
			s.held.delete(jobId);
			s.started.delete(jobId);
		}
		const live = (await readJobs(w)).filter((j) => IN_FLIGHT.includes(j.status));
		if (live.length === 0 && !id) return [];
	}
	const live = (await readJobs(w)).filter((j) => IN_FLIGHT.includes(j.status));
	return live.map((j) => ({ invariant: "I5", detail: `${j.job_type} ${j.id.slice(0, 8)} is still ${j.status} after ${rounds} rounds of a live runner working the queue` }));
}

/** The environment statuses that mean a job is working on it. */
const ENV_BUSY = ["QUEUED", "PROVISIONING", "DESTROYING"];

/** How long a stranded environment may wait for the convergence backstop (min age + two ticks). */
const BACKSTOP_WAIT_MS = 200_000;

/**
 * [I5] at the environment's level, read once the queue is drained. A cancelled job leaves its
 * environment in flight: neither the cancel (lib/jobs/cancel.ts) nor the runner's CANCELLED report
 * (the status route) moves it, and every later enqueue is refused as a conflict. What settles it is
 * the env-convergence backstop (lib/reconcile/converge.ts), once the job has been terminal for
 * ALETHIA_CONVERGE_MIN_AGE_MINUTES. So the invariant is that the environment SETTLES — within that
 * window plus two ticks of the loop — and the time it took is reported, because every second of it
 * is a person refused.
 */
async function stranded(w: World): Promise<Violation[]> {
	const isStranded = async (): Promise<string | null> => {
		const env = await readEnv(w);
		if (!ENV_BUSY.includes(env.status)) return null;
		const jobs = await readJobs(w);
		if (jobs.some((j) => IN_FLIGHT.includes(j.status))) return null;
		const last = jobs[jobs.length - 1];
		return `${env.status} with no job in flight (last job: ${last ? `${last.job_type} ${last.id.slice(0, 8)} ${last.status}${last.orphan_risk ? ", orphan_risk" : ""}` : "none"})`;
	};
	const first = await isStranded();
	if (first === null) return [];
	const since = Date.now();
	coverage.stranded++;
	while (Date.now() - since < BACKSTOP_WAIT_MS) {
		await new Promise((r) => setTimeout(r, 5000));
		if ((await isStranded()) === null) {
			const waited = Math.round((Date.now() - since) / 1000);
			coverage.strandedSettledSeconds.push(waited);
			return [];
		}
	}
	return [{ invariant: "I5", detail: `the environment stayed stranded in ${first} for ${BACKSTOP_WAIT_MS / 1000}s; the convergence backstop did not settle it` }];
}

/** The result of one sequence on one world. */
interface SequenceResult {
	readonly violations: { step: number; violation: Violation }[];
	readonly trail: string[];
	readonly i6Failures: string[];
}

/** Runs `steps` on a fresh world labelled `label`; stops at the first step with a violation. */
async function runSequence(label: string, origin: string, steps: readonly Step[]): Promise<SequenceResult> {
	const w = await seedWorld(label, origin);
	const s = newState();
	const trail: string[] = [];
	for (let i = 0; i < steps.length; i++) {
		const outcomes = await Promise.all(steps[i].map((a) => act(w, s, a)));
		trail.push(`${i + 1}: ${outcomes.map((o) => `${o.kind} → ${String(o.status)} ${o.what}${o.detail ? ` [${o.detail.slice(0, 120)}]` : ""}`).join(" | ")}`);
		// A cancel strands the environment until the convergence backstop settles it; wait for that
		// here rather than spend the rest of the sequence on refused enqueues.
		const v = [...(await check(w, s, outcomes)), ...(await stranded(w))];
		if (v.length > 0) return { violations: v.map((violation) => ({ step: i + 1, violation })), trail, i6Failures: s.i6Failures };
	}
	const drained = await drain(w, s, 12);
	const finalV = [...drained, ...(await stranded(w)), ...(await check(w, s, []))];
	trail.push(`end: drained the queue with a live runner`);
	return { violations: finalV.map((violation) => ({ step: steps.length + 1, violation })), trail, i6Failures: s.i6Failures };
}

/** The invariants a result broke. */
function brokenIn(r: SequenceResult): Set<InvariantId> {
	return new Set(r.violations.map((x) => x.violation.invariant));
}

/** Entry point. */
async function main(): Promise<number> {
	if (process.argv.includes("--self-test")) {
		for (const line of await selfTest()) console.log(line);
		return 0;
	}
	const origin = process.env.ALETHIA_CONSOLE_ORIGIN ?? "http://localhost:3000";
	const seed = intEnv("EXERCISE_STATE_API_SEED", Date.now() % 2147483647);
	const sequences = intEnv("EXERCISE_STATE_API_SEQUENCES", 8);
	const length = intEnv("EXERCISE_STATE_API_STEPS", 25);
	const shrinkRuns = intEnv("EXERCISE_STATE_API_SHRINK_RUNS", 20);
	const shrinkSeconds = intEnv("EXERCISE_STATE_API_SHRINK_SECONDS", 900);
	const replayRaw = process.env.EXERCISE_STATE_API_REPLAY;
	const replay = replayRaw ? parseSequence(JSON.parse(replayRaw)) : null;
	if (replayRaw && !replay) throw new Error("EXERCISE_STATE_API_REPLAY is not a printed sequence");

	console.log(`state-machine API tier: seed ${seed}, ${replay ? "1 replayed" : sequences} sequence(s) of ${replay ? replay.length : length} steps, up to 4 actors per step, against ${origin}`);
	const failures: { seed: number; invariants: InvariantId[]; shrunk: Step[]; first: string }[] = [];
	const i6Reasons = new Set<string>();
	const runCount = replay ? 1 : sequences;
	for (let n = 0; n < runCount; n++) {
		const seqSeed = seed + n;
		const steps = replay ?? generateSequence(seqSeed, length);
		const result = await runSequence(`${seqSeed}-${n}`, origin, steps);
		for (const r of result.i6Failures) i6Reasons.add(r);
		if (result.violations.length === 0) {
			console.log(`  sequence ${n + 1} (seed ${seqSeed}): ${steps.length} steps, no violation`);
			console.log(result.trail.map((t) => `    ${t}`).join("\n"));
			continue;
		}
		const broken = brokenIn(result);
		console.log(`\n  sequence ${n + 1} (seed ${seqSeed}) BROKE ${[...broken].join(", ")} at step ${result.violations[0].step}:`);
		for (const { violation } of result.violations) console.log(`    ${violation.invariant}: ${violation.detail}`);
		console.log(`  trail:\n${result.trail.map((t) => `    ${t}`).join("\n")}`);

		const deadline = Date.now() + shrinkSeconds * 1000;
		let attempt = 0;
		const shrunk = replay
			? { steps: [...steps], runs: 0 }
			: await shrink(
					steps.slice(0, result.violations[0].step),
					async (candidate) => {
						if (Date.now() > deadline) return false;
						attempt++;
						const r = await runSequence(`${seqSeed}-${n}-s${attempt}`, origin, candidate);
						return [...brokenIn(r)].some((id) => broken.has(id));
					},
					shrinkRuns,
				);
		console.log(`  shrunk in ${shrunk.runs} re-run(s) to ${shrunk.steps.length} step(s):\n${formatSequence(shrunk.steps).replace(/^/gm, "    ")}`);
		console.log(`  replay: EXERCISE_STATE_API_REPLAY='${JSON.stringify(shrunk.steps)}'`);
		console.log(`  or:     EXERCISE_STATE_API_SEED=${seqSeed} EXERCISE_STATE_API_SEQUENCES=1 EXERCISE_STATE_API_STEPS=${steps.length}\n`);
		failures.push({ seed: seqSeed, invariants: [...broken], shrunk: shrunk.steps, first: `${result.violations[0].violation.invariant}: ${result.violations[0].violation.detail}` });
	}

	// A run that never reached the states the invariants are about proves nothing, however green.
	const vacuous: string[] = [];
	const reached = (key: string) => (coverage.jobStatuses[key] ?? 0) > 0;
	if (!reached("PLAN:SUCCESS")) vacuous.push("no PLAN succeeded");
	if (!Object.keys(coverage.jobStatuses).some((k) => k.startsWith("DEPLOY:"))) vacuous.push("no DEPLOY was ever queued (approve → deploy never happened)");
	if (coverage.harnessErrors.length > 0) vacuous.push(`the harness sent requests the console could not serve: ${coverage.harnessErrors.join(" / ")}`);
	if (coverage.i6Measured === 0) vacuous.push(`I6 was never measured (${[...i6Reasons].join(" / ") || "no reads"})`);

	const summary = {
		seed,
		sequences: runCount,
		steps: replay ? replay.length : length,
		failures,
		vacuous,
		coverage,
		i6_unmeasured_reasons: [...i6Reasons],
	};
	console.log(`\ncoverage: ${JSON.stringify(coverage, null, 2)}`);
	const reportPath = process.env.EXERCISE_STATE_API_REPORT;
	if (reportPath) writeFileSync(reportPath, `${JSON.stringify(summary, null, 2)}\n`);
	if (vacuous.length > 0) console.log(`\nVACUOUS RUN — the invariants were not exercised: ${vacuous.join("; ")}`);
	if (failures.length > 0) console.log(`\n${failures.length} sequence(s) broke an invariant: ${failures.map((f) => `seed ${f.seed} (${f.invariants.join(",")})`).join("; ")}`);
	return failures.length > 0 || vacuous.length > 0 ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(`state-machine API tier failed to run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
		process.exit(2);
	},
);
