// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the git wave's one migration (GIT-S1, spec git-app-pr-loop.md §4.8) and its row
// security, against real Postgres.
//
// Nothing reads or writes these tables yet, so this file is what holds the seam to what it says:
//   1. the catalog — RLS ENABLEd on every table below, `owner_all` on the org-bounded ones and NO
//      policy on the service-role ones;
//   2. tenancy as BEHAVIOUR — a child row's org is its parent's whatever the writer says, an
//      installation cannot move org, a plan cannot name another org's environment, a proposal cannot
//      attach to another org's project;
//   3. the constraints a later lane leans on — one installation per App, one open proposal per
//      project, a git-managed project names its file, a commit column holds a commit;
//   4. the app role — another org reads nothing, and the App registrations and started App setups
//      are not readable at all.
//
// The app-role cases need a distinct `alethia_app` connection (ALETHIA_APP_DATABASE_URL): the
// migration role is BYPASSRLS, so an isolation assertion run through it passes by construction.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import {
	designProposals,
	gitAppRegistrationStates,
	gitAppRegistrations,
	gitInstallationRepos,
	gitInstallations,
	gitInstallRequests,
	gitPrPlans,
	gitPullRequests,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, refusalText } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const SHA = "a".repeat(40);

const ORG_BOUNDED = [
	"design_proposals",
	"git_installations",
	"git_installation_repos",
	"git_pull_requests",
	"git_pr_plans",
	"git_install_requests",
];
const SERVICE_ONLY = ["git_app_registrations", "git_webhook_deliveries", "git_app_registration_states"];

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ tbl: z.string(), name: z.string() }));

const installationIds: string[] = [];
const projectIds: string[] = [];

