// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the cluster upgrade tables (GP-D7-06, #10691) and their row security, against real
// Postgres.
//
// Nothing writes these tables yet (the executor is a later lane), so this file is what holds the
// schema to what lib/db/schema/upgrades.ts and its programmables.sql block say:
//   1. the catalog: RLS on both tables, a SELECT policy each and nothing else;
//   2. tenancy: each row's org is its parent's whatever the writer says and follows a project that
//      changes org; a run names its project's environment and that environment's cluster;
//   3. the constraints later lanes lean on: the read-back vocabularies, one live run per cluster, the
//      approval before a start, a receipt on success, findings as well-formed references;
//   4. history kept: what was asked is immutable, a finished run is frozen (except succeeded →
//      rolled_back), nothing is deleted directly, a deleted cluster leaves its history readable and
//      ends a live run, a retry is a new attempt after a failed one;
//   5. the app role: another org reads nothing, and the app role writes nothing.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import {
	clusterUpgradeRuns,
	clusterUpgradeStages,
	projectCluster,
	projectEnvironments,
	projects,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, refusalText } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_C = randomUUID();
const DIGEST = "c".repeat(64);
const TABLES = ["cluster_upgrade_runs", "cluster_upgrade_stages"];

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ tbl: z.string(), name: z.string(), cmd: z.string() }));

const projectIds: string[] = [];

interface Seeded {
	projectId: string;
	environmentId: string;
	clusterId: string;
}

type RunInsert = typeof clusterUpgradeRuns.$inferInsert;
type StageInsert = typeof clusterUpgradeStages.$inferInsert;

