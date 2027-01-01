// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the backup and restore tables (GP-D7-07, GP-D7-08, #10692) and their row security,
// against real Postgres.
//
// Nothing writes these tables yet (the executor is a later lane), so this file is what holds the
// schema to what lib/db/schema/backups.ts and its programmables.sql block say:
//   1. the catalog: RLS on all three tables, a SELECT policy each and nothing else;
//   2. tenancy: each row's org is its project's whatever the writer says, and follows a project that
//      changes org; a row names its project's environment and that environment's resource;
//   3. the constraints later lanes lean on: a point in time inside the window, one live restore and
//      one live drill per resource, three separate approvals, the old copy kept 7 days, a signed
//      receipt on a succeeded drill, checks as well-formed references, no credential in a reference;
//   4. history kept: what was asked is immutable, approvals and the switch are immutable, a finished
//      run or drill is frozen, nothing is deleted directly, a deleted resource leaves its history
//      readable (ending what was live before the switch);
//   5. the app role: another org reads nothing, and the app role writes nothing.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { getServiceDb, withScope } from "@/lib/db";
import {
	backupPolicies,
	projectCluster,
	projectDatabases,
	projectEnvironments,
	projects,
	restoreDrills,
	restoreRuns,
} from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, errorText, refusalText } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_C = randomUUID();
const SYSTEM = "00000000-0000-0000-0000-000000000001";
const DIGEST = "c".repeat(64);
const KEY_ID = "0123456789abcdef";
const DAY = 86_400_000;
const TABLES = ["backup_policies", "restore_runs", "restore_drills"];

const rlsRows = z.array(z.object({ name: z.string(), rls: z.boolean() }));
const policyRows = z.array(z.object({ tbl: z.string(), name: z.string(), cmd: z.string() }));

const projectIds: string[] = [];

interface Seeded {
	projectId: string;
	environmentId: string;
	clusterId: string;
	databaseId: string;
}

type PolicyInsert = typeof backupPolicies.$inferInsert;
type RunInsert = typeof restoreRuns.$inferInsert;
type DrillInsert = typeof restoreDrills.$inferInsert;

/** Seeds a project of `org` with one environment, its cluster and one database in it. */
async function seedProject(org: string): Promise<Seeded> {
	const db = getServiceDb();
	const [p] = await db
		.insert(projects)
		.values({ user_id: org, org_id: org, project_name: `it-bak-${randomUUID().slice(0, 8)}`, region: "eu-central-1", iac_version: "1.9.5" })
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
	const [d] = await db
		.insert(projectDatabases)
		.values({ project_id: p.id, org_id: org, environment_id: e.id, name: "orders" })
		.returning({ id: projectDatabases.id });
	return { projectId: p.id, environmentId: e.id, clusterId: c.id, databaseId: d.id };
}

/** Seeds one more database in the same environment (a restored copy). */
async function seedDatabase(target: Seeded, name: string): Promise<string> {
	const [d] = await getServiceDb()
		.insert(projectDatabases)
		.values({ project_id: target.projectId, environment_id: target.environmentId, name })
		.returning({ id: projectDatabases.id });
	return d.id;
}

/** A PITR policy on the seeded database, set by a person; `over` overrides. */
function policy(target: Seeded, over: Partial<PolicyInsert> = {}): PolicyInsert {
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		resource_kind: "database",
		database_id: target.databaseId,
		provider: "aws",
		resource_name: "orders",
		method: "cloud_pitr",
		retention_days: 14,
		pitr_window_days: 14,
		deletion_protection: true,
		drill_interval_days: 30,
		next_drill_due_at: new Date(Date.now() + 30 * DAY),
		actor_kind: "person",
		actor_id: ORG_A,
		via: "console",
		...over,
	};
}

/** A point-in-time restore of the seeded database, asked for by a person, planning; `over` overrides. */
function run(target: Seeded, over: Partial<RunInsert> = {}): RunInsert {
	const now = Date.now();
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		resource_kind: "database",
		database_id: target.databaseId,
		provider: "aws",
		resource_name: "orders",
		method: "cloud_pitr",
		point_kind: "point_in_time",
		target_time: new Date(now - 2 * 3_600_000),
		window_earliest: new Date(now - 14 * DAY),
		window_latest: new Date(now - 300_000),
		window_read_at: new Date(now - 60_000),
		restored_name: "orders-restored-20270101",
		actor_kind: "person",
		actor_id: ORG_A,
		via: "console",
		...over,
	};
}

