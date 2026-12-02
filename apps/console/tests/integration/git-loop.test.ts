// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE PULL-REQUEST LOOP, END TO END (GIT-G13, #6888), against real Postgres and the fake GitHub
// (tests/git/fake-github). Nothing between GitHub and the database is stubbed on the loop's path:
//
//   - every delivery is a signed request handed to the webhook route (`POST /api/webhooks/github`), so
//     the HMAC check, the delivery claim and the tenant resolution run as in production;
//   - every runner report is a `PUT /api/jobs/:id/status` with the runner's credentials, so the route's
//     own dispatch to the loop (advance, sync, change render, Deployment record) is what moves things;
//   - every GitHub call goes through the global `fetch` into the fake, which mints tokens only within
//     the installation's grant and refuses any call the token's permissions do not cover.
//
// What IS stubbed: the two billing gates and the scaler nudge, as tests/integration/plan-binding.test.ts
// stubs them (proven elsewhere, not the subject), and the runner itself — its reports are written here,
// in the shape apps/runner posts them.
//
// The steps share state and run in file order:
//   1. a pull request changes alethia.yaml → a DESIGN_FILE job and an in-progress "Alethia plan" check;
//   2. the job ends with a design plan → a candidate PLAN per changed environment;
//   3. the PLAN ends → the check completes `success` and the one plan-summary comment is posted;
//   4. the merge → a sync job; it ends → the components and `last_synced_sha` are written, the merge is
//      the approval (every §4.6 condition holds), and a plan-bound DEPLOY is queued;
//   5. the DEPLOY runs → one GitHub Deployment on the merge commit, `in_progress` then `success`;
//   6. a staged change → a change pull request; its merge → the sync records it, and with no reviewed
//      plan the deploy waits for a console approval;
//   7. a fork's pull request → `neutral`, no job;
//   8. a forged delivery → 401, nothing recorded.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

vi.mock("@/lib/billing/usage-guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/usage-guard")>()),
	assertUsageAllowed: vi.fn(async () => undefined),
}));
vi.mock("@/lib/billing/job-quota", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/job-quota")>()),
	assertJobQuotaAllowed: vi.fn(async () => undefined),
}));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));

import { PUT as jobStatus } from "@/app/api/jobs/[id]/status/route";
import { POST as githubWebhook } from "@/app/api/webhooks/github/route";
import { openChangePullRequest } from "@/app/server/actions/git/change-pr";
import { runWithActor } from "@/lib/authz/actor-context";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { seedAuthz } from "@/lib/authz/seed";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import { getServiceDb } from "@/lib/db";
import {
	account,
	applyApprovals,
	auditLog,
	authzActivityLog,
	cloudIdentities,
	gitAppRegistrations,
	gitInstallationRepos,
	gitInstallations,
	gitPrPlans,
	gitPullRequests,
	gitWebhookDeliveries,
	grants,
	jobs,
	member,
	organization,
	projectChanges,
	projectEnvironments,
	projectSecrets,
	projects,
	resourceHierarchy,
	runners,
	user,
} from "@/lib/db/schema";
import { designFileJobKey } from "@/lib/git/pr-loop/job-keys";
import { syncJobKey } from "@/lib/git/sync/keys";
import { hashRunnerToken } from "@/lib/runners/auth";
import {
	type FakeGitHub,
	fakeAppCredentials,
	fakeGitHub,
	githubUser,
	hostedAppEnv,
	pullRequestDelivery,
	webhookRequest,
} from "../git/fake-github";

// ── the world ────────────────────────────────────────────────────────────────────────────────

const RUN = randomUUID().slice(0, 8);
/** The installer. In the community edition a person's scope is their personal org, so the org IS them. */
const USER = randomUUID();
const ORG = USER;
const SLUG = `it-g13-${RUN}`;
const REPO = `shop-${RUN}`;
const FULL = `acme/${REPO}`;
/** Ids GitHub would assign; random per run so a re-run never meets its own rows. */
const INSTALLATION_ID = 7_000_000 + Math.floor(Math.random() * 1_000_000);
const REPO_ID = 40_000_000 + Math.floor(Math.random() * 1_000_000);
const RUNNER_TOKEN = `runner-token-${RUN}`;
const DIGEST = "6a".repeat(32);

