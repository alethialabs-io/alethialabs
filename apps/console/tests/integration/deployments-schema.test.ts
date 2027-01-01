// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the deployment tables (DD-D4, #10690) and their row security, against real Postgres.
//
// Nothing writes these tables yet (the ingest is a later lane), so this file is what holds the
// schema to what lib/db/schema/deployments.ts and its programmables.sql block say:
//   1. the catalog — RLS enabled on all three; a SELECT policy on each and an INSERT policy on events
//      only; no UPDATE or DELETE policy anywhere;
//   2. tenancy as behaviour — each row's org is its parent's whatever the writer says, follows a
//      project that changes org, and a deployment cannot name another project's environment or
//      another environment's service;
//   3. the constraints later lanes lean on — the contract's vocabularies, one live unit per service
//      per environment, a revision is a commit, a running revision or an event's revision is the unit's own;
//   4. the app role — another org reads nothing, deployments and revisions are read-only, and an
//      event can be appended in the caller's own org only, never edited.
//
// The app-role cases need a distinct `alethia_app` connection (ALETHIA_APP_DATABASE_URL): the
// migration role is BYPASSRLS, so an isolation assertion run through it passes by construction.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import {
	deploymentEvents,
	deploymentRevisions,
	deployments,
	projectEnvironments,
	projectServices,
	projects,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, errorText, describeIfDb, refusalText } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_C = randomUUID();
const SHA = "b".repeat(40);
const TABLES = ["deployments", "deployment_revisions", "deployment_events"];

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ tbl: z.string(), name: z.string(), cmd: z.string() }));

const projectIds: string[] = [];

interface Seeded {
	projectId: string;
	environmentId: string;
	serviceId: string;
}

