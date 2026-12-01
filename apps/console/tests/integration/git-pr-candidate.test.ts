// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (GIT-G5, #6879): a candidate design is written through the CLI's component write path
// inside a scoped transaction that is ROLLED BACK. Against real Postgres, because the claim is about
// what the database ends up holding:
//   1. inside the scope, the reads see the candidate — an updated singleton and a created component;
//   2. after it, the stored design is exactly what it was, and the created component does not exist;
//   3. a write the path refuses (an update of a component that is not there) abandons the scope and
//      leaves nothing behind;
//   4. a PLAN job's end moves its `git_pr_plans` row only while the row still points at that job.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import {
	gitInstallationRepos,
	gitInstallations,
	gitPrPlans,
	gitPullRequests,
	jobs,
	projectCluster,
	projectEnvironments,
	projectFabrics,
	projectSecrets,
	projects,
} from "@/lib/db/schema";
import {
	applyCandidateWrites,
	CandidateWriteRefusedError,
	withRolledBackScope,
} from "@/lib/git/pr-loop/candidate-writes";
import { prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import { type PullRequestPlanJobFields, recordPullRequestPlanOutcome } from "@/lib/git/pr-loop/plan-outcome";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const USER = randomUUID();
const PROJ = randomUUID();
const FABRIC = randomUUID();
const ENV = randomUUID();
const SHA = "b".repeat(40);
const DIGEST = "c".repeat(64);

const actor: Actor = { userId: USER, orgId: ORG, credential: "cli_session" };
const scope = { ownerId: USER, orgId: ORG };

let installationRowId = "";
let prPlanId = "";
let planJobId = "";

describeIfDb("GIT-G5 candidate design — written, read, rolled back", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(projects).values({
			id: PROJ,
			org_id: ORG,
			user_id: USER,
			project_name: `p-${PROJ}`,
			region: "eu-central-1",
			iac_version: "1.0",
		});
		await db.insert(projectFabrics).values({ id: FABRIC, project_id: PROJ, user_id: USER, org_id: ORG, name: "f" });
		await db.insert(projectEnvironments).values({
			id: ENV,
			project_id: PROJ,
			user_id: USER,
			name: "production",
			is_default: true,
			fabric_id: FABRIC,
			placement_mode: "dedicated",
		});
		await db.insert(projectCluster).values({
			project_id: PROJ,
			environment_id: ENV,
			fabric_id: FABRIC,
			node_desired_size: 2,
		});
	});

	afterAll(async () => {
		const db = getServiceDb();
		if (planJobId) await db.delete(gitPrPlans).where(eq(gitPrPlans.plan_job_id, planJobId));
		if (installationRowId) await db.delete(gitInstallations).where(eq(gitInstallations.id, installationRowId));
		await db.delete(jobs).where(eq(jobs.project_id, PROJ));
		await db.delete(projectSecrets).where(eq(projectSecrets.project_id, PROJ));
		await db.delete(projectCluster).where(eq(projectCluster.project_id, PROJ));
		await db.delete(projectEnvironments).where(eq(projectEnvironments.project_id, PROJ));
		await db.delete(projectFabrics).where(eq(projectFabrics.project_id, PROJ));
		await db.delete(projects).where(eq(projects.id, PROJ));
	});

	it("reads the candidate inside the scope and stores none of it", async () => {
		const seen = await withRolledBackScope(scope, true, async (tx) => {
			await applyCandidateWrites(tx, actor, PROJ, ENV, [
				{ action: "update", kind: "cluster", name: "", fields: { node_desired_size: 5 } },
				{ action: "create", kind: "secrets", name: "api-key", fields: { generate: true, length: 32 } },
			]);
			const [cluster] = await tx
				.select({ size: projectCluster.node_desired_size })
				.from(projectCluster)
				.where(eq(projectCluster.environment_id, ENV));
			const secrets = await tx
				.select({ name: projectSecrets.name })
				.from(projectSecrets)
				.where(eq(projectSecrets.environment_id, ENV));
			return { size: cluster?.size, secrets: secrets.map((s) => s.name) };
		});
		expect(seen).toEqual({ size: 5, secrets: ["api-key"] });

		const db = getServiceDb();
		const [cluster] = await db
			.select({ size: projectCluster.node_desired_size })
			.from(projectCluster)
			.where(eq(projectCluster.environment_id, ENV));
		expect(cluster?.size).toBe(2);
		expect(await db.select().from(projectSecrets).where(eq(projectSecrets.project_id, PROJ))).toHaveLength(0);
	});

	it("abandons the scope on a write the path refuses, leaving nothing behind", async () => {
		await expect(
			withRolledBackScope(scope, true, async (tx) => {
				await applyCandidateWrites(tx, actor, PROJ, ENV, [
					{ action: "update", kind: "cluster", name: "", fields: { node_desired_size: 7 } },
					{ action: "update", kind: "secrets", name: "missing", fields: { length: 16 } },
				]);
				return "unreachable";
			}),
		).rejects.toBeInstanceOf(CandidateWriteRefusedError);
		const [cluster] = await getServiceDb()
			.select({ size: projectCluster.node_desired_size })
			.from(projectCluster)
			.where(eq(projectCluster.environment_id, ENV));
		expect(cluster?.size).toBe(2);
	});

	it("records a plan's end only on the row that still points at that job", async () => {
		const db = getServiceDb();
		const [inst] = await db
			.insert(gitInstallations)
			.values({
				installation_id: `${Date.now()}${Math.floor(Math.random() * 1e6)}`,
				account_id: "1",
				account_login: "acme",
				account_type: "organization",
				repository_selection: "selected",
				org_id: ORG,
				installed_by: USER,
				status: "active",
			})
			.returning({ id: gitInstallations.id });
		installationRowId = inst.id;
		const [repo] = await db
			.insert(gitInstallationRepos)
			.values({ git_installation_id: inst.id, provider_repo_id: "42", full_name: "acme/shop", default_branch: "main", private: true })
			.returning({ id: gitInstallationRepos.id });
		const [pr] = await db
			.insert(gitPullRequests)
			.values({ repo_id: repo.id, number: 7, head_sha: SHA, base_ref: "main", state: "open", kind: "external", is_fork: false })
			.returning({ id: gitPullRequests.id });
		const [plan] = await db
			.insert(gitPrPlans)
			.values({ pull_request_id: pr.id, environment_id: ENV, head_sha: SHA, file_blob_sha: "d".repeat(40), status: "queued" })
			.returning({ id: gitPrPlans.id });
		prPlanId = plan.id;
		const [job] = await db
			.insert(jobs)
			.values({
				user_id: USER,
				org_id: ORG,
				project_id: PROJ,
				environment_id: ENV,
				job_type: "PLAN",
				initiated_by: "user",
				status: "SUCCESS",
				config_snapshot: {},
				idempotency_key: prPlanJobKey(prPlanId),
			})
			.returning({ id: jobs.id });
		planJobId = job.id;

		const fields: PullRequestPlanJobFields = { job_type: "PLAN", idempotency_key: prPlanJobKey(prPlanId) };
		// The row does not point at the job yet: nothing moves.
		expect(await recordPullRequestPlanOutcome(job.id, fields, "SUCCESS", DIGEST)).toBe(false);

		await db.update(gitPrPlans).set({ plan_job_id: job.id }).where(eq(gitPrPlans.id, prPlanId));
		expect(await recordPullRequestPlanOutcome(job.id, fields, "SUCCESS", DIGEST)).toBe(true);
		const [row] = await db.select().from(gitPrPlans).where(eq(gitPrPlans.id, prPlanId));
		expect(row?.status).toBe("succeeded");
		expect(row?.plan_sha256).toBe(DIGEST);

		// Terminal: a late FAILED for the same job changes nothing.
		expect(await recordPullRequestPlanOutcome(job.id, fields, "FAILED", null)).toBe(false);
	});
});
