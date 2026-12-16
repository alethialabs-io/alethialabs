// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#9492): a promotion whose PLAN or DEPLOY job ends without success is settled through
// the promotion machine and gives back its target's one-active-per-target slot — against real
// Postgres, where the slot is a partial unique index (`env_promotions_one_active_per_target`).
//
// Before the fix, cancelling the job (Jobs page, `alethia job cancel`) left the promotion PENDING_PLAN
// or DEPLOYING for good, and every new promotion into that environment was refused as already in
// progress; a job the stale-job sweep failed terminally did the same. The paths are driven through
// the real entry points: the console's one cancel (`cancelJobAs`) and the sweep (`recoverStaleJobs`).
// The races are the ones the compare-and-set exists for: a person cancelling the promotion while its
// DEPLOY reports success, and a job cancel settling it while the same DEPLOY succeeds.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

// The cancel asks the PDP for the project's `deploy`; the decision is not under test here.
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ enforce: async () => undefined }) }));

import { getServiceDb } from "@/lib/db";
import { environmentPromotions, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import type { PromotionStatus } from "@/lib/db/schema/enums";
import { cancelJobAs, type RunInScope } from "@/lib/jobs/cancel";
import { recoverStaleJobs } from "@/lib/jobs/recovery";
import { withdrawQueuedJob } from "@/lib/jobs/withdraw";
import { finalizePromotionOnDeploy } from "@/lib/promotions/lifecycle";
import { settlePromotionForJob } from "@/lib/promotions/settle";
import { transitionPromotion } from "@/lib/promotions/transition";
import { actorDatabase, fulfilled, race } from "../exercise/state/invariants-db";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const ROUNDS = 12;
const actors = actorDatabase(4);
const db = () => getServiceDb();

let projectId: string;
let sourceId: string;
const seededJobs: string[] = [];

/** A fresh target environment of the project; returns its id. */
async function seedTarget(): Promise<string> {
	const [t] = await db()
		.insert(projectEnvironments)
		.values({ project_id: projectId, user_id: ORG, name: `t-${randomUUID().slice(0, 8)}`, status: "ACTIVE", is_default: false })
		.returning({ id: projectEnvironments.id });
	return t.id;
}

/** A job of the project on `environmentId`, in `status`; returns its id. */
async function seedJob(
	environmentId: string,
	jobType: "PLAN" | "DEPLOY",
	status: "QUEUED" | "CLAIMED" | "PROCESSING",
): Promise<string> {
	const [j] = await db()
		.insert(jobs)
		.values({ user_id: ORG, org_id: ORG, project_id: projectId, environment_id: environmentId, job_type: jobType, status, config_snapshot: {} })
		.returning({ id: jobs.id });
	seededJobs.push(j.id);
	return j.id;
}

/** A promotion into `targetId` in `status`, waiting on `planJobId` (and `deployJobId`); returns its id. */
async function seedPromotion(
	targetId: string,
	status: PromotionStatus,
	planJobId: string | null,
	deployJobId: string | null = null,
): Promise<string> {
	const [p] = await db()
		.insert(environmentPromotions)
		.values({
			project_id: projectId,
			user_id: ORG,
			org_id: ORG,
			source_environment_id: sourceId,
			target_environment_id: targetId,
			plan_job_id: planJobId,
			deploy_job_id: deployJobId,
			status,
		})
		.returning({ id: environmentPromotions.id });
	return p.id;
}

/** A promotion's status, freshly read. */
async function statusOf(promotionId: string): Promise<PromotionStatus | undefined> {
	const [row] = await db()
		.select({ status: environmentPromotions.status })
		.from(environmentPromotions)
		.where(eq(environmentPromotions.id, promotionId));
	return row?.status;
}

/** A job's status, freshly read. */
async function jobStatusOf(jobId: string): Promise<string | undefined> {
	const [row] = await db().select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId));
	return row?.status;
}

/** A person's cancel of `jobId`, through the console's own cancel. */
function cancelJob(jobId: string) {
	const run: RunInScope = (work) => db().transaction((tx) => work(tx));
	return cancelJobAs({ userId: ORG, orgId: ORG }, jobId, sql`true`, run);
}