/** Seeds a project of `org` with one default environment and one service in it. */
async function seedProject(org: string): Promise<Seeded> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `it-deploy-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	projectIds.push(p.id);
	const [e] = await db
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, name: "prod", status: "DRAFT", is_default: true })
		.returning({ id: projectEnvironments.id });
	const [s] = await db
		.insert(projectServices)
		.values({ project_id: p.id, environment_id: e.id, name: "api", source: { kind: "image", image: "nginx:1.27" } })
		.returning({ id: projectServices.id });
	return { projectId: p.id, environmentId: e.id, serviceId: s.id };
}

/** The columns every seeded deployment shares; `over` overrides any of them. */
function unit(target: Seeded, over: Partial<typeof deployments.$inferInsert> = {}): typeof deployments.$inferInsert {
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		service_id: target.serviceId,
		kind: "service",
		name: "api",
		engine: "engine-one",
		engine_namespace: "delivery",
		engine_name: `api-${randomUUID().slice(0, 8)}`,
		source_repo_url: "https://git.example.com/acme/deploy.git",
		source_path: "services/api",
		target_revision: "main",
		destination_namespace: "api",
		auto_sync: true,
		self_heal: true,
		prune: true,
		...over,
	};
}

/** Seeds one deployment through the service role and returns its id and derived org. */
async function seedDeployment(row: typeof deployments.$inferInsert): Promise<{ id: string; org_id: string | null }> {
	const [d] = await getServiceDb()
		.insert(deployments)
		.values(row)
		.returning({ id: deployments.id, org_id: deployments.org_id });
	return d;
}

/** Seeds one revision of `deploymentId`. */
async function seedRevision(deploymentId: string, historyId: string): Promise<{ id: string; org_id: string | null }> {
	const [r] = await getServiceDb()
		.insert(deploymentRevisions)
		.values({
			deployment_id: deploymentId,
			engine_history_id: historyId,
			commit: SHA,
			source_repo_url: "https://git.example.com/acme/deploy.git",
			source_path: "services/api",
			target_revision: "main",
			deployed_at: new Date(),
			automated: false,
			actor_kind: "agent",
			actor_id: ORG_A,
			via: "mcp",
			client: "An agent client",
			command_id: `cmd-${historyId}`,
			commit_title: "Bump the api image",
			commit_author_name: "A. Author",
		})
		.returning({ id: deploymentRevisions.id, org_id: deploymentRevisions.org_id });
	return r;
}

describeIfDb("deployment tables and row security (DD-D4)", () => {
	let a: Seeded;
	let b: Seeded;
	let deploymentA: { id: string; org_id: string | null };

	beforeAll(async () => {
		a = await seedProject(ORG_A);
		b = await seedProject(ORG_B);
		deploymentA = await seedDeployment(unit(a));
	});

	afterAll(async () => {
		// Deleting the projects cascades environments, services and deployments in one statement: this
		// is also the case the bind trigger's SET NULL exemption exists for.
		if (projectIds.length > 0) await getServiceDb().delete(projects).where(inArray(projects.id, projectIds));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS on all three tables", async () => {
		const rows = rlsRows.parse(
			await getServiceDb().execute(sql`
				select relname as name, relrowsecurity as rls from pg_class
				 where relnamespace = 'public'::regnamespace
				   and relname in (${sql.join(TABLES.map((t) => sql`${t}`), sql`, `)})
			`),
		);
		expect(rows.map((r) => r.name).sort()).toEqual([...TABLES].sort());
		expect(rows.filter((r) => !r.rls).map((r) => r.name)).toEqual([]);
	});

	it("reads on all three, appends on events only, and edits nowhere", async () => {
		const rows = policyRows.parse(
			await getServiceDb().execute(sql`
				select c.relname as tbl, p.polname as name, p.polcmd::text as cmd from pg_policy p
				  join pg_class c on c.oid = p.polrelid
				 where c.relnamespace = 'public'::regnamespace
				   and c.relname in (${sql.join(TABLES.map((t) => sql`${t}`), sql`, `)})
			`),
		);
		const byTable = (t: string) => rows.filter((r) => r.tbl === t).map((r) => `${r.name}:${r.cmd}`).sort();
		expect(byTable("deployments")).toEqual(["org_read:r"]);
		expect(byTable("deployment_revisions")).toEqual(["org_read:r"]);
		expect(byTable("deployment_events")).toEqual(["org_insert:a", "org_read:r"]);
	});

	// ── 2. Tenancy as behaviour ────────────────────────────────────────────────────────────────

	it("derives each row's org from its parent, over whatever the writer names", async () => {
		expect(deploymentA.org_id).toBe(ORG_A);
		const named = await seedDeployment(unit(a, { org_id: ORG_B, kind: "add_on", name: "cert-manager", service_id: null }));
		expect(named.org_id).toBe(ORG_A);
		const rev = await seedRevision(deploymentA.id, "1");
		expect(rev.org_id).toBe(ORG_A);
		const [ev] = await getServiceDb()
			.insert(deploymentEvents)
			.values({ deployment_id: deploymentA.id, org_id: ORG_B, kind: "observed", occurred_at: new Date() })
			.returning({ org_id: deploymentEvents.org_id });
		expect(ev.org_id).toBe(ORG_A);
	});

	it("moves a project's deployments, revisions and events when the project changes org", async () => {
		const c = await seedProject(ORG_C);
		const d = await seedDeployment(unit(c));
		await seedRevision(d.id, "1");
		await getServiceDb().insert(deploymentEvents).values({ deployment_id: d.id, kind: "observed", occurred_at: new Date() });
		await getServiceDb().update(projects).set({ org_id: ORG_B }).where(eq(projects.id, c.projectId));
		const orgs = z.array(z.object({ org_id: z.string() })).parse(
			await getServiceDb().execute(sql`
				select org_id from deployments where id = ${d.id}
				union all select org_id from deployment_revisions where deployment_id = ${d.id}
				union all select org_id from deployment_events where deployment_id = ${d.id}
			`),
		);
		expect(orgs.map((o) => o.org_id)).toEqual([ORG_B, ORG_B, ORG_B]);
	});

	it("refuses a deployment naming another project's environment, or another environment's service", async () => {
		expect(await refusalText(() => seedDeployment(unit(a, { environment_id: b.environmentId, service_id: null, name: "x" })))).toMatch(
			/deployments: environment .* is not an environment of project/,
		);
		expect(await refusalText(() => seedDeployment(unit(a, { service_id: b.serviceId, name: "y" })))).toMatch(
			/deployments: service .* is not a service of environment/,
		);
	});

	it("keeps a unit and its history when its service is deleted", async () => {
		const c = await seedProject(ORG_A);
		const d = await seedDeployment(unit(c));
		await getServiceDb().delete(projectServices).where(eq(projectServices.id, c.serviceId));
		const [row] = await getServiceDb().select({ service_id: deployments.service_id }).from(deployments).where(eq(deployments.id, d.id));
		expect(row.service_id).toBeNull();
	});

	// ── 3. Constraints ─────────────────────────────────────────────────────────────────────────

	it("refuses a word outside the contract's vocabularies, and an engine's own spelling", async () => {
		// Raw SQL, because the typed insert would not let these values be written at all.
		const db = getServiceDb();
		expect(await refusalText(() => db.execute(sql`update deployments set sync = 'Synced' where id = ${deploymentA.id}`))).toMatch(
			/deployments_sync/,
		);
		expect(await refusalText(() => db.execute(sql`update deployments set health = 'Healthy' where id = ${deploymentA.id}`))).toMatch(
			/deployments_health/,
		);
		expect(await refusalText(() => seedDeployment(unit(a, { name: "z3", engine: "Some Engine" })))).toMatch(/deployments_engine_name/);
		expect(
			await refusalText(() =>
				db.execute(sql`insert into deployment_events (deployment_id, kind, occurred_at) values (${deploymentA.id}, 'SyncStatus', now())`),
			),
		).toMatch(/deployment_events_kind/);
	});

	it("accepts any engine name as data: a second engine needs no migration", async () => {
		const d = await seedDeployment(unit(a, { kind: "external", name: "ext", service_id: null, engine: "another-engine" }));
		expect(d.id).toBeTruthy();
	});

	it("holds one live unit per service per environment, and frees it once removed", async () => {
		const c = await seedProject(ORG_A);
		const first = await seedDeployment(unit(c));
		expect(await refusalText(() => seedDeployment(unit(c)))).toMatch(/uq_deployments_live_unit/);
		await getServiceDb().update(deployments).set({ removed_at: new Date() }).where(eq(deployments.id, first.id));
		expect((await seedDeployment(unit(c))).id).toBeTruthy();
	});

	it("refuses a branch name or a short SHA where a commit is expected", async () => {
		const base = {
			deployment_id: deploymentA.id,
			source_repo_url: "https://git.example.com/acme/deploy.git",
			source_path: "services/api",
			target_revision: "main",
			deployed_at: new Date(),
			automated: true,
		};
		for (const commit of ["main", "abc1234"]) {
			const text = await refusalText(() =>
				getServiceDb().insert(deploymentRevisions).values({ ...base, engine_history_id: `bad-${commit}`, commit }),
			);
			expect(text).toMatch(/deployment_revisions_commit/);
		}
	});

	it("refuses an https repository URL carrying a credential, and accepts ssh", async () => {
		expect(
			await refusalText(() => seedDeployment(unit(a, { name: "cred", source_repo_url: "https://ghp_x@git.example.com/acme/deploy.git" }))),
		).toMatch(/deployments_source_repo_url_no_userinfo/);
		const ssh = await seedDeployment(unit(a, { kind: "external", service_id: null, name: "ssh", source_repo_url: "git@git.example.com:acme/deploy.git" }));
		expect(ssh.id).toBeTruthy();
	});

	it("refuses an actor kind without its person, and the system kind with a person's id", async () => {
		const base = { deployment_id: deploymentA.id, kind: "restarted" as const, occurred_at: new Date() };
		expect(await refusalText(() => getServiceDb().insert(deploymentEvents).values({ ...base, actor_kind: "person" }))).toMatch(
			/deployment_events_actor_pair/,
		);
		expect(
			await refusalText(() => getServiceDb().insert(deploymentEvents).values({ ...base, actor_kind: "system", actor_id: ORG_A })),
		).toMatch(/deployment_events_actor_kind_id/);
	});

	it("runs only one of the unit's own revisions", async () => {
		const own = await seedRevision(deploymentA.id, "2");
		await getServiceDb().update(deployments).set({ running_revision_id: own.id }).where(eq(deployments.id, deploymentA.id));
		const c = await seedProject(ORG_A);
		const other = await seedDeployment(unit(c));
		const foreign = await seedRevision(other.id, "1");
		expect(
			await refusalText(() =>
				getServiceDb().update(deployments).set({ running_revision_id: foreign.id }).where(eq(deployments.id, deploymentA.id)),
			),
		).toMatch(/deployments: revision .* is not a revision of deployment/);
	});

	it("refuses an event about another unit's revision", async () => {
		const c = await seedProject(ORG_A);
		const other = await seedDeployment(unit(c));
		const foreign = await seedRevision(other.id, "9");
		expect(
			await refusalText(() =>
				getServiceDb().insert(deploymentEvents).values({ deployment_id: deploymentA.id, kind: "rolled_back", occurred_at: new Date(), revision_id: foreign.id }),
			),
		).toMatch(/deployment_events: revision .* is not a revision of deployment/);
	});

	// ── 4. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("shows a deployment and its history to its own org and to no other", async () => {
		const own = await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
			tx.select({ id: deployments.id }).from(deployments).where(eq(deployments.id, deploymentA.id)),
		);
		expect(own).toHaveLength(1);
		const other = await withScope({ ownerId: ORG_B, orgId: ORG_B }, async (tx) => [
			...(await tx.select({ id: deployments.id }).from(deployments).where(eq(deployments.id, deploymentA.id))),
			...(await tx.select({ id: deploymentRevisions.id }).from(deploymentRevisions).where(eq(deploymentRevisions.deployment_id, deploymentA.id))),
			...(await tx.select({ id: deploymentEvents.deployment_id }).from(deploymentEvents).where(eq(deploymentEvents.deployment_id, deploymentA.id))),
		]);
		expect(other).toEqual([]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no write on deployments or revisions", async () => {
		for (const statement of [
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.insert(deployments).values(unit(a, { name: "app-write" }))),
			() =>
				withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
					tx.update(deployments).set({ health: "healthy" }).where(eq(deployments.id, deploymentA.id)),
				),
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.delete(deploymentRevisions).where(eq(deploymentRevisions.deployment_id, deploymentA.id))),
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

	it.skipIf(!APP_ROLE_DISTINCT)("lets the app role append an event in its own org only, and never edit one", async () => {
		const [ok] = await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
			tx
				.insert(deploymentEvents)
				.values({ deployment_id: deploymentA.id, kind: "restarted", action: "restart", occurred_at: new Date(), actor_kind: "person", actor_id: ORG_A, via: "console" })
				.returning({ id: deploymentEvents.id, org_id: deploymentEvents.org_id }),
		);
		expect(ok.org_id).toBe(ORG_A);
		const cross = await refusalText(() =>
			withScope({ ownerId: ORG_B, orgId: ORG_B }, (tx) =>
				tx.insert(deploymentEvents).values({ deployment_id: deploymentA.id, kind: "restarted", occurred_at: new Date() }),
			),
		);
		expect(cross).toMatch(/row-level security/);
		const edit = await refusalText(() =>
			withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
				tx.update(deploymentEvents).set({ detail: "rewritten" }).where(eq(deploymentEvents.id, ok.id)),
			),
		);
		expect(edit).toMatch(/permission denied/);
	});
});
