// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ENVIRONMENT machine against real Postgres, under 16 concurrent actors (PX-L5, #9383; spec §4.4
// step 3).
//
// Every environment status write goes through transitionEnv → the set_env_status CAS
// (lib/db/env-status.ts; the census in docs/exercise/state-machines.md holds every write to that). The
// pure model test proves the TABLE; this proves the CAS under contention: sixteen actors fire random
// events at one environment at once, and what the database ends in must be explainable — there must
// be an order of the events that SUCCEEDED, each legal from the state before it, that leads from the
// start to the final status. A lost update, a double apply or a write that skipped the CAS has no
// such order.
//
//   I2  sixteen concurrent enqueues on one settled environment queue exactly one job;
//   I3  RELEASED accepts nothing, under contention too; DESTROYED leaves only through an enqueue;
//   I8  no component is ACTIVE under a DESTROYED environment — EXPECTED TO FAIL, tracked by #9425: the
//       destroy finalizer marks only the cluster DESTROYED. The test asserts the violation it sees, so
//       it goes red (and says to flip it) the day the finalizer is fixed.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { ENV_TRANSITIONS, transitionEnv } from "@/lib/db/env-status";
import { jobs, projectCluster, projectDatabases, projectEnvironments, projects } from "@/lib/db/schema";
import type { ProjectStatus } from "@/lib/db/schema/enums";
import { finalizeDeployment } from "@/lib/jobs/finalize-deployment";
import { ENVIRONMENT_MACHINE, type EnvironmentEvent } from "@/lib/state-machines/environment";
import { eventsOf } from "@/lib/state-machines/table";
import { actorDatabase, DB_ACTORS, pick, race, runSettings, seededRandom } from "../exercise/state/invariants-db";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const I8_FINDING = "https://github.com/alethialabs-io/alethialabs/issues/9425";
const actors = actorDatabase();
const db = () => getServiceDb();
let projectId: string;
let envId: string;

/** Forces the environment into `status`, bypassing the CAS (test setup only). */
async function setRaw(status: ProjectStatus) {
	await db().update(projectEnvironments).set({ status }).where(eq(projectEnvironments.id, envId));
}

/** The environment's status now. */
async function statusNow(): Promise<ProjectStatus> {
	const [row] = await db().select({ status: projectEnvironments.status }).from(projectEnvironments).where(eq(projectEnvironments.id, envId));
	return row.status;
}

/**
 * Whether some order of `applied` is a legal path from `start` to `final` in the declared table: the
 * linearizability check for one round of concurrent CAS writes.
 */
function explainable(start: ProjectStatus, applied: readonly EnvironmentEvent[], final: ProjectStatus): boolean {
	const seen = new Set<string>();
	const walk = (state: ProjectStatus, left: readonly EnvironmentEvent[]): boolean => {
		if (left.length === 0) return state === final;
		const key = `${state}|${[...left].sort().join(",")}`;
		if (seen.has(key)) return false;
		seen.add(key);
		for (const e of new Set(left)) {
			const t = ENV_TRANSITIONS[e];
			if (!t.from.some((f) => f === state)) continue;
			const i = left.indexOf(e);
			if (walk(t.to, [...left.slice(0, i), ...left.slice(i + 1)])) return true;
		}
		return false;
	};
	return walk(start, applied);
}