/** The columns of a restore that a person approved and that finished restoring. */
function restored(over: Partial<RunInsert> = {}): Partial<RunInsert> {
	const t = new Date(Date.now() - 3_600_000);
	return {
		state: "restored",
		plan_digest: DIGEST,
		approval_id: randomUUID(),
		approved_at: t,
		started_at: t,
		restored_at: new Date(t.getTime() + 600_000),
		restored_ref: "arn:aws:rds:eu-central-1:123456789012:cluster:orders-restored-20270101",
		restored_read_at: new Date(t.getTime() + 600_000),
		restored_point_at: new Date(Date.now() - 2 * 3_600_000),
		...over,
	};
}

/** The columns of a restore that was switched to, with the old copy kept 7 days. */
function switched(over: Partial<RunInsert> = {}): Partial<RunInsert> {
	const t = new Date(Date.now() - 1_800_000);
	return restored({
		state: "switched",
		switch_plan_digest: "d".repeat(64),
		switch_approval_id: randomUUID(),
		switch_approved_at: t,
		switched_at: t,
		replaced_ref: "arn:aws:rds:eu-central-1:123456789012:cluster:orders",
		switch_actor_kind: "person",
		switch_actor_id: ORG_A,
		switch_via: "console",
		retire_after: new Date(t.getTime() + 7 * DAY),
		...over,
	});
}

/** A scheduled drill of the seeded database, due now; `over` overrides. */
function drill(target: Seeded, over: Partial<DrillInsert> = {}): DrillInsert {
	return {
		project_id: target.projectId,
		environment_id: target.environmentId,
		resource_kind: "database",
		database_id: target.databaseId,
		provider: "aws",
		resource_name: "orders",
		method: "cloud_pitr",
		trigger_kind: "scheduled",
		due_at: new Date(),
		actor_kind: "system",
		actor_id: SYSTEM,
		via: "schedule",
		...over,
	};
}

/** The columns of a drill that passed, with its signed receipt. */
function passed(over: Partial<DrillInsert> = {}): Partial<DrillInsert> {
	const t = new Date(Date.now() - 3_600_000);
	return {
		state: "succeeded",
		started_at: t,
		finished_at: new Date(),
		restored_point_at: new Date(t.getTime() - 300_000),
		drill_instance_name: "orders-drill-20270101",
		drill_instance_ref: "arn:aws:rds:eu-central-1:123456789012:cluster:orders-drill-20270101",
		drill_instance_deleted_at: new Date(),
		checks: [
			{ check: "select_1", outcome: "pass" },
			{ check: "largest_table_row_count", outcome: "pass", measured: 120_000, evidence_ref: "e2" },
		],
		restore_seconds: 1260,
		receipt_ref: "evd_drill_1",
		receipt_digest: DIGEST,
		signature_key_id: KEY_ID,
		signature_algorithm: "ed25519",
		...over,
	};
}

/** Seeds one policy through the service role. */
async function seedPolicy(row: PolicyInsert): Promise<{ id: string; org_id: string | null }> {
	const [r] = await getServiceDb().insert(backupPolicies).values(row).returning({ id: backupPolicies.id, org_id: backupPolicies.org_id });
	return r;
}

/** Seeds one restore run through the service role. */
async function seedRun(row: RunInsert): Promise<{ id: string; org_id: string | null }> {
	const [r] = await getServiceDb().insert(restoreRuns).values(row).returning({ id: restoreRuns.id, org_id: restoreRuns.org_id });
	return r;
}

/** Seeds one drill through the service role. */
async function seedDrill(row: DrillInsert): Promise<{ id: string; org_id: string | null }> {
	const [r] = await getServiceDb().insert(restoreDrills).values(row).returning({ id: restoreDrills.id, org_id: restoreDrills.org_id });
	return r;
}

