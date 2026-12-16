// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The JOB machine against real Postgres (PX-L5, #9383; spec §4.4 step 3): the database tier of the
// state-machine exercise.
//
// The job machine is declared in lib/state-machines/job.ts (PX-L5a, #9387), but its transitions are
// performed in SQL — claim_next_job, update_job_status, recover_stale_jobs — and in lib/jobs/cancel.ts.
// So this file drives exactly those, as the runner and the console do, under generated sequences and
// under the spec's ceiling of 16 concurrent actors, holds what each one did to the declared table
// (JOB_MACHINE), and checks the invariants after every step:
//
//   I1  a terminal job status (SUCCESS FAILED CANCELLED) never changes;
//   I2  at most one in-flight job mutates one environment's state at a time (the state lock, and the
//       claim held back while it is held);
//   I5  every in-flight job reaches a terminal status within its attempts after its runner is killed;
//   I9  a cancelled job the runner nonetheless finished is flagged as orphan risk, never silently
//       SUCCESS.
//
// Every sequence is seeded; a failure names the seed (EXERCISE_STATE_SEED) and the steps it took.

import { randomUUID, createHash } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { JOB_NOT_OWNED_SQLSTATE, pgErrorCode } from "@/lib/db/pg-error";
import { jobs, projectEnvironments, projects, runners, tofuStateLocks } from "@/lib/db/schema";
import type { ProvisionJobStatus } from "@/lib/db/schema/enums";
import { cancelJobAs, type RunInScope } from "@/lib/jobs/cancel";
import { acquireStateLock, releaseStateLocksForJob } from "@/lib/runners/state-lock";
import { JOB_MACHINE, RUNNER_REPORT_EVENTS } from "@/lib/state-machines/job";
import { step as tableStep } from "@/lib/state-machines/table";
import { actorDatabase, DB_ACTORS, fulfilled, pick, race, runSettings, seededRandom } from "../exercise/state/invariants-db";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const TERMINAL: readonly ProvisionJobStatus[] = ["SUCCESS", "FAILED", "CANCELLED"];
const REPORTS = ["PROCESSING", "SUCCESS", "FAILED", "CANCELLED"] as const;
type Report = (typeof REPORTS)[number];

interface SeededRunner {
	id: string;
	tokenHash: string;
}

const seededRunners: SeededRunner[] = [];
let projectId: string;
let envId: string;
let otherEnvId: string;
const actors = actorDatabase();
const db = () => getServiceDb();

/** A runner's report through the real RPC: whether it applied, or the SQLSTATE it raised. */
async function report(runner: SeededRunner, jobId: string, status: Report, metadata: Record<string, unknown> | null = null): Promise<boolean | string> {
	try {
		const [row] = await actors.db.execute<{ applied: boolean }>(
			sql`select update_job_status(${runner.id}::uuid, ${runner.tokenHash}, ${jobId}::uuid, ${status}, NULL, ${metadata ? JSON.stringify(metadata) : null}::jsonb) as applied`,
		);
		return Boolean(row?.applied);
	} catch (err) {
		return pgErrorCode(err) ?? String(err);
	}
}

/** The runner's claim through the real RPC: the claimed job id, or null. */
async function claim(runner: SeededRunner): Promise<string | null> {
	const rows = await actors.db.execute<{ id: string }>(
		sql`select id from claim_next_job(${runner.id}::uuid, ${runner.tokenHash}, NULL)`,
	);
	return rows[0]?.id ?? null;
}

/** A person's cancel, through the console's own cancel (no project: no permission to ask). */
async function cancel(jobId: string) {
	const run: RunInScope = (work) => actors.db.transaction((tx) => work(tx));
	return cancelJobAs({ userId: ORG, orgId: ORG }, jobId, sql`true`, run);
}

/** Inserts `n` QUEUED jobs of this org and returns their ids. */
async function seedQueued(n: number, env: string | null = null, type: "DEPLOY" | "DESTROY" = "DEPLOY"): Promise<string[]> {
	if (n === 0) return [];
	const rows = await db()
		.insert(jobs)
		.values(
			Array.from({ length: n }, (): typeof jobs.$inferInsert => ({
				user_id: ORG,
				org_id: ORG,
				job_type: type,
				status: "QUEUED",
				project_id: env ? projectId : null,
				environment_id: env,
				config_snapshot: {},
				requires_self_runner: false,
			})),
		)
		.returning({ id: jobs.id });
	return rows.map((r) => r.id);
}