/** Seeds a project of `org` with one environment and that environment's cluster. */
async function seedProject(org: string): Promise<Seeded> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `it-upg-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
		.returning({ id: projects.id });
	projectIds.push(p.id);
	const [e] = await db
		.insert(projectEnvironments)
		.values({ project_id: p.id, user_id: org, name: "prod", status: "DRAFT", is_default: true })
		.returning({ id: projectEnvironments.id });
	const [c] = await db
		.insert(projectCluster)
		.values({ project_id: p.id, org_id: org, environment_id: e.id, cluster_version: "1.34" })
		.returning({ id: projectCluster.id });
	return { projectId: p.id, environmentId: e.id, clusterId: c.id };
}

/** A run asked for by a person through the console, waiting on its pre-flight; `over` overrides. */
function run(target: Seeded, over: Partial<RunInsert> = {}): RunInsert {
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		cluster_id: target.clusterId,
		provider: "aws",
		cluster_name: "payments-prod",
		kind: "minor",
		from_version: "1.34",
		from_version_method: "eks-api",
		from_version_read_at: new Date(),
		from_drift: "none",
		to_version: "1.35",
		to_version_source: "provider_api",
		to_version_support_end: "2028-01-31",
		actor_kind: "person",
		actor_id: ORG_A,
		via: "console",
		...over,
	};
}

/** The columns of a run that a person approved and that finished; `over` overrides. */
function finished(over: Partial<RunInsert> = {}): Partial<RunInsert> {
	const t = new Date(Date.now() - 60_000);
	return {
		state: "succeeded",
		preflight_receipt_ref: "evd_pf_1",
		preflight_digest: DIGEST,
		preflight_finished_at: t,
		plan_digest: DIGEST,
		approval_id: randomUUID(),
		approved_at: t,
		started_at: t,
		finished_at: new Date(),
		receipt_ref: "evd_up_1",
		receipt_digest: DIGEST,
		...over,
	};
}

/** Seeds one run through the service role. */
async function seedRun(row: RunInsert): Promise<{ id: string; org_id: string | null }> {
	const [r] = await getServiceDb()
		.insert(clusterUpgradeRuns)
		.values(row)
		.returning({ id: clusterUpgradeRuns.id, org_id: clusterUpgradeRuns.org_id });
	return r;
}

/** Seeds one stage through the service role. */
async function seedStage(row: StageInsert): Promise<{ id: string; org_id: string | null }> {
	const [s] = await getServiceDb()
		.insert(clusterUpgradeStages)
		.values(row)
		.returning({ id: clusterUpgradeStages.id, org_id: clusterUpgradeStages.org_id });
	return s;
}

describeIfDb("cluster upgrade tables and row security (GP-D7-06)", () => {
	let a: Seeded;
	let b: Seeded;
	let runA: { id: string; org_id: string | null };

	beforeAll(async () => {
		a = await seedProject(ORG_A);
		b = await seedProject(ORG_B);
		runA = await seedRun(run(a));
	});

	afterAll(async () => {
		// Deleting the projects cascades environments, clusters, runs and stages: the one path by which
		// upgrade history may go, and the case the delete guard's depth test exists for.
		if (projectIds.length > 0) await getServiceDb().delete(projects).where(inArray(projects.id, projectIds));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS on both tables, with a read policy each and nothing else", async () => {
		const db = getServiceDb();
		const rls = rlsRows.parse(
			await db.execute(sql`
				select relname as name, relrowsecurity as rls from pg_class
				 where relnamespace = 'public'::regnamespace
				   and relname in (${sql.join(TABLES.map((t) => sql`${t}`), sql`, `)})
			`),
		);
		expect(rls.map((r) => r.name).sort()).toEqual([...TABLES].sort());
		expect(rls.filter((r) => !r.rls)).toEqual([]);
		const policies = policyRows.parse(
			await db.execute(sql`
				select c.relname as tbl, p.polname as name, p.polcmd::text as cmd from pg_policy p
				  join pg_class c on c.oid = p.polrelid
				 where c.relnamespace = 'public'::regnamespace
				   and c.relname in (${sql.join(TABLES.map((t) => sql`${t}`), sql`, `)})
			`),
		);
		for (const t of TABLES) {
			expect(policies.filter((r) => r.tbl === t).map((r) => `${r.name}:${r.cmd}`)).toEqual(["org_read:r"]);
		}
	});

	// ── 2. Tenancy ─────────────────────────────────────────────────────────────────────────────

	it("derives each row's org from its parent, over whatever the writer names", async () => {
		expect(runA.org_id).toBe(ORG_A);
		const c = await seedProject(ORG_A);
		const r = await seedRun(run(c, { org_id: ORG_B }));
		expect(r.org_id).toBe(ORG_A);
		const s = await seedStage({ run_id: r.id, org_id: ORG_B, ordinal: 1, kind: "control_plane", name: "control-plane" });
		expect(s.org_id).toBe(ORG_A);
	});

	it("moves a project's runs and stages when the project changes org", async () => {
		const c = await seedProject(ORG_C);
		const r = await seedRun(run(c));
		await seedStage({ run_id: r.id, ordinal: 1, kind: "control_plane", name: "control-plane" });
		await getServiceDb().update(projects).set({ org_id: ORG_B }).where(eq(projects.id, c.projectId));
		const orgs = z.array(z.object({ org_id: z.string() })).parse(
			await getServiceDb().execute(sql`
				select org_id from cluster_upgrade_runs where id = ${r.id}
				union all select org_id from cluster_upgrade_stages where run_id = ${r.id}
			`),
		);
		expect(orgs.map((o) => o.org_id)).toEqual([ORG_B, ORG_B]);
	});

	it("refuses a run without a cluster, or naming another project's environment or another environment's cluster", async () => {
		expect(await refusalText(() => seedRun(run(a, { cluster_id: null })))).toMatch(/must name the cluster it upgrades/);
		expect(await refusalText(() => seedRun(run(a, { environment_id: b.environmentId })))).toMatch(
			/cluster_upgrade_runs: environment .* is not an environment of project/,
		);
		expect(await refusalText(() => seedRun(run(a, { cluster_id: b.clusterId })))).toMatch(
			/cluster_upgrade_runs: cluster .* is not the cluster of environment/,
		);
	});

	// ── 3. Constraints ─────────────────────────────────────────────────────────────────────────

	it("refuses a word outside the read-back vocabularies, and the designed version as a source", async () => {
		const db = getServiceDb();
		expect(await refusalText(() => db.execute(sql`update cluster_upgrade_runs set state = 'Running', finished_at = now(), outcome_reason = 'x' where id = ${runA.id}`))).toMatch(
			/cluster_upgrade_runs_state/,
		);
		const c = await seedProject(ORG_A);
		expect(
			await refusalText(() =>
				db.execute(sql`
					insert into cluster_upgrade_runs (project_id, environment_id, cluster_id, provider, kind, from_version,
					  from_version_method, from_version_read_at, to_version, to_version_source, actor_kind, actor_id, via)
					values (${c.projectId}, ${c.environmentId}, ${c.clusterId}, 'aws', 'minor', '1.34', 'designed', now(),
					  '1.35', 'provider_api', 'person', ${ORG_A}, 'console')`),
			),
		).toMatch(/cluster_upgrade_runs_from_version_method/);
		expect(await refusalText(() => seedRun(run(c, { to_version_source: "dated_table" })))).toMatch(/cluster_upgrade_runs_support_as_of/);
		expect(await refusalText(() => seedRun(run(c, { to_version: "latest" })))).toMatch(/cluster_upgrade_runs_to_version_format/);
	});

	it("holds one live run per cluster, and frees the cluster once the run is final", async () => {
		const c = await seedProject(ORG_A);
		const first = await seedRun(run(c));
		expect(await refusalText(() => seedRun(run(c)))).toMatch(/uq_cluster_upgrade_runs_live/);
		await getServiceDb()
			.update(clusterUpgradeRuns)
			.set({ state: "abandoned", finished_at: new Date(), outcome_reason: "Asked for the wrong version." })
			.where(eq(clusterUpgradeRuns.id, first.id));
		expect((await seedRun(run(c))).id).toBeTruthy();
	});

	it("refuses a start without an approval, a success without a receipt, and a refusal without a reason", async () => {
		const c = await seedProject(ORG_A);
		expect(await refusalText(() => seedRun(run(c, { state: "running", started_at: new Date() })))).toMatch(
			/cluster_upgrade_runs_approved_states/,
		);
		expect(await refusalText(() => seedRun(run(c, finished({ receipt_ref: null, receipt_digest: null }))))).toMatch(
			/cluster_upgrade_runs_succeeded_receipt/,
		);
		expect(await refusalText(() => seedRun(run(c, { state: "refused", finished_at: new Date() })))).toMatch(
			/cluster_upgrade_runs_outcome_reason_required/,
		);
		expect(await refusalText(() => seedRun(run(c, { state: "awaiting_approval" })))).toMatch(
			/cluster_upgrade_runs_awaiting_names_approval/,
		);
	});

	it("stores pre-flight findings only as well-formed references", async () => {
		const db = getServiceDb();
		for (const bad of [
			`{"check":"pdb"}`,
			`[{"check":"pdb"}]`,
			`[{"outcome":"block"}]`,
			`[{"check":"pdb","outcome":"fatal"}]`,
			`[{"check":1,"outcome":"warn"}]`,
			`["pdb"]`,
			JSON.stringify([{ check: "pdb", outcome: "warn", subject: "x".repeat(70_000) }]),
		]) {
			expect(
				await refusalText(() => db.execute(sql`update cluster_upgrade_runs set preflight_findings = ${bad}::jsonb where id = ${runA.id}`)),
			).toMatch(/cluster_upgrade_runs_preflight_findings_shape/);
		}
		await getServiceDb()
			.update(clusterUpgradeRuns)
			.set({
				preflight_findings: [
					{ check: "pdb_zero_disruptions", outcome: "block", subject: "payments/api-pdb", evidence_ref: "e1" },
					{ check: "backup_recent", outcome: "warn", acknowledged_by: ORG_A, acknowledged_at: new Date().toISOString() },
				],
			})
			.where(eq(clusterUpgradeRuns.id, runA.id));
	});

	// ── 4. History kept ────────────────────────────────────────────────────────────────────────

	it("keeps what was asked: the target and the requester never change", async () => {
		const db = getServiceDb();
		expect(await refusalText(() => db.update(clusterUpgradeRuns).set({ to_version: "1.36" }).where(eq(clusterUpgradeRuns.id, runA.id)))).toMatch(
			/keeps what was asked/,
		);
		expect(await refusalText(() => db.update(clusterUpgradeRuns).set({ actor_id: ORG_B }).where(eq(clusterUpgradeRuns.id, runA.id)))).toMatch(
			/keeps what was asked/,
		);
		expect(await refusalText(() => db.update(clusterUpgradeRuns).set({ cluster_id: b.clusterId }).where(eq(clusterUpgradeRuns.id, runA.id)))).toMatch(
			/cannot move to another cluster/,
		);
	});

	it("keeps the approval and what it binds once approved", async () => {
		const c = await seedProject(ORG_A);
		const t = new Date(Date.now() - 60_000);
		const r = await seedRun(
			run(c, { state: "approved", preflight_receipt_ref: "evd_pf_2", preflight_digest: DIGEST, preflight_finished_at: t, plan_digest: DIGEST, approval_id: randomUUID(), approved_at: t }),
		);
		expect(
			await refusalText(() =>
				getServiceDb().update(clusterUpgradeRuns).set({ plan_digest: "d".repeat(64) }).where(eq(clusterUpgradeRuns.id, r.id)),
			),
		).toMatch(/keeps the approval and what it binds/);
	});

	it("freezes a finished run, except a succeeded run that is later rolled back", async () => {
		const c = await seedProject(ORG_A);
		const done = await seedRun(run(c, finished({ rollback_until: new Date(Date.now() + 7 * 86_400_000) })));
		const db = getServiceDb();
		expect(await refusalText(() => db.update(clusterUpgradeRuns).set({ receipt_ref: "evd_other" }).where(eq(clusterUpgradeRuns.id, done.id)))).toMatch(
			/is finished \(succeeded\) and is kept as it ended/,
		);
		expect(await refusalText(() => db.update(clusterUpgradeRuns).set({ state: "failed", outcome_reason: "x" }).where(eq(clusterUpgradeRuns.id, done.id)))).toMatch(
			/kept as it ended/,
		);
		// The rollback is a run of its own, naming the run it undoes.
		const back = await seedRun(run(c, { kind: "rollback", rollback_of_run_id: done.id, from_version: "1.35", to_version: "1.34" }));
		expect(back.id).toBeTruthy();
		await db.update(clusterUpgradeRuns).set({ state: "rolled_back" }).where(eq(clusterUpgradeRuns.id, done.id));
		const [row] = await db.select({ state: clusterUpgradeRuns.state }).from(clusterUpgradeRuns).where(eq(clusterUpgradeRuns.id, done.id));
		expect(row.state).toBe("rolled_back");
	});

	it("refuses a rollback of a run that did not succeed on this cluster", async () => {
		const c = await seedProject(ORG_A);
		expect(await refusalText(() => seedRun(run(c, { kind: "rollback", rollback_of_run_id: runA.id, from_version: "1.35", to_version: "1.34" })))).toMatch(
			/is not a succeeded run of cluster/,
		);
	});

	it("refuses a direct DELETE of a run or a stage", async () => {
		const c = await seedProject(ORG_A);
		const r = await seedRun(run(c));
		await seedStage({ run_id: r.id, ordinal: 1, kind: "control_plane", name: "control-plane" });
		const db = getServiceDb();
		expect(await refusalText(() => db.delete(clusterUpgradeStages).where(eq(clusterUpgradeStages.run_id, r.id)))).toMatch(/upgrade history is kept/);
		expect(await refusalText(() => db.delete(clusterUpgradeRuns).where(eq(clusterUpgradeRuns.id, r.id)))).toMatch(/upgrade history is kept/);
	});

	it("keeps the history readable when the cluster is deleted, and ends its live run", async () => {
		const c = await seedProject(ORG_A);
		const done = await seedRun(run(c, finished()));
		const live = await seedRun(run(c));
		await getServiceDb().delete(projectCluster).where(eq(projectCluster.id, c.clusterId));
		const rows = await getServiceDb()
			.select({ id: clusterUpgradeRuns.id, cluster_id: clusterUpgradeRuns.cluster_id, state: clusterUpgradeRuns.state, cluster_name: clusterUpgradeRuns.cluster_name })
			.from(clusterUpgradeRuns)
			.where(eq(clusterUpgradeRuns.environment_id, c.environmentId));
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.cluster_id).toBeNull();
			expect(row.cluster_name).toBe("payments-prod");
		}
		expect(rows.find((x) => x.id === done.id)?.state).toBe("succeeded");
		expect(rows.find((x) => x.id === live.id)?.state).toBe("abandoned");
	});

	it("takes the history with its environment", async () => {
		const c = await seedProject(ORG_A);
		const r = await seedRun(run(c));
		await seedStage({ run_id: r.id, ordinal: 1, kind: "control_plane", name: "control-plane" });
		await getServiceDb().delete(projectEnvironments).where(eq(projectEnvironments.id, c.environmentId));
		const left = await getServiceDb().select({ id: clusterUpgradeStages.id }).from(clusterUpgradeStages).where(eq(clusterUpgradeStages.run_id, r.id));
		expect(left).toEqual([]);
	});

	it("retries a stage as a new attempt after a failed one, named by who asked, and keeps the failure", async () => {
		const c = await seedProject(ORG_A);
		const r = await seedRun(run(c));
		const t = new Date(Date.now() - 60_000);
		const base = { run_id: r.id, ordinal: 3, kind: "node_pool" as const, name: "general" };
		const first = await seedStage({ ...base, state: "running", started_at: t });
		expect(await refusalText(() => seedStage({ ...base, attempt: 2, actor_kind: "person", actor_id: ORG_A, via: "console" }))).toMatch(
			/follows no failed attempt/,
		);
		await getServiceDb()
			.update(clusterUpgradeStages)
			.set({ state: "failed", finished_at: new Date(), reason: "PodEvictionFailure: a disruption budget allows 0" })
			.where(eq(clusterUpgradeStages.id, first.id));
		expect(await refusalText(() => seedStage({ ...base, attempt: 2 }))).toMatch(/cluster_upgrade_stages_retry_names_actor/);
		const retry = await seedStage({ ...base, attempt: 2, actor_kind: "person", actor_id: ORG_A, via: "console" });
		expect(retry.id).toBeTruthy();
		expect(
			await refusalText(() =>
				getServiceDb().update(clusterUpgradeStages).set({ reason: "rewritten" }).where(eq(clusterUpgradeStages.id, first.id)),
			),
		).toMatch(/is finished \(failed\) and is kept as it ended/);
	});

	it("records a version only as read back, and requires one on a succeeded version stage", async () => {
		const c = await seedProject(ORG_A);
		const r = await seedRun(run(c));
		const t = new Date(Date.now() - 60_000);
		const base = { run_id: r.id, kind: "control_plane" as const, name: "control-plane", started_at: t, finished_at: new Date(), state: "succeeded" as const };
		expect(await refusalText(() => seedStage({ ...base, ordinal: 1 }))).toMatch(/cluster_upgrade_stages_versioned_read_back/);
		expect(
			await refusalText(() => seedStage({ ...base, ordinal: 2, reached_version: "1.35", read_back_state: "not_read", read_back_at: new Date() })),
		).toMatch(/cluster_upgrade_stages_reached_is_read/);
		const ok = await seedStage({
			...base,
			ordinal: 3,
			reached_version: "1.35",
			read_back_state: "read",
			read_back_method: "eks-api",
			read_back_at: new Date(),
		});
		expect(ok.id).toBeTruthy();
		const unknown = await seedStage({ ...base, ordinal: 4, read_back_state: "not_read", read_back_at: new Date() });
		expect(unknown.id).toBeTruthy();
	});

	it("adds no stage to a finished run", async () => {
		const c = await seedProject(ORG_A);
		const done = await seedRun(run(c, finished()));
		expect(await refusalText(() => seedStage({ run_id: done.id, ordinal: 1, kind: "verify", name: "verify" }))).toMatch(/is not live/);
	});

	// ── 5. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("shows a run and its stages to its own org and to no other", async () => {
		await seedStage({ run_id: runA.id, ordinal: 1, kind: "control_plane", name: "control-plane" });
		const own = await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
			tx.select({ id: clusterUpgradeRuns.id }).from(clusterUpgradeRuns).where(eq(clusterUpgradeRuns.id, runA.id)),
		);
		expect(own).toHaveLength(1);
		const other = await withScope({ ownerId: ORG_B, orgId: ORG_B }, async (tx) => [
			...(await tx.select({ id: clusterUpgradeRuns.id }).from(clusterUpgradeRuns).where(eq(clusterUpgradeRuns.id, runA.id))),
			...(await tx.select({ id: clusterUpgradeStages.id }).from(clusterUpgradeStages).where(eq(clusterUpgradeStages.run_id, runA.id))),
		]);
		expect(other).toEqual([]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no write on either table", async () => {
		for (const statement of [
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.insert(clusterUpgradeRuns).values(run(a))),
			() =>
				withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
					tx.update(clusterUpgradeRuns).set({ state: "abandoned" }).where(eq(clusterUpgradeRuns.id, runA.id)),
				),
			() =>
				withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
					tx.insert(clusterUpgradeStages).values({ run_id: runA.id, ordinal: 9, kind: "verify", name: "verify" }),
				),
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