/** The installer's GitHub account, linked to USER: the person who merges. */
const OWNER_GH = githubUser(70_000_000 + Math.floor(Math.random() * 1_000_000), `octo-owner-${RUN}`);
const OUTSIDER_GH = githubUser(80_000_001, "outside-contributor");

const DESIGN_V1 = `project: ${SLUG}\nenvironments:\n  - name: production\n`;
const DESIGN_V2 = `${DESIGN_V1}    secrets:\n      - name: api-key\n        generate: true\n        length: 32\n`;

const app = fakeAppCredentials({ slug: `alethia-it-${RUN}` });
let fake: FakeGitHub;
let projectId = "";
let envId = "";
let identityId = "";
let runnerId = "";
let installationRowId = "";
let repoRowId = "";
const savedEnv = new Map<string, string | undefined>();
/** Requests the global fetch received for any host but GitHub's API — there must be none. */
const strayRequests: string[] = [];

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

/** Hands a delivery to the webhook route and answers its status and body. */
async function deliver(req: Request): Promise<{ status: number; body: unknown }> {
	const res = await githubWebhook(req);
	return { status: res.status, body: await res.json() };
}

/** Reports `status` for job `jobId` as the runner, through the job-status route. */
async function report(jobId: string, status: "PROCESSING" | "SUCCESS" | "FAILED", executionMetadata?: object): Promise<void> {
	const db = getServiceDb();
	// The claim route's effect: the job is this runner's. Only an unclaimed job is taken.
	await db
		.update(jobs)
		.set({ runner_id: runnerId, status: "CLAIMED", claimed_at: new Date() })
		.where(and(eq(jobs.id, jobId), eq(jobs.status, "QUEUED")));
	const req = new Request(`https://console.alethia.test/api/jobs/${jobId}/status`, {
		method: "PUT",
		headers: { "content-type": "application/json", "X-Runner-ID": runnerId, "X-Runner-Token": RUNNER_TOKEN },
		body: JSON.stringify({ status, ...(executionMetadata ? { execution_metadata: executionMetadata } : {}) }),
	});
	const res = await jobStatus(req, { params: Promise.resolve({ id: jobId }) });
	expect(res.status, `job-status ${status} for ${jobId}`).toBe(200);
}

/** Runs job `jobId` to SUCCESS with `executionMetadata`, as a runner would: PROCESSING, then SUCCESS. */
async function runToSuccess(jobId: string, executionMetadata: object): Promise<void> {
	await report(jobId, "PROCESSING");
	await report(jobId, "SUCCESS", executionMetadata);
}

/** The project's job keyed `key`; fails the test when there is none. */
async function jobByKey(key: string) {
	const [row] = await getServiceDb()
		.select()
		.from(jobs)
		.where(and(eq(jobs.project_id, projectId), eq(jobs.idempotency_key, key)));
	if (!row) throw new Error(`no job keyed ${key}`);
	return row;
}

/** The project's jobs of `type`, oldest first. */
async function jobsOfType(type: "PLAN" | "DEPLOY" | "DESIGN_FILE") {
	const rows = await getServiceDb()
		.select()
		.from(jobs)
		.where(and(eq(jobs.project_id, projectId), eq(jobs.job_type, type)));
	return rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
}

/** The pull request row of `number`; fails the test when there is none. */
async function pullRequestRow(number: number) {
	const [row] = await getServiceDb()
		.select()
		.from(gitPullRequests)
		.where(and(eq(gitPullRequests.repo_id, repoRowId), eq(gitPullRequests.number, number)));
	if (!row) throw new Error(`no row for pull request #${number}`);
	return row;
}

/** A DESIGN_FILE job's `plan` result: the file creates secret `name` in the one environment. */
function designPlan(name: string): object {
	return {
		design_file_result: {
			mode: "plan",
			project: SLUG,
			has_changes: true,
			refusal: "",
			counts: { environments: 1, components: 1, updates: 0, addon_enables: 0, addon_updates: 0 },
			plan: {
				project_id: projectId,
				environments: [
					{
						name: "production",
						action: "update",
						id: envId,
						components: [{ kind: "secrets", name, action: "create", fields: { generate: true, length: 32 } }],
					},
				],
			},
		},
	};
}

/** A succeeded PLAN's report: its verify receipt carries the plan digest, and it verified. */
const PLAN_REPORT = {
	verify_result: { verdict: "pass" },
	verify_receipt: {
		algorithm: "none",
		receipt: {
			version: "1",
			plan_sha256: DIGEST,
			catalog_version: "elench-controls-0.1.0",
			provider: "aws",
			verdict: "pass",
			report: {
				verdict: "pass",
				catalog_version: "elench-controls-0.1.0",
				provider: "aws",
				controls: [],
				summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
			},
		},
	},
};

