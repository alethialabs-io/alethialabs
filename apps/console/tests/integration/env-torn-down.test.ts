// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Beta run 2026-12-21 (org beta-r3): an environment whose DESTROY succeeded — the AWS account empty —
// read "Cluster deployed · Up to date" on its board. `deployed_config_hash`, the fingerprint the
// deploy state, the Environments list and the assistant read "deployed" from, survived the destroy.
//
// Whether an environment was torn down now comes from its own jobs (`tornDownSql`), and every reader
// takes the fingerprint through `liveDeployedHashSql`, which is NULL once it was. Asserted against
// real Postgres, because both are SQL: deploy → destroy, partial → destroy, destroy → redeploy, and a
// row written before the destroy path cleared the column (the beta-r3 row itself).

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { liveDeployedHashSql, readEnvFootprint, tornDownSql } from "@/lib/db/env-status";
import { jobs, projectEnvironments, projects } from "@/lib/db/schema";
import type { ExecutionMetadata } from "@/types/jsonb.types";
import { defaultIfFirst, describeIfDb } from "./db";

const USER = randomUUID();
const db = getServiceDb();
const t0 = Date.now() - 24 * 60 * 60 * 1000;
/** `n` minutes after the fixture's origin, so "later" is unambiguous. */
const min = (n: number) => new Date(t0 + n * 60_000);

/** An environment with a deployed fingerprint (and, unless `stamped` is false, a deploy stamp). */
async function seedEnv(projectId: string, name: string, stamped = true): Promise<string> {
	const [e] = await db
		.insert(projectEnvironments)
		.values({
			project_id: projectId,
			user_id: USER,
			name,
			status: "ACTIVE",
			is_default: defaultIfFirst(projectId),
			stage: "development",
			deployed_config_hash: "fingerprint-1",
			last_deployed_at: stamped ? min(1) : null,
		})
		.returning({ id: projectEnvironments.id });
	return e.id;
}

/** A terminal job of `jobType` on `envId`, queued at `createdAt`. */
async function seedJob(
	projectId: string,
	envId: string,
	jobType: "DEPLOY" | "DESTROY" | "PLAN",
	status: "SUCCESS" | "FAILED" | "CANCELLED" | "PROCESSING",
	createdAt: Date,
	metadata: ExecutionMetadata = {},
): Promise<string> {
	const [row] = await db.insert(jobs).values({
		user_id: USER,
		project_id: projectId,
		environment_id: envId,
		job_type: jobType,
		status,
		config_snapshot: { seed: true },
		execution_metadata: metadata,
		created_at: createdAt,
		completed_at: status === "PROCESSING" ? null : createdAt,
	}).returning({ id: jobs.id });
	return row.id;
}

/** What the readers see for `envId`: torn down, and the live fingerprint. */
async function read(envId: string): Promise<{ tornDown: boolean; hash: string | null }> {
	const [row] = await db
		.select({
			tornDown: tornDownSql(sql`${envId}::uuid`),
			hash: liveDeployedHashSql(),
		})
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, envId));
	return { tornDown: row?.tornDown === true, hash: row?.hash ?? null };
}

describeIfDb("an environment's torn-down state comes from its own jobs", () => {
	let projectId = "";

	beforeAll(async () => {
		const [p] = await db
			.insert(projects)
			.values({ user_id: USER, project_name: "torn-down", region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
	});

	afterAll(async () => {
		await db.delete(jobs).where(eq(jobs.user_id, USER));
		await db.delete(projectEnvironments).where(eq(projectEnvironments.project_id, projectId));
		await db.delete(projects).where(eq(projects.id, projectId));
	});

	it("deployed: not torn down, and the fingerprint is read", async () => {
		const env = await seedEnv(projectId, "deployed");
		await seedJob(projectId, env, "DEPLOY", "SUCCESS", min(1));
		expect(await read(env)).toEqual({ tornDown: false, hash: "fingerprint-1" });
	});

	it("deploy → destroy, on a row the destroy left its fingerprint on (beta-r3): torn down, no fingerprint", async () => {
		const env = await seedEnv(projectId, "beta-r3", false);
		await seedJob(projectId, env, "DEPLOY", "SUCCESS", min(1));
		await seedJob(projectId, env, "DESTROY", "SUCCESS", min(2));
		// A plan after the destroy changes nothing: the environment was still torn down.
		await seedJob(projectId, env, "PLAN", "SUCCESS", min(3));
		expect(await read(env)).toEqual({ tornDown: true, hash: null });
		expect(await readEnvFootprint(db, env)).toBe("none");
	});

	it("partial → destroy: torn down, not partial", async () => {
		const env = await seedEnv(projectId, "partial-destroyed", false);
		await seedJob(projectId, env, "DEPLOY", "CANCELLED", min(1), { apply_started_at: min(1).toISOString() });
		await seedJob(projectId, env, "DESTROY", "SUCCESS", min(2));
		expect(await read(env)).toEqual({ tornDown: true, hash: null });
		expect(await readEnvFootprint(db, env)).toBe("none");
	});

	it("destroy → redeploy: no longer torn down, and the fingerprint is read again", async () => {
		const env = await seedEnv(projectId, "redeployed");
		await seedJob(projectId, env, "DEPLOY", "SUCCESS", min(1));
		await seedJob(projectId, env, "DESTROY", "SUCCESS", min(2));
		await seedJob(projectId, env, "DEPLOY", "SUCCESS", min(3));
		expect(await read(env)).toEqual({ tornDown: false, hash: "fingerprint-1" });
	});

	// Beta-az, 2026-12-22: a first deploy read "partially deployed — the last deploy failed part-way"
	// seconds after Deploy, while it was applying. A deploy in flight is not partial; one that ENDED
	// failed or cancelled after its apply began is.
	it("a first deploy still applying is not partial; once it fails, it is", async () => {
		const env = await seedEnv(projectId, "first-deploy", false);
		const deploy = await seedJob(projectId, env, "DEPLOY", "PROCESSING", min(1), {
			apply_started_at: min(1).toISOString(),
		});
		expect(await readEnvFootprint(db, env)).toBe("none");
		await db.update(jobs).set({ status: "FAILED", completed_at: min(2) }).where(eq(jobs.id, deploy));
		expect(await readEnvFootprint(db, env)).toBe("partial");
	});

	it("a destroy still running tears nothing down yet", async () => {
		const env = await seedEnv(projectId, "destroying");
		await seedJob(projectId, env, "DEPLOY", "SUCCESS", min(1));
		await seedJob(projectId, env, "DESTROY", "PROCESSING", min(2));
		expect(await read(env)).toEqual({ tornDown: false, hash: "fingerprint-1" });
		expect(await readEnvFootprint(db, env)).toBe("deployed");
	});

	it("a destroy that failed tears nothing down", async () => {
		const env = await seedEnv(projectId, "destroy-failed");
		await seedJob(projectId, env, "DEPLOY", "SUCCESS", min(1));
		await seedJob(projectId, env, "DESTROY", "FAILED", min(2));
		expect(await read(env)).toEqual({ tornDown: false, hash: "fingerprint-1" });
	});
});
