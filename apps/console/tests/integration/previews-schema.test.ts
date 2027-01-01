// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the preview table (GP-D2-04, #10693) and its row security, against real Postgres.
//
// Nothing writes previews yet (the executor is a later lane), so this file is what holds the schema to
// what lib/db/schema/previews.ts and its programmables.sql block say:
//   1. the catalog: RLS on, a SELECT policy and nothing else;
//   2. tenancy: a row's org is its project's whatever the writer says, and follows a project that
//      changes org; a row names its project's non-production environment, its project's cluster and
//      a pull request of its org whose repository id, number and fork flag it copies;
//   3. the constraints later lanes lean on: one live preview per (environment, repository, pull request)
//      and per namespace per cluster, the namespace a DNS label, the URL a bare host name, the cost a
//      reference and never an amount, the time to live inside the 7-day hard cap, a live preview with its
//      URL and head, each end reason only in its own final state;
//   4. history kept: what was opened is immutable, the URL and cost line are set once, a time-to-live
//      change says who made it, a finished preview is frozen, nothing is deleted directly, a deleted
//      cluster ends a live preview, a deleted environment takes its previews;
//   5. the app role: another org reads nothing, and the app role writes nothing.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import {
	gitInstallationRepos,
	gitInstallations,
	gitPullRequests,
	previews,
	projectCluster,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, refusalText } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_C = randomUUID();
const SHA = "a".repeat(40);
const DAY = 86_400_000;

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ name: z.string(), cmd: z.string() }));

const projectIds: string[] = [];
const installationIds: string[] = [];

interface Seeded {
	org: string;
	projectId: string;
	environmentId: string;
	clusterId: string;
	repoId: string;
	providerRepoId: string;
}

type PreviewInsert = typeof previews.$inferInsert;