describeIfDb("a promotion's job ends without success → the promotion is settled and frees its slot (#9492)", () => {
	beforeAll(async () => {
		const [p] = await db()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: `promo-settle-${ORG.slice(0, 6)}`, region: "eu-central-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [s] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, name: "dev", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		sourceId = s.id;
	});

	afterEach(async () => {
		// jobs.project_id is ON DELETE SET NULL, so the jobs go explicitly.
		if (seededJobs.length) await db().delete(jobs).where(inArray(jobs.id, seededJobs));
		seededJobs.length = 0;
	});

	afterAll(async () => {
		await db().delete(projects).where(eq(projects.id, projectId));
		await actors.close();
	});

	it("cancelling a promotion's PLAN cancels the promotion, and a new promotion into the target is accepted", async () => {
		const target = await seedTarget();
		const plan = await seedJob(target, "PLAN", "QUEUED");
		const promo = await seedPromotion(target, "PENDING_PLAN", plan);
		// Control: while it is in flight, the slot refuses a second promotion into the same target.
		await expect(seedPromotion(target, "PENDING_PLAN", null)).rejects.toThrow();

		expect(await cancelJob(plan)).toEqual({ kind: "cancelled", signalled: false });

		expect(await jobStatusOf(plan)).toBe("CANCELLED");
		expect(await statusOf(promo)).toBe("CANCELLED");
		const next = await seedPromotion(target, "PENDING_PLAN", null);
		expect(await statusOf(next)).toBe("PENDING_PLAN");
	});

	it("cancelling a promotion's running DEPLOY cancels the promotion too", async () => {
		const target = await seedTarget();
		const plan = await seedJob(target, "PLAN", "QUEUED");
		const deploy = await seedJob(target, "DEPLOY", "PROCESSING");
		await db().update(jobs).set({ status: "SUCCESS" }).where(eq(jobs.id, plan));
		const promo = await seedPromotion(target, "DEPLOYING", plan, deploy);

		const outcome = await cancelJob(deploy);

		expect(outcome.kind).toBe("cancelled");
		expect(await statusOf(promo)).toBe("CANCELLED");
		expect(await statusOf(await seedPromotion(target, "PENDING_PLAN", null))).toBe("PENDING_PLAN");
	});

	it("a job the stale-job sweep fails terminally fails its promotion", async () => {
		const target = await seedTarget();
		const plan = await seedJob(target, "PLAN", "QUEUED");
		const deploy = await seedJob(target, "DEPLOY", "CLAIMED");
		await db().update(jobs).set({ status: "SUCCESS" }).where(eq(jobs.id, plan));
		// No runner and claimed long ago (rule A), with the apply started: failed, never requeued.
		await db().execute(sql`
			update public.jobs
			   set claimed_at = now() - interval '30 minutes',
			       execution_metadata = jsonb_build_object('apply_started_at', now() - interval '29 minutes')
			 where id = ${deploy}::uuid
		`);
		const promo = await seedPromotion(target, "DEPLOYING", plan, deploy);

		await recoverStaleJobs(db());

		expect(await jobStatusOf(deploy)).toBe("FAILED");
		expect(await statusOf(promo)).toBe("FAILED");
	});

	it("never rewrites a promotion that already ended", async () => {
		const target = await seedTarget();
		const plan = await seedJob(target, "PLAN", "QUEUED");
		const promo = await seedPromotion(target, "BLOCKED", plan);

		expect(await settlePromotionForJob(plan, "CANCELLED")).toBe(false);
		expect(await settlePromotionForJob(plan, "FAILED")).toBe(false);
		expect(await statusOf(promo)).toBe("BLOCKED");
	});

	it("THE RACE: a person cancels the promotion while its DEPLOY reports success — exactly one ending lands", async () => {
		for (let round = 0; round < ROUNDS; round++) {
			const target = await seedTarget();
			const deploy = await seedJob(target, "DEPLOY", "PROCESSING");
			const promo = await seedPromotion(target, "DEPLOYING", null, deploy);
			const where = eq(environmentPromotions.id, promo);

			const results = await race(2, (i) =>
				i === 0
					? transitionPromotion(actors.db, where, "cancel", { completed_at: new Date() })
					: transitionPromotion(actors.db, where, "deploySucceeded", { completed_at: new Date() }),
			);

			const moved = fulfilled(results);
			expect(moved, `round ${round}`).toHaveLength(2);
			expect(moved.filter(Boolean), `round ${round}: exactly one compare-and-set holds`).toHaveLength(1);
			const end = await statusOf(promo);
			expect(end, `round ${round}`).toBe(moved[0] ? "CANCELLED" : "SUCCEEDED");
			// The loser never overwrites the winner, even replayed afterwards.
			await finalizePromotionOnDeploy(deploy);
			await transitionPromotion(db(), where, "cancel");
			expect(await statusOf(promo), `round ${round}`).toBe(end);
		}
	});

	it("THE RACE: a job cancel settles the promotion while the same DEPLOY reports success — one ending, never both", async () => {
		for (let round = 0; round < ROUNDS; round++) {
			const target = await seedTarget();
			const deploy = await seedJob(target, "DEPLOY", "PROCESSING");
			const promo = await seedPromotion(target, "DEPLOYING", null, deploy);

			const results = await race(2, (i) =>
				i === 0
					? settlePromotionForJob(deploy, "CANCELLED", actors.db)
					: transitionPromotion(actors.db, eq(environmentPromotions.id, promo), "deploySucceeded", { completed_at: new Date() }),
			);

			const moved = fulfilled(results);
			expect(moved.filter(Boolean), `round ${round}`).toHaveLength(1);
			expect(await statusOf(promo), `round ${round}`).toBe(moved[0] ? "CANCELLED" : "SUCCEEDED");
		}
	});

	it("withdraws only a DEPLOY no runner has claimed (digest #9419)", async () => {
		const target = await seedTarget();
		const queued = await seedJob(target, "DEPLOY", "QUEUED");
		const claimed = await seedJob(target, "DEPLOY", "CLAIMED");

		expect(await withdrawQueuedJob(db(), queued, "The promotion was cancelled before its deploy started")).toBe(true);
		expect(await withdrawQueuedJob(db(), claimed, "The promotion was cancelled before its deploy started")).toBe(false);

		expect(await jobStatusOf(queued)).toBe("CANCELLED");
		expect(await jobStatusOf(claimed)).toBe("CLAIMED");
	});
});