/** The newest check named `name` on `sha`. */
function check(sha: string, name: string) {
	return fake.checkRuns(FULL, sha).filter((r) => r.name === name).at(-1);
}

// ── the suite ────────────────────────────────────────────────────────────────────────────────

describeIfDb("GIT-G13 the pull-request loop, end to end against a fake GitHub", () => {
	beforeAll(async () => {
		for (const [key, value] of Object.entries(hostedAppEnv(app))) {
			savedEnv.set(key, process.env[key]);
			process.env[key] = value;
		}
		fake = fakeGitHub(app, { installationId: INSTALLATION_ID });
		fake.addRepository({ id: REPO_ID, owner: "acme", name: REPO, files: { "alethia.yaml": DESIGN_V1 }, protectedBranches: ["main"] });
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			if (url.host === fake.apiHost) return fake.fetch(url.href, init ?? {});
			strayRequests.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}`);
			throw new Error(`no network in this test: ${url.host}`);
		});

		const db = getServiceDb();
		// The webhook route verifies with a github.com registration row when one exists, before the
		// configured App: a row some other suite left behind would make every delivery here a 401.
		const registrations = await db.select({ id: gitAppRegistrations.id }).from(gitAppRegistrations).where(eq(gitAppRegistrations.host, "github.com"));
		if (registrations.length > 0) throw new Error("a github.com App registration row would shadow the configured test App");
		await seedAuthz();
		await db.insert(user).values({ id: USER, email: `it-g13-${RUN}@example.test` });
		await db.insert(organization).values({ id: ORG, name: SLUG, slug: SLUG });
		await db.insert(member).values({ organizationId: ORG, userId: USER, role: "owner" });
		await ensureMemberGrant(ORG, USER, "admin");
		await db.insert(account).values({ userId: USER, providerId: "github", accountId: String(OWNER_GH.id) });
		const [identity] = await db
			.insert(cloudIdentities)
			.values({ user_id: USER, org_id: ORG, provider: "aws", name: `${SLUG}-identity` })
			.returning({ id: cloudIdentities.id });
		identityId = identity.id;

		const [installation] = await db
			.insert(gitInstallations)
			.values({
				installation_id: String(INSTALLATION_ID),
				account_id: String(fake.account.id),
				account_login: fake.account.login,
				account_type: "organization",
				repository_selection: "selected",
				org_id: ORG,
				installed_by: USER,
				status: "active",
			})
			.returning({ id: gitInstallations.id });
		installationRowId = installation.id;
		const [repo] = await db
			.insert(gitInstallationRepos)
			.values({ git_installation_id: installationRowId, provider_repo_id: String(REPO_ID), full_name: FULL, default_branch: "main", private: true })
			.returning({ id: gitInstallationRepos.id });
		repoRowId = repo.id;

		const [p] = await db
			.insert(projects)
			.values({
				user_id: USER,
				org_id: ORG,
				project_name: SLUG,
				slug: SLUG,
				region: "us-east-1",
				iac_version: "1.9.5",
				cloud_identity_id: identityId,
				management_mode: "git",
				design_repo_id: repoRowId,
				design_branch: "main",
				design_path: "alethia.yaml",
				// The project was flipped to git mode by a first sync of the file as it stands.
				last_synced_sha: fake.head(FULL, "main"),
			})
			.returning({ id: projects.id });
		projectId = p.id;
		const [e] = await db
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: USER, org_id: ORG, name: "production", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		envId = e.id;
		await db.insert(resourceHierarchy).values({ child_type: "project", child_id: projectId, parent_type: "org", parent_id: ORG });
		await getTupleSync().syncHierarchyEdge({ childType: "project", childId: projectId, parentType: "org", parentId: ORG });

		const [runner] = await db
			.insert(runners)
			.values({ name: `it-g13-${RUN}`, operator: "managed", token_hash: hashRunnerToken(RUNNER_TOKEN), status: "ONLINE" })
			.returning({ id: runners.id });
		runnerId = runner.id;
	});

	afterAll(async () => {
		vi.unstubAllGlobals();
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		const db = getServiceDb();
		if (projectId) {
			await db.delete(applyApprovals).where(eq(applyApprovals.project_id, projectId));
			await db.delete(jobs).where(eq(jobs.project_id, projectId));
			await db.delete(auditLog).where(eq(auditLog.project_id, projectId));
			await db.delete(resourceHierarchy).where(eq(resourceHierarchy.child_id, projectId));
			await db.delete(projects).where(eq(projects.id, projectId)); // cascades environments, components, changes
		}
		if (installationRowId) {
			await db.delete(gitWebhookDeliveries).where(eq(gitWebhookDeliveries.git_installation_id, installationRowId));
			await db.delete(gitInstallations).where(eq(gitInstallations.id, installationRowId)); // cascades repos, PRs, plans
		}
		if (identityId) await db.delete(cloudIdentities).where(eq(cloudIdentities.id, identityId));
		if (runnerId) await db.delete(runners).where(eq(runners.id, runnerId));
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG]));
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(member).where(eq(member.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
		await db.delete(user).where(eq(user.id, USER)); // cascades the account link
	});

	describe("a pull request from plan to deploy", () => {
		let prNumber = 0;
		let headSha = "";
		let pullRequestId = "";
		let planJobId = "";
		let mergeSha = "";

		it("1. a pull request that changes alethia.yaml queues a DESIGN_FILE job and opens the check", async () => {
			const pr = fake.openPullRequest(FULL, { head: "add-api-key", user: OUTSIDER_GH, title: "Add an API key", files: { "alethia.yaml": DESIGN_V2 } });
			prNumber = pr.number;
			headSha = pr.headSha;
			expect(await deliver(pullRequestDelivery(fake, FULL, prNumber, "opened"))).toEqual({ status: 200, body: { received: true } });

			const row = await pullRequestRow(prNumber);
			pullRequestId = row.id;
			expect(row).toMatchObject({ head_sha: headSha, state: "open", kind: "external", is_fork: false });
			const job = await jobByKey(designFileJobKey(pullRequestId, headSha));
			expect(job).toMatchObject({ job_type: "DESIGN_FILE", status: "QUEUED", user_id: USER });
			expect(check(headSha, "Alethia plan")).toMatchObject({ status: "in_progress" });
			expect(row.check_run_id).toBe(String(check(headSha, "Alethia plan")?.id));
		});

		it("2. the design plan queues one candidate PLAN for the changed environment", async () => {
			const design = await jobByKey(designFileJobKey(pullRequestId, headSha));
			await runToSuccess(design.id, designPlan("api-key"));

			const [plan] = await getServiceDb().select().from(gitPrPlans).where(eq(gitPrPlans.pull_request_id, pullRequestId));
			expect(plan).toMatchObject({ environment_id: envId, head_sha: headSha, status: "queued" });
			expect(plan?.file_blob_sha).toBe(fake.blobAt(FULL, headSha, "alethia.yaml"));
			expect(plan?.plan_job_id).toBeTruthy();
			planJobId = plan?.plan_job_id ?? "";
			const [planJob] = await getServiceDb().select().from(jobs).where(eq(jobs.id, planJobId));
			expect(planJob).toMatchObject({ job_type: "PLAN", status: "QUEUED", environment_id: envId });
			// The candidate was planned and rolled back: nothing is stored yet.
			expect(await getServiceDb().select().from(projectSecrets).where(eq(projectSecrets.project_id, projectId))).toHaveLength(0);
			expect(check(headSha, "Alethia plan")).toMatchObject({ status: "in_progress" });
		});

		it("3. the PLAN's end completes the check and posts the one plan-summary comment", async () => {
			await runToSuccess(planJobId, PLAN_REPORT);

			const [plan] = await getServiceDb().select().from(gitPrPlans).where(eq(gitPrPlans.plan_job_id, planJobId));
			expect(plan).toMatchObject({ status: "succeeded", plan_sha256: DIGEST });
			expect(check(headSha, "Alethia plan")).toMatchObject({ status: "completed", conclusion: "success" });
			const comments = fake.comments(FULL, prNumber);
			expect(comments).toHaveLength(1);
			expect(comments[0]?.body.startsWith("<!-- alethia:plan-summary -->")).toBe(true);
			expect(comments[0]?.user.login).toBe(`${app.slug}[bot]`);
		});

		it("4. the merge syncs the design, is the approval, and queues a plan-bound DEPLOY", async () => {
			mergeSha = fake.merge(FULL, prNumber, OWNER_GH);
			expect(await deliver(pullRequestDelivery(fake, FULL, prNumber, "closed"))).toEqual({ status: 200, body: { received: true } });
			expect(await pullRequestRow(prNumber)).toMatchObject({ state: "merged", merge_commit_sha: mergeSha, merged_by_id: String(OWNER_GH.id) });
			const sync = await jobByKey(syncJobKey(pullRequestId, mergeSha));
			expect(sync.job_type).toBe("DESIGN_FILE");
			expect(check(mergeSha, "Alethia sync")).toMatchObject({ status: "in_progress" });

			await runToSuccess(sync.id, designPlan("api-key"));

			const [stored] = await getServiceDb().select().from(projects).where(eq(projects.id, projectId));
			expect(stored?.last_synced_sha).toBe(mergeSha);
			const secrets = await getServiceDb().select().from(projectSecrets).where(eq(projectSecrets.project_id, projectId));
			expect(secrets.map((s) => s.name)).toEqual(["api-key"]);

			const [approval] = await getServiceDb().select().from(applyApprovals).where(eq(applyApprovals.plan_job_id, planJobId));
			// Decided by the merger, then consumed by the DEPLOY it was minted for (the queue gate).
			expect(approval).toMatchObject({ status: "consumed", approver_user_id: USER, operation: "deploy" });
			const deploys = await jobsOfType("DEPLOY");
			expect(deploys).toHaveLength(1);
			expect(deploys[0]).toMatchObject({ plan_job_id: planJobId, plan_sha256: DIGEST, environment_id: envId, status: "QUEUED" });
			expect(check(mergeSha, "Alethia sync")).toMatchObject({ status: "completed", conclusion: "success", title: "Synced and deploying" });
		});

		it("5. the DEPLOY is one GitHub Deployment on the merge commit, in progress then success", async () => {
			const [deploy] = await jobsOfType("DEPLOY");
			if (!deploy) throw new Error("no DEPLOY");
			await report(deploy.id, "PROCESSING");
			const [inFlight] = fake.deployments(FULL);
			expect(inFlight).toMatchObject({ sha: mergeSha, environment: `${SLUG}/production`, payload: { alethia_job_id: deploy.id } });
			expect(inFlight?.statuses.map((s) => s.state)).toEqual(["in_progress"]);

			await report(deploy.id, "SUCCESS", {});
			const deployments = fake.deployments(FULL);
			expect(deployments).toHaveLength(1);
			expect(deployments[0]?.statuses.map((s) => s.state)).toEqual(["in_progress", "success"]);
			expect(check(mergeSha, "Alethia sync")).toMatchObject({ status: "completed", conclusion: "success", title: "Synced and deployed" });
		});
	});

	describe("a staged change round-trips through a change pull request", () => {
		let changeNumber = 0;
		let mergeSha = "";

		it("6a. the staged rows render into a change pull request against the synced file", async () => {
			const db = getServiceDb();
			await db.insert(projectChanges).values({
				project_id: projectId,
				environment_id: envId,
				user_id: USER,
				component_type: "secret",
				op: "CREATE",
				payload: { name: "db-password", generate: true, length: 24 },
			});
			const start = await runWithActor({ userId: USER, orgId: ORG, credential: "session" }, () => openChangePullRequest(projectId));
			if (!start.ok) throw new Error(`change refused: ${start.reason}`);
			const [render] = await db.select().from(jobs).where(eq(jobs.id, start.jobId));
			expect(render).toMatchObject({ job_type: "DESIGN_FILE", status: "QUEUED" });

			const rendered = `${DESIGN_V2}      - name: db-password\n        generate: true\n        length: 24\n`;
			await runToSuccess(start.jobId, { design_file_result: { mode: "render", project: SLUG, file: rendered } });

			const open = fake.openPulls(FULL);
			expect(open).toHaveLength(1);
			changeNumber = open[0]?.number ?? 0;
			expect(open[0]).toMatchObject({ headRef: start.branch, baseRef: "main", user: { login: `${app.slug}[bot]` } });
			expect(fake.fileAt(FULL, start.branch, "alethia.yaml")).toBe(rendered);
			expect(await pullRequestRow(changeNumber)).toMatchObject({ kind: "change", state: "open" });
			const [after] = await db.select().from(jobs).where(eq(jobs.id, start.jobId));
			expect(after?.execution_metadata).toMatchObject({ change_pull_request: { status: "opened", number: changeNumber, conflict: "none" } });
			// No component was written by the change: only the sync after the merge writes.
			const secrets = await db.select().from(projectSecrets).where(eq(projectSecrets.project_id, projectId));
			expect(secrets.map((s) => s.name)).toEqual(["api-key"]);
		});

		it("6b. GitHub's `opened` for the App's own pull request plans its head", async () => {
			expect((await deliver(pullRequestDelivery(fake, FULL, changeNumber, "opened"))).status).toBe(200);
			const row = await pullRequestRow(changeNumber);
			expect((await jobByKey(designFileJobKey(row.id, row.head_sha))).job_type).toBe("DESIGN_FILE");
			expect(check(row.head_sha, "Alethia plan")).toMatchObject({ status: "in_progress" });
		});

		it("6c. its merge syncs the staged component; with no reviewed plan the deploy waits for the console", async () => {
			const row = await pullRequestRow(changeNumber);
			mergeSha = fake.merge(FULL, changeNumber, OWNER_GH);
			expect((await deliver(pullRequestDelivery(fake, FULL, changeNumber, "closed"))).status).toBe(200);
			const sync = await jobByKey(syncJobKey(row.id, mergeSha));
			await runToSuccess(sync.id, designPlan("db-password"));

			const [stored] = await getServiceDb().select().from(projects).where(eq(projects.id, projectId));
			expect(stored?.last_synced_sha).toBe(mergeSha);
			const secrets = await getServiceDb().select().from(projectSecrets).where(eq(projectSecrets.project_id, projectId));
			expect(secrets.map((s) => s.name).sort()).toEqual(["api-key", "db-password"]);
			// The other road: a PLAN of the synced design, and no new DEPLOY.
			const plans = await jobsOfType("PLAN");
			const syncPlan = plans.at(-1);
			expect(syncPlan).toMatchObject({ environment_id: envId, status: "QUEUED" });
			expect(await jobsOfType("DEPLOY")).toHaveLength(1);
			expect(check(mergeSha, "Alethia sync")).toMatchObject({ status: "completed", conclusion: "neutral" });

			await runToSuccess(syncPlan?.id ?? "", PLAN_REPORT);
			const [pending] = await getServiceDb().select().from(applyApprovals).where(eq(applyApprovals.plan_job_id, syncPlan?.id ?? ""));
			expect(pending).toMatchObject({ status: "pending", operation: "deploy", approver_user_id: null });
			expect(await jobsOfType("DEPLOY")).toHaveLength(1);
		});
	});

	describe("deliveries the loop must not act on", () => {
		it("7. a fork's pull request concludes neutral and queues nothing", async () => {
			const before = await jobsOfType("DESIGN_FILE");
			const pr = fake.openPullRequest(FULL, {
				head: "evil",
				user: githubUser(66_600_001, "mallory"),
				files: { "alethia.yaml": `${DESIGN_V2}    databases: []\n` },
				fork: { id: REPO_ID + 1, owner: "mallory" },
			});
			expect((await deliver(pullRequestDelivery(fake, FULL, pr.number, "opened"))).status).toBe(200);
			expect(await pullRequestRow(pr.number)).toMatchObject({ is_fork: true, state: "open" });
			expect(check(pr.headSha, "Alethia plan")).toMatchObject({ status: "completed", conclusion: "neutral" });
			expect(await jobsOfType("DESIGN_FILE")).toHaveLength(before.length);
			// The fork's head was never read: no contents request named its commit.
			expect(fake.requests.some((r) => r.path.includes("/contents/") && r.query.includes(pr.headSha))).toBe(false);
		});

		it("8. a forged delivery is refused before anything is recorded", async () => {
			const deliveryId = randomUUID();
			const forged = webhookRequest(fake, "pull_request", { action: "opened", installation: { id: INSTALLATION_ID } }, { deliveryId, secret: "not-the-secret" });
			expect(await deliver(forged)).toEqual({ status: 401, body: { error: "bad_signature" } });
			const rows = await getServiceDb().select().from(gitWebhookDeliveries).where(eq(gitWebhookDeliveries.delivery_id, deliveryId));
			expect(rows).toHaveLength(0);
		});

		it("no request left for any host but GitHub's API, and every token stayed inside its grant", () => {
			expect(strayRequests).toEqual([]);
			expect(fake.requests.filter((r) => r.status === 401 || r.status === 403)).toEqual([]);
		});
	});
});