/** Seeds a project of `org` with one default environment; returns both ids. */
async function seedProject(org: string): Promise<{ projectId: string; environmentId: string }> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `it-git-s1-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	projectIds.push(p.id);
	const [e] = await db
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, name: "prod", status: "DRAFT", is_default: true })
		.returning({ id: projectEnvironments.id });
	return { projectId: p.id, environmentId: e.id };
}

/** Seeds an active installation of the hosted App (no registration row) bound to `org`. */
async function seedInstallation(org: string, installationId = `${Date.now()}${Math.floor(Math.random() * 1e6)}`): Promise<string> {
	const [row] = await getServiceDb()
		.insert(gitInstallations)
		.values({
			installation_id: installationId,
			account_id: "1",
			account_login: "acme",
			account_type: "organization",
			repository_selection: "selected",
			org_id: org,
			installed_by: org,
			status: "active",
		})
		.returning({ id: gitInstallations.id });
	installationIds.push(row.id);
	return row.id;
}

/** Seeds a repository of installation `inst`, letting the database derive its org. */
async function seedRepo(inst: string): Promise<{ id: string; org_id: string | null }> {
	const [row] = await getServiceDb()
		.insert(gitInstallationRepos)
		.values({ git_installation_id: inst, provider_repo_id: randomUUID(), full_name: "acme/shop", default_branch: "main", private: true })
		.returning({ id: gitInstallationRepos.id, org_id: gitInstallationRepos.org_id });
	return row;
}

/** Seeds an open pull request on repository `repo`. */
async function seedPullRequest(repo: string, number = 1): Promise<{ id: string; org_id: string | null }> {
	const [row] = await getServiceDb()
		.insert(gitPullRequests)
		.values({ repo_id: repo, number, head_sha: SHA, base_ref: "main", state: "open", kind: "external", is_fork: false })
		.returning({ id: gitPullRequests.id, org_id: gitPullRequests.org_id });
	return row;
}

describeIfDb("git wave schema and row security (GIT-S1)", () => {
	let installationA: string;
	let repoA: { id: string; org_id: string | null };
	let projectA: { projectId: string; environmentId: string };
	let projectB: { projectId: string; environmentId: string };

	beforeAll(async () => {
		installationA = await seedInstallation(ORG_A);
		repoA = await seedRepo(installationA);
		projectA = await seedProject(ORG_A);
		projectB = await seedProject(ORG_B);
	});

	afterAll(async () => {
		const db = getServiceDb();
		if (projectIds.length > 0) await db.delete(projects).where(inArray(projects.id, projectIds));
		if (installationIds.length > 0) await db.delete(gitInstallations).where(inArray(gitInstallations.id, installationIds));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS on every table of the wave", async () => {
		const rows = rlsRows.parse(
			await getServiceDb().execute(sql`
				select relname as name, relrowsecurity as rls from pg_class
				 where relnamespace = 'public'::regnamespace
				   and relname in (${sql.join([...ORG_BOUNDED, ...SERVICE_ONLY].map((t) => sql`${t}`), sql`, `)})
			`),
		);
		expect(rows.map((r) => r.name).sort()).toEqual([...ORG_BOUNDED, ...SERVICE_ONLY].sort());
		expect(rows.filter((r) => !r.rls).map((r) => r.name)).toEqual([]);
	});

	it("gives the org-bounded tables owner_all and the service-role tables no policy at all", async () => {
		const rows = policyRows.parse(
			await getServiceDb().execute(sql`
				select c.relname as tbl, p.polname as name from pg_policy p join pg_class c on c.oid = p.polrelid
				 where c.relnamespace = 'public'::regnamespace
				   and c.relname in (${sql.join([...ORG_BOUNDED, ...SERVICE_ONLY].map((t) => sql`${t}`), sql`, `)})
			`),
		);
		expect(rows.filter((r) => SERVICE_ONLY.includes(r.tbl))).toEqual([]);
		expect(ORG_BOUNDED.map((t) => [t, rows.filter((r) => r.tbl === t).map((r) => r.name)])).toEqual(
			ORG_BOUNDED.map((t) => [t, ["owner_all"]]),
		);
	});

	// ── 2. Tenancy as behaviour ────────────────────────────────────────────────────────────────

	it("derives a repository's org from its installation, and overwrites an org the writer names", async () => {
		expect(repoA.org_id).toBe(ORG_A);
		const [named] = await getServiceDb()
			.insert(gitInstallationRepos)
			.values({ git_installation_id: installationA, org_id: ORG_B, provider_repo_id: randomUUID(), full_name: "acme/web", default_branch: "main", private: false })
			.returning({ org_id: gitInstallationRepos.org_id });
		expect(named.org_id).toBe(ORG_A);
	});

	it("derives a pull request's org from its repository, and a plan's from its pull request", async () => {
		const pr = await seedPullRequest(repoA.id, 10);
		expect(pr.org_id).toBe(ORG_A);
		const [plan] = await getServiceDb()
			.insert(gitPrPlans)
			.values({ pull_request_id: pr.id, environment_id: projectA.environmentId, head_sha: SHA, file_blob_sha: "b1", status: "queued" })
			.returning({ org_id: gitPrPlans.org_id });
		expect(plan.org_id).toBe(ORG_A);
	});

	it("refuses to move an installation to another org", async () => {
		const text = await refusalText(() =>
			getServiceDb().update(gitInstallations).set({ org_id: ORG_B }).where(eq(gitInstallations.id, installationA)),
		);
		expect(text).toMatch(/is bound to org .* and cannot move/);
	});

	it("refuses a plan of an environment in another org", async () => {
		const pr = await seedPullRequest(repoA.id, 11);
		const text = await refusalText(() =>
			getServiceDb()
				.insert(gitPrPlans)
				.values({ pull_request_id: pr.id, environment_id: projectB.environmentId, head_sha: SHA, file_blob_sha: "b1", status: "queued" }),
		);
		expect(text).toMatch(/is not in the org of pull request/);
	});

	it("refuses a proposal attached to a project of another org", async () => {
		const text = await refusalText(() =>
			getServiceDb()
				.insert(designProposals)
				.values({ org_id: ORG_A, project_id: projectB.projectId, origin: "scan", status: "scanning", created_by: ORG_A }),
		);
		expect(text).toMatch(/design_proposals: project .* is not in org/);
	});

	// ── 3. Constraints ─────────────────────────────────────────────────────────────────────────

	it("binds one installation of the hosted App to one org", async () => {
		const id = `dup-${randomUUID()}`;
		await seedInstallation(ORG_A, id);
		const text = await refusalText(() => seedInstallation(ORG_B, id));
		expect(text).toMatch(/uq_git_installations_app_installation/);
	});

	it("holds one pending install request per org and App, and any number of resolved ones", async () => {
		const db = getServiceDb();
		const base = { org_id: ORG_B, requested_by: ORG_B, expires_at: new Date(Date.now() + 86_400_000) };
		const resolved = { resolved_at: new Date(), resolution: "superseded" as const };
		await db.insert(gitInstallRequests).values({ ...base, ...resolved });
		await db.insert(gitInstallRequests).values({ ...base, ...resolved });
		await db.insert(gitInstallRequests).values(base);
		const text = await refusalText(() => db.insert(gitInstallRequests).values(base));
		expect(text).toMatch(/uq_git_install_requests_open/);
		const shape = await refusalText(() => db.insert(gitInstallRequests).values({ ...base, resolved_at: new Date() }));
		expect(shape).toMatch(/git_install_requests_resolved_shape/);
		await db.delete(gitInstallRequests).where(eq(gitInstallRequests.org_id, ORG_B));
	});

	it("holds one open proposal per project, and any number of closed ones", async () => {
		const db = getServiceDb();
		const base = { org_id: ORG_A, project_id: projectA.projectId, origin: "scan" as const, created_by: ORG_A };
		await db.insert(designProposals).values({ ...base, status: "closed" });
		await db.insert(designProposals).values({ ...base, status: "closed" });
		await db.insert(designProposals).values({ ...base, status: "scanning" });
		const text = await refusalText(() => db.insert(designProposals).values({ ...base, status: "scanning" }));
		expect(text).toMatch(/uq_design_proposals_open_per_project/);
	});

	it("refuses a ready proposal with no changeset and a failed one with no reason", async () => {
		const db = getServiceDb();
		const base = { org_id: ORG_A, origin: "scan" as const, created_by: ORG_A };
		expect(await refusalText(() => db.insert(designProposals).values({ ...base, status: "ready" }))).toMatch(
			/design_proposals_ready_has_changeset/,
		);
		expect(await refusalText(() => db.insert(designProposals).values({ ...base, status: "failed" }))).toMatch(
			/design_proposals_failed_has_failure/,
		);
	});

	it("refuses a git-managed project that names no design file, and accepts one that does", async () => {
		const db = getServiceDb();
		const text = await refusalText(() =>
			db.update(projects).set({ management_mode: "git" }).where(eq(projects.id, projectA.projectId)),
		);
		expect(text).toMatch(/projects_git_mode_names_its_file/);
		await db
			.update(projects)
			.set({ management_mode: "git", design_repo_id: repoA.id, design_branch: "main", design_path: "alethia.yaml" })
			.where(eq(projects.id, projectA.projectId));
		await db.update(projects).set({ management_mode: "ui" }).where(eq(projects.id, projectA.projectId));
	});

	it("refuses a branch name where a commit is expected", async () => {
		const text = await refusalText(() =>
			getServiceDb().insert(gitPullRequests).values({
				repo_id: repoA.id,
				number: 12,
				head_sha: "main",
				base_ref: "main",
				state: "open",
				kind: "external",
				is_fork: false,
			}),
		);
		expect(text).toMatch(/git_pull_requests_head_sha_commit/);
	});

	// ── 4. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("shows an installation to its own org and to no other", async () => {
		const own = await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
			tx.select({ id: gitInstallations.id }).from(gitInstallations).where(eq(gitInstallations.id, installationA)),
		);
		expect(own).toHaveLength(1);
		const other = await withScope({ ownerId: ORG_B, orgId: ORG_B }, (tx) =>
			tx.select({ id: gitInstallationRepos.id }).from(gitInstallationRepos).where(eq(gitInstallationRepos.id, repoA.id)),
		);
		expect(other).toEqual([]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no access to App registrations at all", async () => {
		let text = "";
		try {
			await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.select({ id: gitAppRegistrations.id }).from(gitAppRegistrations));
		} catch (err) {
			text = errorText(err);
		}
		expect(text).toMatch(/permission denied/);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no access to started App setups at all", async () => {
		let text = "";
		try {
			await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
				tx.select({ id: gitAppRegistrationStates.id }).from(gitAppRegistrationStates),
			);
		} catch (err) {
			text = errorText(err);
		}
		expect(text).toMatch(/permission denied/);
	});
});