describeIfDb("exercise · the environment machine under concurrent actors (I2 I3 I8)", () => {
	beforeAll(async () => {
		const [p] = await db()
			.insert(projects)
			.values({ user_id: ORG, org_id: ORG, project_name: `px-env-${ORG.slice(0, 6)}`, region: "eu-central-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [e] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: ORG, name: "prod", status: "DRAFT", is_default: true })
			.returning({ id: projectEnvironments.id });
		envId = e.id;
	});

	afterAll(async () => {
		await db().delete(jobs).where(eq(jobs.project_id, projectId));
		await db().delete(projectDatabases).where(eq(projectDatabases.project_id, projectId));
		await db().delete(projectCluster).where(eq(projectCluster.project_id, projectId));
		await db().delete(projectEnvironments).where(eq(projectEnvironments.project_id, projectId));
		await db().delete(projects).where(eq(projects.id, projectId));
		await actors.close();
	});

	it(`[I3] ${DB_ACTORS} actors firing random events at one environment always leave an explainable status`, async () => {
		const { seed, sequences } = runSettings(40);
		const events = eventsOf(ENVIRONMENT_MACHINE);
		const problems: string[] = [];
		for (let round = 0; round < sequences; round++) {
			const rng = seededRandom(seed + round);
			const start = pick(rng, ENVIRONMENT_MACHINE.states);
			await setRaw(start);
			const fired = Array.from({ length: DB_ACTORS }, () => pick(rng, events));
			const results = await race(DB_ACTORS, (i) => transitionEnv(actors.db, envId, fired[i], null));
			const applied = results.flatMap((r, i) => (r.status === "fulfilled" && r.value ? [fired[i]] : []));
			const thrown = results.filter((r) => r.status === "rejected").length;
			const final = await statusNow();
			if (thrown > 0) problems.push(`seed ${seed + round}: ${thrown} transition(s) threw`);
			if (!explainable(start, applied, final)) {
				problems.push(`seed ${seed + round}: from ${start}, applied [${applied.join(", ")}] cannot end in ${final}`);
			}
			if (start === "RELEASED" && applied.length > 0) problems.push(`seed ${seed + round}: I3 RELEASED accepted ${applied.join(", ")}`);
			if (start === "DESTROYED" && applied.length > 0 && applied.every((e) => e !== "enqueueDeploy" && e !== "enqueuePlan")) {
				problems.push(`seed ${seed + round}: I3 DESTROYED left without an enqueue (${applied.join(", ")})`);
			}
		}
		expect(problems).toEqual([]);
	});

	it(`[I2] ${DB_ACTORS} concurrent enqueues on a settled environment queue exactly one job`, async () => {
		const { seed } = runSettings(0);
		const settled: ProjectStatus[] = ["DRAFT", "ACTIVE", "FAILED", "DESTROYED"];
		for (const [n, start] of settled.entries()) {
			const rng = seededRandom(seed + 500 + n);
			await setRaw(start);
			const kinds: EnvironmentEvent[] =
				start === "DESTROYED" ? ["enqueuePlan", "enqueueDeploy"] : ["enqueuePlan", "enqueueDeploy", "enqueueDestroy", "enqueueAutoHeal"];
			const fired = Array.from({ length: DB_ACTORS }, () => pick(rng, kinds));
			const results = await race(DB_ACTORS, (i) => transitionEnv(actors.db, envId, fired[i], null));
			const won = results.filter((r) => r.status === "fulfilled" && r.value).length;
			expect(won, `from ${start}: ${fired.join(", ")}`).toBe(1);
			expect(await statusNow()).toBe("QUEUED");
		}
	});

	it(`[I8] no component is ACTIVE under a DESTROYED environment — EXPECTED TO FAIL, tracked by ${I8_FINDING}`, async () => {
		await setRaw("ACTIVE");
		// What a successful deploy leaves behind: the cluster and a database ACTIVE in this environment.
		await db().insert(projectCluster).values({ project_id: projectId, environment_id: envId, status: "ACTIVE" });
		await db().insert(projectDatabases).values({ project_id: projectId, environment_id: envId, name: "orders", status: "ACTIVE" });

		// The destroy, as the runner and the status route drive it.
		expect(await transitionEnv(db(), envId, "enqueueDestroy", null)).toBe(true);
		const [destroy] = await db()
			.insert(jobs)
			.values({ user_id: ORG, org_id: ORG, project_id: projectId, environment_id: envId, job_type: "DESTROY", status: "QUEUED", config_snapshot: {}, requires_self_runner: false })
			.returning({ id: jobs.id });
		expect(await transitionEnv(db(), envId, "destroyStart", destroy.id)).toBe(true);
		await db().update(jobs).set({ status: "SUCCESS" }).where(eq(jobs.id, destroy.id));
		await finalizeDeployment(destroy.id);
		expect(await transitionEnv(db(), envId, "destroySuccess", destroy.id)).toBe(true);
		expect(await statusNow()).toBe("DESTROYED");

		// What holds: the cluster row says DESTROYED.
		const [cluster] = await db()
			.select({ status: projectCluster.status })
			.from(projectCluster)
			.where(and(eq(projectCluster.project_id, projectId), eq(projectCluster.environment_id, envId)));
		expect(cluster.status).toBe("DESTROYED");

		// What does not: the database row is still ACTIVE under a DESTROYED environment. When this
		// assertion fails, #9425 is fixed — make it `toEqual([])` and drop "EXPECTED TO FAIL" above.
		const activeUnderDestroyed = await db()
			.select({ name: projectDatabases.name, status: projectDatabases.status })
			.from(projectDatabases)
			.where(and(eq(projectDatabases.environment_id, envId), eq(projectDatabases.status, "ACTIVE")));
		expect(activeUnderDestroyed, `I8 is tracked by ${I8_FINDING}; if this is empty, the defect is fixed`).toEqual([
			{ name: "orders", status: "ACTIVE" },
		]);
	});
});