/** A job's status and execution metadata. */
async function read(jobId: string) {
	const [row] = await db()
		.select({ status: jobs.status, runner_id: jobs.runner_id, attempts: jobs.attempts, execution_metadata: jobs.execution_metadata })
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.limit(1);
	return row;
}

/** Whether a job's metadata carries the orphan-risk flag. */
function orphanFlagged(metadata: unknown): boolean {
	return typeof metadata === "object" && metadata !== null && "orphan_risk" in metadata && metadata.orphan_risk === true;
}

describeIfDb("exercise · the job machine against real Postgres (I1 I2 I5 I9)", () => {
	beforeAll(async () => {
		for (let i = 0; i < DB_ACTORS; i++) {
			const token = randomUUID();
			const tokenHash = createHash("sha256").update(token).digest("hex");
			const [r] = await db()
				.insert(runners)
				.values({ user_id: ORG, org_id: ORG, name: `px-job-${i}-${ORG.slice(0, 8)}`, operator: "self", provisioning: "registered", status: "ONLINE", token_hash: tokenHash })
				.returning({ id: runners.id });
			seededRunners.push({ id: r.id, tokenHash });
		}
		const [p] = await db()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: `px-job-${ORG.slice(0, 6)}`, region: "eu-central-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [e] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, name: "prod", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		envId = e.id;
		const [e2] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, name: "staging", status: "ACTIVE", is_default: false })
			.returning({ id: projectEnvironments.id });
		otherEnvId = e2.id;
	});

	afterAll(async () => {
		await db().delete(tofuStateLocks).where(sql`job_id in (select id from jobs where org_id = ${ORG}::uuid)`);
		await db().delete(jobs).where(eq(jobs.org_id, ORG));
		await db().delete(projectEnvironments).where(eq(projectEnvironments.project_id, projectId));
		await db().delete(projects).where(eq(projects.id, projectId));
		await db().delete(runners).where(inArray(runners.id, seededRunners.map((r) => r.id)));
		await actors.close();
	});

	it("[I1] [I9] holds over seeded sequences of runner reports, foreign reports and cancels", async () => {
		const { seed, sequences } = runSettings(120);
		const owner = seededRunners[0];
		const stranger = seededRunners[1];
		const violations: string[] = [];
		for (let n = 0; n < sequences && violations.length === 0; n++) {
			const rng = seededRandom(seed + n);
			const [jobId] = await seedQueued(1);
			expect(await claim(owner)).toBe(jobId);
			const trail: string[] = ["claim"];
			let terminal: ProvisionJobStatus | null = null;
			const steps = 1 + Math.floor(rng() * 12);
			for (let s = 0; s < steps; s++) {
				const before = (await read(jobId)).status;
				const roll = rng();
				if (roll < 0.6) {
					const status = pick(rng, REPORTS);
					trail.push(`report ${status}`);
					const applied = await report(owner, jobId, status);
					// The declared table says whether this report moves the job; the SQL must agree.
					const want = tableStep(JOB_MACHINE, before, RUNNER_REPORT_EVENTS[status]).ok;
					if (applied !== want) violations.push(`report ${status} from ${before}: applied=${String(applied)}, expected ${String(want)}`);
					const after = await read(jobId);
					if (before === "CANCELLED" && (status === "SUCCESS" || status === "FAILED") && !orphanFlagged(after.execution_metadata)) {
						violations.push(`I9: a ${status} report into a CANCELLED job was not flagged as orphan risk`);
					}
				} else if (roll < 0.75) {
					const status = pick(rng, REPORTS);
					trail.push(`foreign report ${status}`);
					const res = await report(stranger, jobId, status);
					if (res !== JOB_NOT_OWNED_SQLSTATE) violations.push(`a report from a runner that does not own the job answered ${String(res)}, not ${JOB_NOT_OWNED_SQLSTATE}`);
				} else {
					trail.push("cancel");
					const out = await cancel(jobId);
					const want = tableStep(JOB_MACHINE, before, "cancel").ok ? "cancelled" : "not-cancellable";
					if (out.kind !== want) violations.push(`cancel from ${before}: ${out.kind}, expected ${want}`);
				}
				const now = (await read(jobId)).status;
				if (terminal !== null && now !== terminal) violations.push(`I1: terminal ${terminal} became ${now}`);
				if (terminal === null && TERMINAL.includes(now)) terminal = now;
				if (violations.length > 0) {
					violations.push(`seed ${seed + n}: ${trail.join(" → ")}`);
					break;
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("a report on a QUEUED job is refused as not owned: update_job_status is no wider than the table", async () => {
		// update_job_status's status guard admits any non-terminal status; the table declares the reports
		// from CLAIMED and PROCESSING only. What closes the gap is runner_id, which a QUEUED job never
		// carries — never claimed, or requeued by recovery. Every runner, at once, is refused.
		const [requeued] = await seedQueued(1);
		expect(await claim(seededRunners[0])).toBe(requeued);
		await db().update(jobs).set({ claimed_at: sql`now() - interval '1 hour'` }).where(eq(jobs.id, requeued));
		await db().update(runners).set({ last_heartbeat: sql`now() - interval '1 hour'` }).where(eq(runners.id, seededRunners[0].id));
		await db().execute(sql`select * from recover_stale_jobs()`);
		await db().update(runners).set({ last_heartbeat: sql`now()` }).where(eq(runners.id, seededRunners[0].id));
		expect((await read(requeued)).status).toBe("QUEUED");
		const [never] = await seedQueued(1);
		for (const jobId of [never, requeued]) {
			const results = await race(DB_ACTORS, (i) => report(seededRunners[i], jobId, pick(seededRandom(i), REPORTS)));
			const answers = fulfilled(results);
			expect(answers.length).toBe(DB_ACTORS);
			expect(answers.every((a) => a === JOB_NOT_OWNED_SQLSTATE), `${answers.join(",")}`).toBe(true);
			expect((await read(jobId)).status).toBe("QUEUED");
		}
		await db().update(jobs).set({ status: "CANCELLED" }).where(inArray(jobs.id, [never, requeued]));
	});

	it(`[I1] [I9] a cancel racing ${DB_ACTORS - 1} runner reports leaves one terminal status, and flags the orphan`, async () => {
		const { seed } = runSettings(0);
		const owner = seededRunners[0];
		const problems: string[] = [];
		for (let round = 0; round < 20; round++) {
			const rng = seededRandom(seed + 1000 + round);
			const [jobId] = await seedQueued(1);
			await claim(owner);
			await report(owner, jobId, "PROCESSING");
			const plan = Array.from({ length: DB_ACTORS }, (_, i) => (i === 0 || rng() < 0.3 ? "cancel" : pick(rng, ["SUCCESS", "FAILED"] as const)));
			const results = await race(DB_ACTORS, async (i) => {
				const step = plan[i];
				if (step === "cancel") return { step, won: (await cancel(jobId)).kind === "cancelled" };
				return { step, won: (await report(owner, jobId, step)) === true };
			});
			const final = (await read(jobId)).status;
			const winners = new Set(fulfilled(results).filter((r) => r.won).map((r) => (r.step === "cancel" ? "CANCELLED" : r.step)));
			if (results.some((r) => r.status === "rejected")) problems.push(`round ${round}: an actor threw`);
			if (winners.size !== 1 || !winners.has(final)) problems.push(`round ${round}: winners ${[...winners].join(",")} but the job is ${final}`);
			const lateFinish = fulfilled(results).some((r) => r.step !== "cancel" && !r.won);
			if (final === "CANCELLED" && lateFinish && !orphanFlagged((await read(jobId)).execution_metadata)) {
				problems.push(`round ${round}: I9 a runner finished a CANCELLED job and no orphan risk was recorded`);
			}
		}
		expect(problems).toEqual([]);
	});

	it(`[I1] ${DB_ACTORS} concurrent claimers hand out every queued job exactly once`, async () => {
		const queued = await seedQueued(48);
		const claimedBy = new Map<string, string[]>();
		await race(DB_ACTORS, async (i) => {
			const runner = seededRunners[i];
			for (let id = await claim(runner); id !== null; id = await claim(runner)) {
				claimedBy.set(id, [...(claimedBy.get(id) ?? []), runner.id]);
			}
		});
		expect([...claimedBy.keys()].sort()).toEqual([...queued].sort());
		const doubles = [...claimedBy.entries()].filter(([, by]) => by.length !== 1);
		expect(doubles).toEqual([]);
		for (const [id, by] of claimedBy) {
			const row = await read(id);
			expect(row.status).toBe("CLAIMED");
			expect(row.runner_id).toBe(by[0]);
		}
		await db().update(jobs).set({ status: "SUCCESS" }).where(inArray(jobs.id, queued));
	});

	it(`[I2] ${DB_ACTORS} jobs racing for one environment's state lock: exactly one holds it, and the claim waits`, async () => {
		const owner = seededRunners[0];
		const holders = await seedQueued(DB_ACTORS, envId);
		for (const id of holders) {
			// Claimed and running: each would now take the state lock before tofu runs.
			await db().update(jobs).set({ status: "PROCESSING", runner_id: owner.id }).where(eq(jobs.id, id));
		}
		const stateKey = `projects/${projectId}/${envId}/tofu.tfstate`;
		const results = await race(DB_ACTORS, async (i) => {
			const lockId = randomUUID();
			return (await acquireStateLock(stateKey, lockId, holders[i], { ID: lockId })).acquired;
		});
		const won = results.flatMap((r, i) => (r.status === "fulfilled" && r.value ? [holders[i]] : []));
		expect(won).toHaveLength(1);
		const holder = won[0];

		// While it is held, no claimer is handed another job on that environment — but one on another
		// environment is still served.
		const [destroy] = await seedQueued(1, envId, "DESTROY");
		const [elsewhere] = await seedQueued(1, otherEnvId);
		const claims = fulfilled(await race(DB_ACTORS, (i) => claim(seededRunners[i]))).filter((x): x is string => x !== null);
		expect(claims).toEqual([elsewhere]);
		expect((await read(destroy)).status).toBe("QUEUED");

		// The holder's runner reports terminal: the lock goes, and the waiting destroy is claimed once.
		await db().update(jobs).set({ status: "FAILED" }).where(inArray(jobs.id, holders));
		expect(await releaseStateLocksForJob(holder)).toBe(1);
		const after = fulfilled(await race(DB_ACTORS, (i) => claim(seededRunners[i]))).filter((x): x is string => x !== null);
		expect(after).toEqual([destroy]);
		await db().update(jobs).set({ status: "SUCCESS" }).where(inArray(jobs.id, [destroy, elsewhere]));
	});

	it(`[I5] every in-flight job of a killed runner reaches a terminal status within its attempts, under ${DB_ACTORS} concurrent recoverers`, async () => {
		const dead = seededRunners[2];
		const ids = await seedQueued(8);
		// Half reached `tofu apply` before the runner died: those must FAIL, never re-run.
		const applyStarted = new Set(ids.slice(0, 4));
		const attempts = new Map(ids.map((id) => [id, 0]));
		const maxAttempts = 5;
		for (let round = 1; round <= maxAttempts + 1; round++) {
			const live = [];
			for (const id of ids) if (!TERMINAL.includes((await read(id)).status)) live.push(id);
			if (live.length === 0) break;
			// The dead runner claims what is queued and starts it …
			while ((await claim(dead)) !== null) {
				// keep claiming
			}
			for (const id of live) {
				const metadata = applyStarted.has(id) ? { apply_started_at: new Date().toISOString() } : null;
				await report(dead, id, "PROCESSING", metadata);
			}
			// … then dies: no heartbeat, its claims old.
			await db().execute(sql`update public.runners set last_heartbeat = now() - interval '1 hour' where id = ${dead.id}::uuid`);
			await db().update(jobs).set({ claimed_at: sql`now() - interval '1 hour'` }).where(inArray(jobs.id, live));
			// Sixteen app instances run the recovery tick at once.
			await race(DB_ACTORS, () => actors.db.execute(sql`select * from recover_stale_jobs()`));
			for (const id of live) {
				const row = await read(id);
				const want = (attempts.get(id) ?? 0) + 1;
				expect(row.attempts, `job ${id} round ${round}: recovered once, not once per recoverer`).toBe(want);
				attempts.set(id, want);
				if (applyStarted.has(id)) {
					expect(row.status, "an apply that started is failed, never re-run").toBe("FAILED");
					expect(orphanFlagged(row.execution_metadata)).toBe(true);
				}
			}
		}
		for (const id of ids) {
			const row = await read(id);
			expect(TERMINAL, `job ${id} is ${row.status} after ${row.attempts} attempts`).toContain(row.status);
			expect(row.attempts).toBeLessThanOrEqual(maxAttempts);
		}
	});
});