describeIfDb("backup and restore tables and row security (GP-D7-07, GP-D7-08)", () => {
	let a: Seeded;
	let b: Seeded;
	let policyA: { id: string; org_id: string | null };
	let runA: { id: string; org_id: string | null };

	beforeAll(async () => {
		a = await seedProject(ORG_A);
		b = await seedProject(ORG_B);
		policyA = await seedPolicy(policy(a));
		runA = await seedRun(run(a, { policy_id: policyA.id }));
	});

	afterAll(async () => {
		// Deleting the projects cascades environments, resources, policies, runs and drills: the one
		// path by which backup history may go, and the case the delete guard's depth test exists for.
		if (projectIds.length > 0) await getServiceDb().delete(projects).where(inArray(projects.id, projectIds));
	});

	// ── 1. The catalog ─────────────────────────────────────────────────────────────────────────

	it("enables RLS on all three tables, with a read policy each and nothing else", async () => {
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

	it("derives each row's org from its project, over whatever the writer names", async () => {
		expect(policyA.org_id).toBe(ORG_A);
		expect(runA.org_id).toBe(ORG_A);
		const c = await seedProject(ORG_A);
		expect((await seedPolicy(policy(c, { org_id: ORG_B }))).org_id).toBe(ORG_A);
		expect((await seedDrill(drill(c, { org_id: ORG_B }))).org_id).toBe(ORG_A);
	});

	it("moves a project's policies, runs and drills when the project changes org", async () => {
		const c = await seedProject(ORG_C);
		await seedPolicy(policy(c));
		await seedRun(run(c));
		await seedDrill(drill(c));
		await getServiceDb().update(projects).set({ org_id: ORG_B }).where(eq(projects.id, c.projectId));
		const orgs = z.array(z.object({ org_id: z.string() })).parse(
			await getServiceDb().execute(sql`
				select org_id from backup_policies where project_id = ${c.projectId}
				union all select org_id from restore_runs where project_id = ${c.projectId}
				union all select org_id from restore_drills where project_id = ${c.projectId}
			`),
		);
		expect(orgs.map((o) => o.org_id)).toEqual([ORG_B, ORG_B, ORG_B]);
	});

	it("refuses a row naming another project's environment, another environment's resource, or no resource", async () => {
		expect(await refusalText(() => seedPolicy(policy(a, { environment_id: b.environmentId })))).toMatch(/is not an environment of project/);
		expect(await refusalText(() => seedRun(run(a, { database_id: b.databaseId })))).toMatch(/is not a database of environment/);
		expect(await refusalText(() => seedDrill(drill(a, { database_id: null })))).toMatch(/is not a database of environment/);
		expect(
			await refusalText(() =>
				seedPolicy(
					policy(a, { resource_kind: "cluster_state", database_id: null, cluster_id: b.clusterId, method: "velero_objects", pitr_window_days: null, schedule: "@daily" }),
				),
			),
		).toMatch(/is not a cluster this environment can back up/);
	});

	it("refuses a run naming a policy on another resource, and a restored database from elsewhere", async () => {
		const c = await seedProject(ORG_A);
		expect(await refusalText(() => seedRun(run(c, { policy_id: policyA.id })))).toMatch(/does not protect this resource/);
		expect(await refusalText(() => seedRun(run(c, { restored_database_id: b.databaseId })))).toMatch(/is not a new database of environment/);
		expect(await refusalText(() => seedRun(run(c, { restored_database_id: c.databaseId })))).toMatch(/is not a new database of environment/);
	});

	// ── 3. Constraints ─────────────────────────────────────────────────────────────────────────

	it("holds a policy's method to its resource kind, and PITR to a window rather than a schedule", async () => {
		const c = await seedProject(ORG_A);
		expect(await refusalText(() => seedPolicy(policy(c, { method: "velero_csi" })))).toMatch(/backup_policies_method_fits_kind/);
		expect(await refusalText(() => seedPolicy(policy(c, { pitr_window_days: null })))).toMatch(/backup_policies_pitr_or_schedule/);
		expect(await refusalText(() => seedPolicy(policy(c, { pitr_window_days: 20, retention_days: 7 })))).toMatch(/backup_policies_pitr_window_days/);
		expect(await refusalText(() => seedPolicy(policy(c, { next_drill_due_at: null })))).toMatch(/backup_policies_drill_due/);
		const vol = await seedPolicy(
			policy(c, {
				resource_kind: "volume",
				database_id: null,
				cluster_id: c.clusterId,
				volume_namespace: "orders",
				method: "velero_fs",
				pitr_window_days: null,
				schedule: "0 3 * * *",
			}),
		);
		expect(vol.id).toBeTruthy();
	});

	it("stores a storage location only as a reference, never a URL carrying a credential", async () => {
		const c = await seedProject(ORG_A);
		for (const bad of ["s3://AKIA:secret@bucket/prefix", "https://bucket.example?X-Amz-Signature=abc", "postgres://u:p@host/db", "s3://bucket/a b"]) {
			expect(await refusalText(() => seedPolicy(policy(c, { storage_ref: bad })))).toMatch(/backup_policies_storage_ref_format/);
		}
		expect((await seedPolicy(policy(c, { storage_ref: "s3://alethia-backups-prod/orders/", storage_immutable: true }))).id).toBeTruthy();
	});

	it("holds one policy per resource that is not removed", async () => {
		expect(await refusalText(() => seedPolicy(policy(a)))).toMatch(/uq_backup_policies_database/);
	});

	it("refuses a point in time outside the window it was read against", async () => {
		const c = await seedProject(ORG_A);
		expect(await refusalText(() => seedRun(run(c, { target_time: new Date(Date.now() - 30 * DAY) })))).toMatch(/restore_runs_point/);
		expect(await refusalText(() => seedRun(run(c, { window_read_at: null })))).toMatch(/restore_runs_point|restore_runs_window_pair/);
		const byBackup = await seedRun(
			run(c, { point_kind: "backup", backup_ref: "rds:orders-2026-12-31-03-00", target_time: null, window_earliest: null, window_latest: null, window_read_at: null }),
		);
		expect(byBackup.id).toBeTruthy();
	});

	it("holds one live restore per source, and frees the source once the run is final", async () => {
		const c = await seedProject(ORG_A);
		const first = await seedRun(run(c));
		expect(await refusalText(() => seedRun(run(c)))).toMatch(/uq_restore_runs_database/);
		await getServiceDb()
			.update(restoreRuns)
			.set({ state: "abandoned", finished_at: new Date(), outcome_reason: "Picked the wrong time." })
			.where(eq(restoreRuns.id, first.id));
		expect((await seedRun(run(c))).id).toBeTruthy();
	});

	it("refuses a restore step without its approval, and one approval standing for two steps", async () => {
		const c = await seedProject(ORG_A);
		expect(await refusalText(() => seedRun(run(c, { state: "restoring", started_at: new Date() })))).toMatch(/restore_runs_approved_states/);
		expect(await refusalText(() => seedRun(run(c, restored({ restored_ref: null, restored_read_at: null }))))).toMatch(/restore_runs_restored_states/);
		expect(await refusalText(() => seedRun(run(c, switched({ switch_approval_id: null, switch_approved_at: null }))))).toMatch(
			/restore_runs_switch_approved_states|restore_runs_switch_approved_at_pair/,
		);
		const same = randomUUID();
		expect(await refusalText(() => seedRun(run(c, switched({ approval_id: same, switch_approval_id: same }))))).toMatch(/restore_runs_approvals_distinct/);
		expect(await refusalText(() => seedRun(run(c, { state: "awaiting_approval" })))).toMatch(/restore_runs_awaiting_names_approval/);
	});

	it("keeps the old copy at least 7 days after the switch, and retires it only after that", async () => {
		const c = await seedProject(ORG_A);
		const t = new Date(Date.now() - 1_800_000);
		expect(await refusalText(() => seedRun(run(c, switched({ retire_after: new Date(t.getTime() + 2 * DAY) }))))).toMatch(/restore_runs_keep_old_copy/);
		expect(await refusalText(() => seedRun(run(c, switched({ replaced_ref: null }))))).toMatch(/restore_runs_switched_states/);
		const r = await seedRun(run(c, switched()));
		expect(
			await refusalText(() =>
				getServiceDb()
					.update(restoreRuns)
					.set({ state: "retiring", retire_approval_id: randomUUID(), retire_approved_at: new Date() })
					.where(eq(restoreRuns.id, r.id)),
			),
		).toMatch(/restore_runs_retire_after_keep/);
	});

	it("refuses a drill success without a signed receipt, passing checks, or a deleted copy", async () => {
		const c = await seedProject(ORG_A);
		expect(
			await refusalText(() =>
				seedDrill(drill(c, passed({ receipt_ref: null, receipt_digest: null, signature_key_id: null, signature_algorithm: null }))),
			),
		).toMatch(/restore_drills_succeeded/);
		expect(await refusalText(() => seedDrill(drill(c, passed({ signature_key_id: null }))))).toMatch(/restore_drills_receipt_signed/);
		expect(await refusalText(() => seedDrill(drill(c, passed({ signature_key_id: "not-a-key-id" }))))).toMatch(/restore_drills_signature_key_id/);
		// An algorithm outside the list is a type error in TypeScript, so it is written in SQL.
		const other = await seedProject(ORG_A);
		const open = await seedDrill(drill(other));
		expect(
			await refusalText(() =>
				getServiceDb().execute(
					sql`update restore_drills set receipt_ref = 'evd_x', receipt_digest = ${DIGEST}, signature_key_id = ${KEY_ID}, signature_algorithm = 'rsa' where id = ${open.id}`,
				),
			),
		).toMatch(/restore_drills_signature_algorithm/);
		expect(await refusalText(() => seedDrill(drill(c, passed({ checks: [{ check: "select_1", outcome: "fail" }] }))))).toMatch(/restore_drills_succeeded/);
		expect(await refusalText(() => seedDrill(drill(c, passed({ checks: [] }))))).toMatch(/restore_drills_succeeded/);
		expect(await refusalText(() => seedDrill(drill(c, passed({ drill_instance_deleted_at: null }))))).toMatch(/restore_drills_succeeded/);
		expect(await refusalText(() => seedDrill(drill(c, { actor_kind: "person", actor_id: ORG_A, via: "console" })))).toMatch(
			/restore_drills_scheduled_by_system/,
		);
		expect((await seedDrill(drill(c, passed()))).id).toBeTruthy();
	});

	it("stores drill checks only as well-formed references", async () => {
		const c = await seedProject(ORG_A);
		const d = await seedDrill(drill(c));
		const db = getServiceDb();
		for (const bad of [
			`{"check":"select_1"}`,
			`[{"check":"select_1"}]`,
			`[{"outcome":"pass"}]`,
			`[{"check":"select_1","outcome":"ok"}]`,
			`[{"check":1,"outcome":"pass"}]`,
			`["select_1"]`,
			JSON.stringify([{ check: "select_1", outcome: "pass", evidence_ref: "x".repeat(20_000) }]),
		]) {
			expect(await refusalText(() => db.execute(sql`update restore_drills set checks = ${bad}::jsonb where id = ${d.id}`))).toMatch(
				/restore_drills_checks_shape/,
			);
		}
	});

	it("holds one live drill per resource", async () => {
		const c = await seedProject(ORG_A);
		await seedDrill(drill(c));
		expect(
			await refusalText(() => seedDrill(drill(c, { trigger_kind: "requested", due_at: null, actor_kind: "person", actor_id: ORG_A, via: "cli" }))),
		).toMatch(/uq_restore_drills_database/);
	});

	// ── 4. History kept ────────────────────────────────────────────────────────────────────────

	it("keeps what was asked: the source, the point and the requester never change", async () => {
		const db = getServiceDb();
		expect(await refusalText(() => db.update(restoreRuns).set({ target_time: new Date(Date.now() - DAY) }).where(eq(restoreRuns.id, runA.id)))).toMatch(
			/keeps what was asked/,
		);
		expect(await refusalText(() => db.update(restoreRuns).set({ actor_id: ORG_B }).where(eq(restoreRuns.id, runA.id)))).toMatch(/keeps what was asked/);
		expect(await refusalText(() => db.update(restoreRuns).set({ database_id: b.databaseId }).where(eq(restoreRuns.id, runA.id)))).toMatch(
			/cannot move to another resource/,
		);
		expect(await refusalText(() => db.update(backupPolicies).set({ method: "cnpg_barman" }).where(eq(backupPolicies.id, policyA.id)))).toMatch(
			/keeps what it protects/,
		);
	});

	it("keeps each approval, the restored copy's read-back and the switch once recorded", async () => {
		const c = await seedProject(ORG_A);
		const r = await seedRun(run(c, switched()));
		const db = getServiceDb();
		expect(await refusalText(() => db.update(restoreRuns).set({ plan_digest: "e".repeat(64) }).where(eq(restoreRuns.id, r.id)))).toMatch(
			/keeps the restore approval/,
		);
		expect(await refusalText(() => db.update(restoreRuns).set({ switch_approval_id: randomUUID() }).where(eq(restoreRuns.id, r.id)))).toMatch(
			/keeps the switch approval/,
		);
		expect(
			await refusalText(() => db.update(restoreRuns).set({ restored_ref: "arn:aws:rds:x:1:cluster:other" }).where(eq(restoreRuns.id, r.id))),
		).toMatch(/keeps the restored copy/);
		expect(await refusalText(() => db.update(restoreRuns).set({ switch_actor_id: ORG_B }).where(eq(restoreRuns.id, r.id)))).toMatch(
			/keeps the switch as it happened/,
		);
		// The old copy may be kept longer, never shorter.
		await db.update(restoreRuns).set({ retire_after: new Date(Date.now() + 30 * DAY) }).where(eq(restoreRuns.id, r.id));
		expect(await refusalText(() => db.update(restoreRuns).set({ retire_after: new Date(Date.now() + 8 * DAY) }).where(eq(restoreRuns.id, r.id)))).toMatch(
			/keeps the switch as it happened/,
		);
	});

	it("freezes a finished run and a finished drill, except a late delete of the drill's copy", async () => {
		const c = await seedProject(ORG_A);
		const db = getServiceDb();
		const done = await seedRun(run(c, restored({ state: "discarded", finished_at: new Date(), outcome_reason: "The restored data was not needed." })));
		expect(await refusalText(() => db.update(restoreRuns).set({ outcome_reason: "rewritten" }).where(eq(restoreRuns.id, done.id)))).toMatch(
			/is finished \(discarded\) and is kept as it ended/,
		);
		const t = new Date(Date.now() - 600_000);
		const failed = await seedDrill(
			drill(c, { state: "failed", started_at: t, finished_at: new Date(), outcome_reason: "The copy did not accept connections within 30 minutes." }),
		);
		expect(await refusalText(() => db.update(restoreDrills).set({ outcome_reason: "rewritten" }).where(eq(restoreDrills.id, failed.id)))).toMatch(
			/is finished \(failed\) and is kept as it ended/,
		);
		await db.update(restoreDrills).set({ drill_instance_deleted_at: new Date() }).where(eq(restoreDrills.id, failed.id));
		expect(
			await refusalText(() =>
				db.update(restoreDrills).set({ drill_instance_deleted_at: new Date(Date.now() + 1000) }).where(eq(restoreDrills.id, failed.id)),
			),
		).toMatch(/kept as it ended/);
	});

	it("keeps a signed receipt once recorded", async () => {
		const c = await seedProject(ORG_A);
		const t = new Date(Date.now() - 600_000);
		const d = await seedDrill(
			drill(c, {
				state: "failed",
				started_at: t,
				finished_at: new Date(),
				outcome_reason: "largest_table_row_count was 0.",
				receipt_ref: "evd_d2",
				receipt_digest: DIGEST,
				signature_key_id: KEY_ID,
				signature_algorithm: "ed25519",
			}),
		);
		expect(
			await refusalText(() => getServiceDb().update(restoreDrills).set({ receipt_digest: "f".repeat(64) }).where(eq(restoreDrills.id, d.id))),
		).toMatch(/keeps its signed receipt/);
	});

	it("refuses a direct DELETE of a policy, a run or a drill", async () => {
		const c = await seedProject(ORG_A);
		const p = await seedPolicy(policy(c));
		const r = await seedRun(run(c));
		const d = await seedDrill(drill(c));
		const db = getServiceDb();
		expect(await refusalText(() => db.delete(restoreDrills).where(eq(restoreDrills.id, d.id)))).toMatch(/backup history is kept/);
		expect(await refusalText(() => db.delete(restoreRuns).where(eq(restoreRuns.id, r.id)))).toMatch(/backup history is kept/);
		expect(await refusalText(() => db.delete(backupPolicies).where(eq(backupPolicies.id, p.id)))).toMatch(/backup history is kept/);
	});

	it("keeps the history readable when the source is deleted: ends what had not switched, keeps what had", async () => {
		const c = await seedProject(ORG_A);
		const p = await seedPolicy(policy(c));
		const live = await seedRun(run(c, restored()));
		const d = await seedDrill(drill(c));
		await getServiceDb().delete(projectDatabases).where(eq(projectDatabases.id, c.databaseId));
		const [run1] = await getServiceDb()
			.select({ database_id: restoreRuns.database_id, state: restoreRuns.state, resource_name: restoreRuns.resource_name })
			.from(restoreRuns)
			.where(eq(restoreRuns.id, live.id));
		expect(run1).toEqual({ database_id: null, state: "abandoned", resource_name: "orders" });
		const [drill1] = await getServiceDb().select({ state: restoreDrills.state }).from(restoreDrills).where(eq(restoreDrills.id, d.id));
		expect(drill1.state).toBe("cancelled");
		const [p1] = await getServiceDb()
			.select({ state: backupPolicies.state, removed_at: backupPolicies.removed_at })
			.from(backupPolicies)
			.where(eq(backupPolicies.id, p.id));
		expect(p1.state).toBe("removed");
		expect(p1.removed_at).not.toBeNull();

		// A switched run whose old copy is then retired keeps its state: the retire step deleted it.
		const e = await seedProject(ORG_A);
		const newDb = await seedDatabase(e, "orders-restored-20270101");
		const sw = await seedRun(run(e, switched({ restored_database_id: newDb })));
		await getServiceDb().delete(projectDatabases).where(eq(projectDatabases.id, e.databaseId));
		const [run2] = await getServiceDb()
			.select({ state: restoreRuns.state, restored_database_id: restoreRuns.restored_database_id })
			.from(restoreRuns)
			.where(eq(restoreRuns.id, sw.id));
		expect(run2).toEqual({ state: "switched", restored_database_id: newDb });
	});

	it("takes the history with its environment", async () => {
		const c = await seedProject(ORG_A);
		await seedPolicy(policy(c));
		const r = await seedRun(run(c));
		await seedDrill(drill(c));
		await getServiceDb().delete(projectEnvironments).where(eq(projectEnvironments.id, c.environmentId));
		const left = z.array(z.object({ n: z.coerce.number() })).parse(
			await getServiceDb().execute(sql`
				select (select count(*) from backup_policies where project_id = ${c.projectId})
				     + (select count(*) from restore_runs where id = ${r.id})
				     + (select count(*) from restore_drills where project_id = ${c.projectId}) as n
			`),
		);
		expect(left[0].n).toBe(0);
	});

	// ── 5. The app role ────────────────────────────────────────────────────────────────────────

	it.skipIf(!APP_ROLE_DISTINCT)("shows a policy and a run to their own org and to no other", async () => {
		const own = await withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
			tx.select({ id: restoreRuns.id }).from(restoreRuns).where(eq(restoreRuns.id, runA.id)),
		);
		expect(own).toHaveLength(1);
		const other = await withScope({ ownerId: ORG_B, orgId: ORG_B }, async (tx) => [
			...(await tx.select({ id: restoreRuns.id }).from(restoreRuns).where(eq(restoreRuns.id, runA.id))),
			...(await tx.select({ id: backupPolicies.id }).from(backupPolicies).where(eq(backupPolicies.id, policyA.id))),
		]);
		expect(other).toEqual([]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("gives the app role no write on any of the three tables", async () => {
		for (const statement of [
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.insert(restoreRuns).values(run(a))),
			() =>
				withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) =>
					tx.update(backupPolicies).set({ retention_days: 1 }).where(eq(backupPolicies.id, policyA.id)),
				),
			() => withScope({ ownerId: ORG_A, orgId: ORG_A }, (tx) => tx.insert(restoreDrills).values(drill(a))),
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