/** Seeds a project of `org` with one staging environment, its cluster, and a GitHub App repository. */
async function seedProject(org: string): Promise<Seeded> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `it-prev-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	projectIds.push(p.id);
	const [e] = await db
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, name: "staging", stage: "staging", status: "DRAFT", is_default: true })
		.returning({ id: projectEnvironments.id });
	const [c] = await db
		.insert(projectCluster)
		.values({ project_id: p.id, org_id: org, environment_id: e.id, cluster_version: "1.34", cluster_name: "shop-staging" })
		.returning({ id: projectCluster.id });
	const [inst] = await db
		.insert(gitInstallations)
		.values({
			installation_id: `${Date.now()}${Math.floor(Math.random() * 1e6)}`,
			account_id: "1",
			account_login: "acme",
			account_type: "organization",
			repository_selection: "selected",
			org_id: org,
			installed_by: org,
			status: "active",
		})
		.returning({ id: gitInstallations.id });
	installationIds.push(inst.id);
	const providerRepoId = String(Math.floor(Math.random() * 1e9));
	const [repo] = await db
		.insert(gitInstallationRepos)
		.values({ git_installation_id: inst.id, provider_repo_id: providerRepoId, full_name: "acme/shop", default_branch: "main", private: true })
		.returning({ id: gitInstallationRepos.id });
	return { org, projectId: p.id, environmentId: e.id, clusterId: c.id, repoId: repo.id, providerRepoId };
}

/** Seeds pull request `number` on the seeded repository. */
async function seedPullRequest(target: Seeded, number: number, isFork = false): Promise<string> {
	const [pr] = await getServiceDb()
		.insert(gitPullRequests)
		.values({ repo_id: target.repoId, number, head_sha: SHA, base_ref: "main", state: "open", kind: "external", is_fork: isFork })
		.returning({ id: gitPullRequests.id });
	return pr.id;
}

/**
 * A requested preview of pull request `number`, opened by the git loop, its time to live left to the
 * database's default (the 7-day hard cap); `over` overrides.
 */
function preview(target: Seeded, pullRequestId: string, number: number, over: Partial<PreviewInsert> = {}): PreviewInsert {
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		cluster_id: target.clusterId,
		cluster_name: "shop-staging",
		namespace: `preview-${number}`,
		pull_request_id: pullRequestId,
		git_provider: "github",
		provider_repo_id: target.providerRepoId,
		repo_full_name: "acme/shop",
		pull_request_number: number,
		head_branch: `feature/${number}`,
		is_fork: false,
		actor_kind: "git",
		actor_id: target.org,
		via: "git",
		...over,
	};
}

/** The columns of a preview that came up at its URL. */
function live(over: Partial<PreviewInsert> = {}): Partial<PreviewInsert> {
	const t = new Date(Date.now() - 600_000);
	return {
		state: "live",
		head_sha: SHA,
		last_deployed_at: t,
		live_at: t,
		url_host: "pr-7.shop.preview.example.com",
		cost_line_ref: "ns:preview-7",
		...over,
	};
}

/** Seeds one preview through the service role. */
async function seed(row: PreviewInsert): Promise<{ id: string; org_id: string | null }> {
	const [r] = await getServiceDb().insert(previews).values(row).returning({ id: previews.id, org_id: previews.org_id });
	return r;
}

/** Updates one preview through the service role. */
async function update(id: string, set: Partial<PreviewInsert>): Promise<void> {
	await getServiceDb().update(previews).set(set).where(eq(previews.id, id));
}

describeIfDb("preview table and row security (GP-D2-04)", () => {
	let a: Seeded;
	let b: Seeded;
	let prA: string;
	let previewA: { id: string; org_id: string | null };

	beforeAll(async () => {
		a = await seedProject(ORG_A);
		b = await seedProject(ORG_B);
		prA = await seedPullRequest(a, 7);
		previewA = await seed(preview(a, prA, 7, live()));
	});

	afterAll(async () => {
		// Deleting the projects cascades environments, clusters and previews: the one path by which
		// preview history may go, and the case the delete guard's depth test exists for.
		if (projectIds.length > 0) await getServiceDb().delete(projects).where(inArray(projects.id, projectIds));
		if (installationIds.length > 0) await getServiceDb().delete(gitInstallations).where(inArray(gitInstallations.id, installationIds));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS on previews, with a read policy and nothing else", async () => {
		const db = getServiceDb();
		const rls = rlsRows.parse(
			await db.execute(sql`select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'public'::regnamespace and relname = 'previews'`),
		);
		expect(rls).toEqual([{ name: "previews", rls: true }]);
		const policies = policyRows.parse(
			await db.execute(sql`
				select p.polname as name, p.polcmd::text as cmd from pg_policy p
				  join pg_class c on c.oid = p.polrelid
				 where c.relnamespace = 'public'::regnamespace and c.relname = 'previews'
			`),
		);
		expect(policies.map((r) => `${r.name}:${r.cmd}`)).toEqual(["org_read:r"]);
	});

	// ── 2. Tenancy ─────────────────────────────────────────────────────────────────────────────

	it("derives the org from the project, over whatever the writer names", async () => {
		expect(previewA.org_id).toBe(ORG_A);
		const c = await seedProject(ORG_A);
		const pr = await seedPullRequest(c, 1);
		expect((await seed(preview(c, pr, 1, { org_id: ORG_B }))).org_id).toBe(ORG_A);
	});

	it("moves a project's previews when the project changes org", async () => {
		const c = await seedProject(ORG_C);
		const pr = await seedPullRequest(c, 1);
		const p = await seed(preview(c, pr, 1));
		await getServiceDb().update(projects).set({ org_id: ORG_B }).where(eq(projects.id, c.projectId));
		const [row] = await getServiceDb().select({ org_id: previews.org_id }).from(previews).where(eq(previews.id, p.id));
		expect(row.org_id).toBe(ORG_B);
	});

	it("refuses another project's environment, a production environment, and another project's cluster", async () => {
		const pr = await seedPullRequest(a, 11);
		expect(await refusalText(() => seed(preview(a, pr, 11, { environment_id: b.environmentId })))).toMatch(/is not a non-production environment/);
		const [prod] = await getServiceDb()
			.insert(projectEnvironments)
			.values({ project_id: a.projectId, user_id: ORG_A, name: "prod", stage: "production", status: "DRAFT", is_default: false })
			.returning({ id: projectEnvironments.id });
		expect(await refusalText(() => seed(preview(a, pr, 11, { environment_id: prod.id })))).toMatch(/is not a non-production environment/);
		expect(await refusalText(() => seed(preview(a, pr, 11, { cluster_id: b.clusterId })))).toMatch(/is not a cluster of project/);
		expect(await refusalText(() => seed(preview(a, pr, 11, { cluster_id: null })))).toMatch(/is not a cluster of project/);
	});

	it("refuses a pull request of another org, or one whose copied identity differs", async () => {
		const prB = await seedPullRequest(b, 12);
		expect(await refusalText(() => seed(preview(a, prB, 12, { provider_repo_id: b.providerRepoId })))).toMatch(/is not pull request #12/);
		const pr = await seedPullRequest(a, 13);
		expect(await refusalText(() => seed(preview(a, pr, 14)))).toMatch(/is not pull request #14/);
		expect(await refusalText(() => seed(preview(a, pr, 13, { provider_repo_id: "999" })))).toMatch(/is not pull request #13/);
		expect(await refusalText(() => seed(preview(a, pr, 13, { is_fork: true })))).toMatch(/is not pull request #13/);
		expect(await refusalText(() => seed(preview(a, pr, 13, { git_provider: "gitlab" })))).toMatch(/is not pull request #13/);
		expect(await refusalText(() => seed(preview(a, pr, 13, { pull_request_id: null })))).toMatch(/is not pull request #13/);
	});

	it("records a fork pull request as such", async () => {
		const pr = await seedPullRequest(a, 15, true);
		const p = await seed(preview(a, pr, 15, { is_fork: true }));
		const [row] = await getServiceDb().select({ is_fork: previews.is_fork }).from(previews).where(eq(previews.id, p.id));
		expect(row.is_fork).toBe(true);
	});

	// ── 3. Constraints ─────────────────────────────────────────────────────────────────────────

	it("holds one live preview per pull request and environment, and per namespace per cluster", async () => {
		const c = await seedProject(ORG_A);
		const pr = await seedPullRequest(c, 21);
		const first = await seed(preview(c, pr, 21));
		expect(await refusalText(() => seed(preview(c, pr, 21, { namespace: "preview-21b" })))).toMatch(/uq_previews_live_pull_request|uq_previews_live_environment_number/);
		const other = await seedPullRequest(c, 22);
		expect(await refusalText(() => seed(preview(c, other, 22, { namespace: "preview-21" })))).toMatch(/uq_previews_live_namespace/);
		// Once the first is torn down, the slot and the namespace are free again.
		await update(first.id, {
			state: "torn_down",
			end_reason: "pull_request_closed",
			ended_at: new Date(),
			teardown_actor_kind: "system",
			teardown_actor_id: "00000000-0000-0000-0000-000000000001",
			teardown_via: "git",
		});
		await seed(preview(c, pr, 21));
	});

	it("holds the namespace to a DNS label outside the reserved ones", async () => {
		const pr = await seedPullRequest(a, 31);
		for (const namespace of ["Preview-31", "preview_31", "-preview", "p".repeat(64), "kube-preview", "byo-31", "default"]) {
			expect(await refusalText(() => seed(preview(a, pr, 31, { namespace })))).toMatch(/previews_namespace/);
		}
	});

	it("holds the URL to a bare host name: no scheme, credentials, port, path, query or IP", async () => {
		const pr = await seedPullRequest(a, 32);
		for (const url_host of [
			"https://pr-32.example.com",
			"user:pass@pr-32.example.com",
			"pr-32.example.com:8443",
			"pr-32.example.com/path",
			"pr-32.example.com?token=x",
			"10.0.0.1",
			"localhost",
			"PR-32.example.com",
		]) {
			expect(await refusalText(() => seed(preview(a, pr, 32, live({ namespace: "preview-32", url_host }))))).toMatch(/previews_url_host/);
		}
	});

	it("keeps the cost as a reference, never an amount", async () => {
		const pr = await seedPullRequest(a, 33);
		for (const cost_line_ref of ["12.50", "12,50", "40", "https://cost.example.com/x?y=1", "ref with space"]) {
			expect(await refusalText(() => seed(preview(a, pr, 33, live({ namespace: "preview-33", cost_line_ref }))))).toMatch(/previews_cost_line_ref/);
		}
	});

	it("keeps the time to live inside the 7-day hard cap, which the database defaults to", async () => {
		const pr = await seedPullRequest(a, 34);
		const d = await seed(preview(a, pr, 34, { namespace: "preview-34d" }));
		const [row] = z
			.array(z.object({ ok: z.boolean() }))
			.parse(await getServiceDb().execute(sql`select (hard_expires_at = created_at + interval '7 days' and expires_at = hard_expires_at) as ok from previews where id = ${d.id}`));
		expect(row.ok).toBe(true);
		await update(d.id, {
			state: "torn_down",
			end_reason: "requested",
			ended_at: new Date(Date.now() + 1000),
			teardown_actor_kind: "person",
			teardown_actor_id: ORG_A,
			teardown_via: "console",
		});
		const late = new Date(Date.now() + 8 * DAY);
		expect(await refusalText(() => seed(preview(a, pr, 34, { expires_at: late, hard_expires_at: late })))).toMatch(/previews_hard_cap/);
		const cap = new Date(Date.now() + DAY);
		expect(await refusalText(() => seed(preview(a, pr, 34, { expires_at: new Date(Date.now() + 2 * DAY), hard_expires_at: cap })))).toMatch(
			/previews_expires_within_cap/,
		);
	});

	it("requires a live preview's URL and head, and each end reason in its own final state", async () => {
		const pr = await seedPullRequest(a, 35);
		expect(await refusalText(() => seed(preview(a, pr, 35, live({ url_host: null }))))).toMatch(/previews_up_states/);
		expect(await refusalText(() => seed(preview(a, pr, 35, { state: "asleep", ...live({ state: "asleep" }) })))).toMatch(/previews_asleep/);
		expect(
			await refusalText(() => seed(preview(a, pr, 35, { state: "refused", end_reason: "build_failed", end_detail: "x", ended_at: new Date() }))),
		).toMatch(/previews_end_reason_fits_state/);
		expect(await refusalText(() => seed(preview(a, pr, 35, { state: "refused", end_reason: "cap_reached", ended_at: new Date() })))).toMatch(
			/previews_end_detail_required/,
		);
		expect(await refusalText(() => seed(preview(a, pr, 35, { end_reason: "expired" })))).toMatch(/previews_end_reason_when_final|previews_end_reason_fits_state/);
		expect(
			await refusalText(() =>
				seed(preview(a, pr, 35, { state: "torn_down", end_reason: "expired", ended_at: new Date(Date.now() + 1000) })),
			),
		).toMatch(/previews_torn_down_by/);
		// A sixth preview is refused with its reason, and a refused row created nothing.
		await seed(preview(a, pr, 35, { state: "refused", end_reason: "cap_reached", end_detail: "This project allows 5 live previews.", ended_at: new Date() }));
		expect(
			await refusalText(() =>
				seed(preview(a, pr, 35, { state: "refused", end_reason: "cap_reached", end_detail: "x", ended_at: new Date(), url_host: "a.example.com" })),
			),
		).toMatch(/previews_refused_created_nothing/);
	});

	// ── 4. History kept ────────────────────────────────────────────────────────────────────────

	it("keeps what was opened, and the URL and cost line once set", async () => {
		const pr = await seedPullRequest(a, 41);
		const p = await seed(preview(a, pr, 41, live({ namespace: "preview-41", url_host: "pr-41.example.com", cost_line_ref: "ns:preview-41" })));
		expect(await refusalText(() => update(p.id, { namespace: "preview-41b" }))).toMatch(/keeps what was opened/);
		expect(await refusalText(() => update(p.id, { hard_expires_at: new Date(Date.now() + DAY) }))).toMatch(/keeps what was opened/);
		expect(await refusalText(() => update(p.id, { actor_id: ORG_B }))).toMatch(/keeps what was opened/);
		expect(await refusalText(() => update(p.id, { url_host: "other.example.com" }))).toMatch(/keeps its URL/);
		expect(await refusalText(() => update(p.id, { cost_line_ref: "ns:other" }))).toMatch(/keeps its URL/);
		expect(await refusalText(() => update(p.id, { cluster_id: b.clusterId }))).toMatch(/cannot move/);
		// A new head deploys: the row moves, it is not replaced.
		await update(p.id, { head_sha: "b".repeat(40), last_deployed_at: new Date() });
	});

	it("records who changed the time to live", async () => {
		const pr = await seedPullRequest(a, 42);
		const p = await seed(preview(a, pr, 42, { expires_at: new Date(Date.now() + DAY) }));
		expect(await refusalText(() => update(p.id, { expires_at: new Date(Date.now() + 2 * DAY) }))).toMatch(/records who changed its time to live/);
		await update(p.id, {
			expires_at: new Date(Date.now() + 2 * DAY),
			ttl_extended_at: new Date(),
			ttl_extended_actor_kind: "person",
			ttl_extended_actor_id: ORG_A,
			ttl_extended_via: "console",
		});
		expect(await refusalText(() => update(p.id, { expires_at: new Date(Date.now() + 8 * DAY), ttl_extended_at: new Date(Date.now() + 1000) }))).toMatch(
			/previews_expires_within_cap/,
		);
	});

	it("freezes a finished preview and refuses a direct delete", async () => {
		const pr = await seedPullRequest(a, 43);
		const p = await seed(preview(a, pr, 43, live({ namespace: "preview-43", url_host: "pr-43.example.com", cost_line_ref: "ns:preview-43" })));
		await update(p.id, {
			state: "torn_down",
			end_reason: "expired",
			ended_at: new Date(),
			teardown_actor_kind: "system",
			teardown_actor_id: "00000000-0000-0000-0000-000000000001",
			teardown_via: "schedule",
		});
		expect(await refusalText(() => update(p.id, { state: "live", end_reason: null, ended_at: null }))).toMatch(/is finished/);
		expect(await refusalText(() => update(p.id, { head_sha: "c".repeat(40) }))).toMatch(/is finished/);
		expect(await refusalText(() => getServiceDb().delete(previews).where(eq(previews.id, p.id)))).toMatch(/history is kept/);
	});

	it("ends a live preview when its cluster is deleted, keeping the copied identity", async () => {
		const c = await seedProject(ORG_A);
		const pr = await seedPullRequest(c, 44);
		const p = await seed(preview(c, pr, 44, live({ namespace: "preview-44", url_host: "pr-44.example.com", cost_line_ref: "ns:preview-44" })));
		await getServiceDb().delete(projectCluster).where(eq(projectCluster.id, c.clusterId));
		const [row] = await getServiceDb()
			.select({
				cluster_id: previews.cluster_id,
				cluster_name: previews.cluster_name,
				state: previews.state,
				end_reason: previews.end_reason,
				teardown_actor_kind: previews.teardown_actor_kind,
			})
			.from(previews)
			.where(eq(previews.id, p.id));
		expect(row).toEqual({ cluster_id: null, cluster_name: "shop-staging", state: "torn_down", end_reason: "cluster_removed", teardown_actor_kind: "system" });
	});

	it("keeps the copied pull request identity when the pull request row goes", async () => {
		const c = await seedProject(ORG_A);
		const pr = await seedPullRequest(c, 45);
		const p = await seed(preview(c, pr, 45));
		await getServiceDb().delete(gitPullRequests).where(eq(gitPullRequests.id, pr));
		const [row] = await getServiceDb()
			.select({ pull_request_id: previews.pull_request_id, number: previews.pull_request_number, repo: previews.repo_full_name, state: previews.state })
			.from(previews)
			.where(eq(previews.id, p.id));
		expect(row).toEqual({ pull_request_id: null, number: 45, repo: "acme/shop", state: "requested" });
	});

	it("takes the previews with their environment", async () => {
		const c = await seedProject(ORG_A);
		const pr = await seedPullRequest(c, 46);
		const p = await seed(preview(c, pr, 46));
		await getServiceDb().delete(projectEnvironments).where(eq(projectEnvironments.id, c.environmentId));
		expect(await getServiceDb().select({ id: previews.id }).from(previews).where(eq(previews.id, p.id))).toEqual([]);
	});

	// ── 5. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("shows a preview to its own org and to no other", async () => {
		const own = await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.select({ id: previews.id }).from(previews).where(eq(previews.id, previewA.id)));
		expect(own).toHaveLength(1);
		const other = await withScope({ ownerId: ORG_B, orgId: ORG_B }, (tx) => tx.select({ id: previews.id }).from(previews).where(eq(previews.id, previewA.id)));
		expect(other).toEqual([]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no write on previews", async () => {
		const pr = await seedPullRequest(a, 51);
		for (const statement of [
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.insert(previews).values(preview(a, pr, 51))),
			() =>
				withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
					tx.update(previews).set({ cost_line_ref: "ns:x" }).where(eq(previews.id, previewA.id)),
				),
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.delete(previews).where(eq(previews.id, previewA.id))),
		]) {
			let text = "";
			try {
				await statement();
			} catch (err) {
				text = errorText(err);
			}
			expect(text).toMatch(/permission denied/);
		}
	});
});
