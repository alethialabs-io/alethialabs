// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The backup and restore tables (GP-D7-07, GP-D7-08, #10692): what is protected and how, each restore
// as three separately approved steps, and each restore drill with its signed receipt.
//
//  1. backup_policies — one per protected resource: a database, a cluster's volumes (one namespace, or
//                       one claim in it) or a cluster's state. It holds the mechanism (cloud PITR,
//                       CNPG Barman, Velero CSI or file-system, Velero objects), the schedule,
//                       retention, the PITR window, where copies live (as a reference), whether that
//                       store is immutable, the deletion-protection and final-snapshot intent, the
//                       drill cadence and the next drill's due date, who set it, and its state.
//  2. restore_runs    — one per restore. It holds the source resource, the point it restores to (a
//                       time inside the window read at request time, or a backup reference), the
//                       restored copy's identity AS READ BACK, who asked and through what, and three
//                       approvals (DECISIONS A-47, R-27). RESTORE makes a new resource and switches
//                       nothing. SWITCH records when and by whom traffic moved, and what it replaced.
//                       RETIRE records the date the old copy is kept until (at least 7 days after the
//                       switch) and when it was retired.
//  3. restore_drills  — a scheduled or requested restore test. It holds what was restored, into which
//                       throwaway copy, the checks that ran (as references), the outcome, the
//                       time-to-restore, and the signed RECEIPT as reference + sha256 digest + the
//                       signing key's id and algorithm. It never holds the signature's private half,
//                       which the runner never sends.
//
// A RESTORE HAS ITS STEPS AS COLUMNS, NOT A STAGES TABLE. The flow is exactly three steps, fixed by
// decision. Each step has its own approval, job, times and actor, so a row per step would add a join
// to every read and gain nothing. Compare upgrades, where the number of stages varies with the node
// pools.
//
// HISTORY IS KEPT, BY THE DATABASE (programmables.sql, "The backup and restore tables"). What was asked
// (resource, point, requester) is immutable. Each approval and what it binds is immutable once given.
// The restored copy's read-back is immutable once recorded. The switch is immutable once recorded. A
// finished run or drill is frozen. No table can be deleted from directly: rows leave only with their
// environment or project. A policy is never deleted; it is `removed`.
//
// THE CLOSED SETS. Text + CHECK, generated from the lists below (not pgEnum, so a change is a
// constraint swap). No Go side exists yet: packages/core has no backup, restore or drill vocabulary
// (velero.go only enforces keylessness). The executor lanes add their Go constants to a fixture that
// tests/lib/db/backups-vocabulary.test.ts then reads. The one Go fact reused here is the receipt
// signature (packages/core/verify/receipt.go: algorithm "ed25519", KeyID = 16 hex characters), which
// that test pins.
//
// WHAT IS NOT STORED. No dump, no backup content, no credential, no connection string, no log, no
// check output. Storage locations and cloud identities are references matched by a pattern that
// refuses `@`, `?`, `=`, `%` and whitespace, so a URL carrying a user, password or query cannot be
// stored. Receipts are an id plus a sha256. Reasons are one bounded line.
//
// ON DELETE. The project and the environment CASCADE: the history lives in the environment and goes
// with it, as deployments and upgrades do. The protected RESOURCE (database or cluster) is SET NULL,
// with its provider and name copied onto every row, so history stays readable after the resource is
// gone. When the source goes: a live restore that has not switched yet is ended as `abandoned`; a run
// that switched keeps its state (the retire step deletes the old copy); a live drill is `cancelled`;
// the policy becomes `removed`. Jobs and policies are SET NULL.
//
// RETENTION. As long as the environment. There is no pruner. A policy is one row per resource. A
// restore is rare. A drill is monthly per production database (about 12 rows per resource per year).
// The drill history is what makes "Restorable" provable.
//
// TENANCY. Every table carries `org_id`, derived from the project by derive_component_org_id and
// propagated when a project changes org. `<table>_org_id_present` makes NULL unstorable. A bind trigger
// keeps the environment in the project, a database in that environment, a cluster in the project (and,
// for cluster state, in the environment), a restored database in the same environment, and a policy
// on the same resource. Row security: org-bounded reads. The app role writes nothing; the backup
// executor writes on the service role.

import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
	boolean,
} from "drizzle-orm/pg-core";
// Relative, not "@/": a value import the drizzle-kit and migrate tooling must resolve without path aliases.
import { ACTOR_KINDS, type ActorKind, EVENT_VIA, type EventVia } from "../../events/kinds";
import type { RestoreDrillCheck } from "@/types/jsonb.types";
import { jobs } from "./jobs";
import { projectCluster, projectDatabases } from "./project-components";
import { projectEnvironments } from "./project-environments";
import { projects } from "./projects";

// ── The resource and mechanism vocabularies ──────────────────────────────────────────────────────

/** What a policy, restore or drill protects: a database, a cluster's volume data, or a cluster's objects. */
export const BACKUP_RESOURCE_KINDS = ["database", "volume", "cluster_state"] as const;
/** One protected resource kind. */
export type BackupResourceKind = (typeof BACKUP_RESOURCE_KINDS)[number];

/**
 * How copies are made. Databases use the cloud's continuous backup with PITR, or CNPG's Barman Cloud
 * plugin on Hetzner. Volumes use Velero with CSI snapshot data movement, or file-system backup where the
 * CSI driver has no snapshots (Hetzner). Cluster objects not in git use Velero's object backup.
 */
export const BACKUP_METHODS = ["cloud_pitr", "cnpg_barman", "velero_csi", "velero_fs", "velero_objects"] as const;
/** One backup method. */
export type BackupMethod = (typeof BACKUP_METHODS)[number];

/** The methods for each resource kind. */
export const BACKUP_METHODS_BY_KIND = {
	database: ["cloud_pitr", "cnpg_barman"],
	volume: ["velero_csi", "velero_fs"],
	cluster_state: ["velero_objects"],
} as const satisfies Record<BackupResourceKind, readonly BackupMethod[]>;

/** The methods with a continuous point-in-time window (they need `pitr_window_days`, not a schedule). */
export const BACKUP_PITR_METHODS = ["cloud_pitr", "cnpg_barman"] as const satisfies readonly BackupMethod[];

/** A policy's state. `removed` is final: the resource is gone or no longer protected. */
export const BACKUP_POLICY_STATES = ["active", "paused", "removed"] as const;
/** One policy state. */
export type BackupPolicyState = (typeof BACKUP_POLICY_STATES)[number];

// ── The restore vocabularies ─────────────────────────────────────────────────────────────────────

/** What a restore restores to: a time inside the restorable window, or one named backup. */
export const RESTORE_POINT_KINDS = ["point_in_time", "backup"] as const;
/** One restore point kind. */
export type RestorePointKind = (typeof RESTORE_POINT_KINDS)[number];

/**
 * A restore's state, in flow order. The first ten are LIVE (at most one per source resource):
 * planning the restore, waiting for the restore approval, approved, restoring into the new resource,
 * restored (nothing switched: a person decides), waiting for the switch approval, switching, switched
 * (the old copy is kept until `retire_after`), waiting for the retire approval, and retiring. The rest
 * are final: the old copy was retired; the restored copy was discarded without a switch; or the run
 * failed, was refused, or was abandoned.
 */
export const RESTORE_RUN_STATES = [
	"planning",
	"awaiting_approval",
	"approved",
	"restoring",
	"restored",
	"awaiting_switch_approval",
	"switching",
	"switched",
	"awaiting_retire_approval",
	"retiring",
	"retired",
	"discarded",
	"failed",
	"refused",
	"abandoned",
] as const;
/** One restore run state. */
export type RestoreRunState = (typeof RESTORE_RUN_STATES)[number];

/** The live states: the partial unique index allows one such run per source resource. */
export const RESTORE_RUN_LIVE_STATES = [
	"planning",
	"awaiting_approval",
	"approved",
	"restoring",
	"restored",
	"awaiting_switch_approval",
	"switching",
	"switched",
	"awaiting_retire_approval",
	"retiring",
] as const satisfies readonly RestoreRunState[];

/** The live states in which the run waits on a person: an approval, or the switch-or-discard decision. */
export const RESTORE_RUN_WAITING_STATES = [
	"awaiting_approval",
	"restored",
	"awaiting_switch_approval",
	"awaiting_retire_approval",
] as const satisfies readonly RestoreRunState[];

/** The live states before the switch: losing the source ends these runs as `abandoned`. */
export const RESTORE_RUN_PRE_SWITCH_STATES = [
	"planning",
	"awaiting_approval",
	"approved",
	"restoring",
	"restored",
	"awaiting_switch_approval",
	"switching",
] as const satisfies readonly RestoreRunState[];

/** The states reached only after the restore approval. */
const RESTORE_RUN_APPROVED_STATES = [
	"approved",
	"restoring",
	"restored",
	"awaiting_switch_approval",
	"switching",
	"switched",
	"awaiting_retire_approval",
	"retiring",
	"retired",
	"discarded",
] as const satisfies readonly RestoreRunState[];

/** The states reached only after the restore started. */
const RESTORE_RUN_STARTED_STATES = [
	"restoring",
	"restored",
	"awaiting_switch_approval",
	"switching",
	"switched",
	"awaiting_retire_approval",
	"retiring",
	"retired",
	"discarded",
] as const satisfies readonly RestoreRunState[];

/** The states reached only once the restored copy exists and was read back. */
const RESTORE_RUN_RESTORED_STATES = [
	"restored",
	"awaiting_switch_approval",
	"switching",
	"switched",
	"awaiting_retire_approval",
	"retiring",
	"retired",
	"discarded",
] as const satisfies readonly RestoreRunState[];

/** The states reached only after the switch approval. */
const RESTORE_RUN_SWITCH_APPROVED_STATES = [
	"switching",
	"switched",
	"awaiting_retire_approval",
	"retiring",
	"retired",
] as const satisfies readonly RestoreRunState[];

/** The states reached only once traffic moved to the restored copy. */
const RESTORE_RUN_SWITCHED_STATES = ["switched", "awaiting_retire_approval", "retiring", "retired"] as const satisfies readonly RestoreRunState[];

/** The states reached only after the retire approval. */
const RESTORE_RUN_RETIRE_APPROVED_STATES = ["retiring", "retired"] as const satisfies readonly RestoreRunState[];

/** The final states that must say why in `outcome_reason`. */
const RESTORE_RUN_EXPLAINED_STATES = ["discarded", "failed", "refused", "abandoned"] as const satisfies readonly RestoreRunState[];

/** The shortest time the old copy is kept after a switch (R-27). */
export const RESTORE_KEEP_OLD_DAYS = 7;

// ── The drill vocabularies ───────────────────────────────────────────────────────────────────────

/** What started a drill: the policy's schedule, or a person or agent asking. */
export const DRILL_TRIGGERS = ["scheduled", "requested"] as const;
/** One drill trigger. */
export type DrillTrigger = (typeof DRILL_TRIGGERS)[number];

/**
 * A drill's state. The first three are LIVE (at most one per resource): scheduled and not yet due or
 * started, waiting on a person's approval (a drill creates a throwaway copy at a cost), and running. The
 * rest are final.
 */
export const DRILL_STATES = ["scheduled", "awaiting_approval", "running", "succeeded", "failed", "cancelled"] as const;
/** One drill state. */
export type DrillState = (typeof DRILL_STATES)[number];

/** The live drill states. */
export const DRILL_LIVE_STATES = ["scheduled", "awaiting_approval", "running"] as const satisfies readonly DrillState[];

/** The final drill states. */
export const DRILL_FINAL_STATES = ["succeeded", "failed", "cancelled"] as const satisfies readonly DrillState[];

/** A drill check's outcome. */
export const DRILL_CHECK_OUTCOMES = ["pass", "fail"] as const;

/** The receipt signature algorithms (packages/core/verify/receipt.go signs and verifies ed25519 only). */
export const RECEIPT_SIGNATURE_ALGORITHMS = ["ed25519"] as const;
/** One receipt signature algorithm. */
export type ReceiptSignatureAlgorithm = (typeof RECEIPT_SIGNATURE_ALGORITHMS)[number];

// ── Patterns and CHECK helpers ───────────────────────────────────────────────────────────────────

/** The system and staff actor ids (lib/authz/system-actor.ts), pinned as the activity log pins them. */
const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000001";
const STAFF_ACTOR = "00000000-0000-0000-0000-000000000002";

/** A receipt, backup or evidence id: an opaque token, never a URL or free text. */
const REF = "'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'";
/**
 * A cloud identity or storage location: an ARN, an Azure resource id, a Cloud SQL
 * `project:region:instance`, an `s3://bucket/prefix`. It refuses `@`, `?`, `=`, `%`, `&` and whitespace,
 * so a URL carrying a user, a password or a query string cannot be stored. Bounded to 500 characters
 * by `locationRef` (Postgres caps a regex repetition count at 255, so the bound is not in the pattern).
 */
const LOCATION_REF = "'^[A-Za-z0-9/][A-Za-z0-9_.:/+-]*$'";
/** A sha256 digest, lower-case hex. */
const SHA256 = "'^[0-9a-f]{64}$'";
/** verify.KeyID: the first 8 bytes of sha256(public key), lower-case hex. */
export const SIGNATURE_KEY_ID_PATTERN = "^[0-9a-f]{16}$";
/** A resource name as the clouds and Kubernetes accept it (DNS label). */
const DNS_LABEL = "'^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'";
/** A five-field cron line or a named schedule. Digits, `*`, `/`, `,` and `-` only. */
const CRON = "'^(@(hourly|daily|weekly|monthly)|[0-9*/,-]{1,20}( [0-9*/,-]{1,20}){4})$'";

/**
 * Renders a closed list as the body of a SQL `IN (…)`. The lists are this file's constants; each
 * member is re-checked here so nothing but a lower-case word can ever reach `sql.raw`.
 */
function inList(values: readonly string[]): string {
	for (const v of values) {
		if (!/^[a-z][a-z0-9_-]*$/.test(v)) throw new Error(`backups: ${v} is not a vocabulary word`);
	}
	return values.map((v) => `'${v}'`).join(", ");
}

/** A CHECK that `column` is NULL or one of `values`. */
function oneOf(name: string, column: string, values: readonly string[], nullable: boolean) {
	const body = `${column} IN (${inList(values)})`;
	return check(name, sql.raw(nullable ? `${column} IS NULL OR ${body}` : body));
}

/** A CHECK that a text column is NULL or one line of at most `max` characters. */
function oneLine(name: string, column: string, max: number) {
	return check(name, sql.raw(`${column} IS NULL OR (char_length(${column}) BETWEEN 1 AND ${max} AND ${column} !~ '[\\r\\n]')`));
}

/** A CHECK that a text column is NULL or matches a pattern literal. */
function matches(name: string, column: string, pattern: string) {
	return check(name, sql.raw(`${column} IS NULL OR ${column} ~ ${pattern}`));
}

/** A CHECK that a text column is NULL or a location reference of at most 500 characters. */
function locationRef(name: string, column: string) {
	return check(name, sql.raw(`${column} IS NULL OR (char_length(${column}) <= 500 AND ${column} ~ ${LOCATION_REF})`));
}

/** A CHECK that, in the listed states, `condition` holds. */
function inStates(name: string, states: readonly string[], condition: string) {
	return check(name, sql.raw(`state NOT IN (${inList(states)}) OR (${condition})`));
}

/**
 * The actor checks STD-07 and the activity log share, for the actor columns named with `prefix`:
 * kind and surface from the closed lists, the system and staff ids pinned, the free-text columns
 * bounded. `nullable` for an actor set only once its step happened (kind, id and via set together).
 */
function actorChecks(table: string, prefix: string, nullable: boolean) {
	const kind = `${prefix}actor_kind`;
	const id = `${prefix}actor_id`;
	const via = `${prefix}via`;
	const name = `${table}_${prefix}`;
	const checks = [
		oneOf(`${name}actor_kind`, kind, ACTOR_KINDS, nullable),
		oneOf(`${name}via`, via, EVENT_VIA, nullable),
		check(
			`${name}actor_kind_id`,
			sql.raw(
				`(${kind} IS DISTINCT FROM 'system' OR ${id} = '${SYSTEM_ACTOR}') AND (${kind} IS DISTINCT FROM 'staff' OR ${id} = '${STAFF_ACTOR}')`,
			),
		),
		check(`${name}client_len`, sql.raw(`char_length(${prefix}client) <= 200`)),
		check(`${name}credential_ref_len`, sql.raw(`char_length(${prefix}credential_ref) <= 200`)),
	];
	if (nullable) {
		checks.push(
			check(
				`${name}actor_set`,
				sql.raw(`(${kind} IS NULL) = (${id} IS NULL) AND (${kind} IS NULL) = (${via} IS NULL) AND (${kind} IS NOT NULL OR (${prefix}client IS NULL AND ${prefix}credential_ref IS NULL))`),
			),
		);
	}
	return checks;
}

/**
 * The resource checks every table shares: the kind from its list, a database row names no cluster or
 * volume, a cluster row names no database, a volume names its namespace (and at most one claim in it),
 * the copied provider and name are well formed, and the method is one the kind can use.
 */
function resourceChecks(table: string) {
	return [
		oneOf(`${table}_resource_kind`, "resource_kind", BACKUP_RESOURCE_KINDS, false),
		check(
			`${table}_resource_shape`,
			sql.raw(
				`(resource_kind = 'database' AND cluster_id IS NULL AND volume_namespace IS NULL)` +
					` OR (resource_kind = 'volume' AND database_id IS NULL AND volume_namespace IS NOT NULL)` +
					` OR (resource_kind = 'cluster_state' AND database_id IS NULL AND volume_namespace IS NULL)`,
			),
		),
		check(`${table}_volume_claim_needs_namespace`, sql.raw(`volume_claim IS NULL OR volume_namespace IS NOT NULL`)),
		matches(`${table}_volume_namespace_format`, "volume_namespace", DNS_LABEL),
		check(`${table}_volume_claim_format`, sql.raw(`volume_claim IS NULL OR volume_claim ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'`)),
		check(`${table}_provider`, sql.raw(`provider ~ '^[a-z][a-z0-9_-]{0,39}$'`)),
		check(`${table}_resource_name`, sql.raw(`char_length(resource_name) BETWEEN 1 AND 253 AND resource_name !~ '[\\r\\n]'`)),
		oneOf(`${table}_method`, "method", BACKUP_METHODS, false),
		check(
			`${table}_method_fits_kind`,
			sql.raw(
				BACKUP_RESOURCE_KINDS.map((kind) => `(resource_kind = ${inList([kind])} AND method IN (${inList(BACKUP_METHODS_BY_KIND[kind])}))`).join(" OR "),
			),
		),
	];
}

const ts = () => timestamp({ withTimezone: true }).defaultNow().notNull();
const at = () => timestamp({ withTimezone: true });

// The protected resource, shared by the three tables. Required on insert (the bind trigger); SET NULL
// when the resource is deleted, so the history stays readable.
const databaseRef = () => uuid().references(() => projectDatabases.id, { onDelete: "set null" });
const clusterRef = () => uuid().references(() => projectCluster.id, { onDelete: "set null" });

/** The unique key of one source resource over the live or active rows: a database, or a cluster's scope. */
function resourceKeyIndexes(table: string, where: string) {
	return [
		uniqueIndex(`uq_${table}_database`).on(sql.raw("database_id")).where(sql.raw(`database_id IS NOT NULL AND (${where})`)),
		uniqueIndex(`uq_${table}_cluster_scope`)
			.on(sql.raw("cluster_id"), sql.raw("resource_kind"), sql.raw("coalesce(volume_namespace, '')"), sql.raw("coalesce(volume_claim, '')"))
			.where(sql.raw(`cluster_id IS NOT NULL AND (${where})`)),
	];
}

export const backupPolicies = pgTable(
	"backup_policies",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		resource_kind: text().$type<BackupResourceKind>().notNull(),
		database_id: databaseRef(),
		cluster_id: clusterRef(),
		// For `volume`: the namespace whose claims are backed up, and optionally one claim in it.
		volume_namespace: text(),
		volume_claim: text(),
		// Copied when the policy is set, so it still names its resource after the resource row is gone.
		provider: text().notNull(),
		resource_name: text().notNull(),
		method: text().$type<BackupMethod>().notNull(),
		// When a copy is taken. NULL for the continuous (PITR) methods, which take no scheduled copy here.
		schedule: text(),
		// How long copies are kept, and for the PITR methods how far back a point-in-time restore reaches.
		retention_days: integer().notNull(),
		pitr_window_days: integer(),
		// Where copies live, as a REFERENCE (bucket and prefix, vault, or the cloud's own backup store).
		// NULL: the cloud's managed store, which has no address of its own. Never a key or a URL with a user.
		storage_ref: text(),
		// The store refuses deletes for the retention period (Object Lock, a locked vault).
		storage_immutable: boolean().default(false).notNull(),
		// What the policy asks of the resource: deletion protection, and a final copy on delete. The
		// Restorable badge reads the resource's actual state, not these.
		deletion_protection: boolean().default(false).notNull(),
		final_snapshot_on_delete: boolean().default(true).notNull(),
		// How often a restore drill runs. NULL: drills are off for this resource. The next one is due at
		// `next_drill_due_at`, which the drill scheduler advances.
		drill_interval_days: integer(),
		next_drill_due_at: at(),
		state: text().$type<BackupPolicyState>().default("active").notNull(),
		removed_at: at(),
		// ── Who set it last (STD-07, DECISIONS A-32), with the same meaning as deployment_events ─────
		actor_kind: text().$type<ActorKind>().notNull(),
		actor_id: uuid().notNull(),
		via: text().$type<EventVia>().notNull(),
		client: text(),
		credential_ref: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("backup_policies_org_id_present", sql`${t.org_id} IS NOT NULL`),
		...resourceChecks("backup_policies"),
		oneOf("backup_policies_state", "state", BACKUP_POLICY_STATES, false),
		matches("backup_policies_schedule_format", "schedule", CRON),
		// A PITR method has a window and no schedule; a scheduled method has a schedule and no window.
		check(
			"backup_policies_pitr_or_schedule",
			sql.raw(
				`(method IN (${inList(BACKUP_PITR_METHODS)}) AND pitr_window_days IS NOT NULL AND schedule IS NULL)` +
					` OR (method NOT IN (${inList(BACKUP_PITR_METHODS)}) AND pitr_window_days IS NULL AND schedule IS NOT NULL)`,
			),
		),
		check("backup_policies_retention_days", sql`${t.retention_days} BETWEEN 1 AND 3650`),
		check("backup_policies_pitr_window_days", sql`${t.pitr_window_days} IS NULL OR (${t.pitr_window_days} BETWEEN 1 AND 35 AND ${t.pitr_window_days} <= ${t.retention_days})`),
		locationRef("backup_policies_storage_ref_format", "storage_ref"),
		check("backup_policies_drill_interval_days", sql`${t.drill_interval_days} IS NULL OR ${t.drill_interval_days} BETWEEN 1 AND 366`),
		// An active policy with drills on says when the next one is due; drills off name no due date.
		check(
			"backup_policies_drill_due",
			sql`(${t.drill_interval_days} IS NOT NULL OR ${t.next_drill_due_at} IS NULL) AND (${t.state} <> 'active' OR ${t.drill_interval_days} IS NULL OR ${t.next_drill_due_at} IS NOT NULL)`,
		),
		check("backup_policies_removed_at", sql`(${t.state} = 'removed') = (${t.removed_at} IS NOT NULL)`),
		...actorChecks("backup_policies", "", false),
		// One policy per resource that is not removed.
		...resourceKeyIndexes("backup_policies", "state <> 'removed'"),
		// "Drills due or overdue in this org", soonest first.
		index("idx_backup_policies_drill_due")
			.on(t.org_id, t.next_drill_due_at, t.id)
			.where(sql`${t.state} = 'active' AND ${t.next_drill_due_at} IS NOT NULL`),
		index("idx_backup_policies_environment").on(t.environment_id, t.resource_kind, t.resource_name, t.id),
	],
);

export const restoreRuns = pgTable(
	"restore_runs",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// The policy whose copies this restores from, when there is one. SET NULL keeps the run.
		policy_id: uuid().references(() => backupPolicies.id, { onDelete: "set null" }),
		// ── The SOURCE: what is restored ────────────────────────────────────────────────────────
		resource_kind: text().$type<BackupResourceKind>().notNull(),
		database_id: databaseRef(),
		cluster_id: clusterRef(),
		volume_namespace: text(),
		volume_claim: text(),
		provider: text().notNull(),
		resource_name: text().notNull(),
		method: text().$type<BackupMethod>().notNull(),
		// ── The POINT: a time inside the window as it was read when the run was asked for, or a backup ──
		point_kind: text().$type<RestorePointKind>().notNull(),
		target_time: at(),
		backup_ref: text(),
		window_earliest: at(),
		window_latest: at(),
		window_read_at: at(),
		// ── The RESTORED COPY: always a new resource, next to the original (A-47) ──────────────────
		// The name planned (`<db>-restored-<ts>`), then the identity and the recovered point AS READ BACK
		// from the cloud once it exists, and its database row when the restore created one.
		restored_name: text().notNull(),
		restored_ref: text(),
		restored_point_at: at(),
		restored_read_at: at(),
		restored_database_id: uuid().references(() => projectDatabases.id, { onDelete: "set null" }),
		// ── Step 1, RESTORE: the plan the approval binds, the approval, the job and the times ─────
		plan_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		plan_digest: text(),
		// No foreign keys on approvals: they live in the approval tables of their kind, as
		// deployment_events.approval_id. Each is immutable once given.
		approval_id: uuid(),
		approved_at: at(),
		restore_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		started_at: at(),
		restored_at: at(),
		// ── Step 2, SWITCH: a second reviewed change that points the bindings at the restored copy ──
		switch_plan_digest: text(),
		switch_approval_id: uuid(),
		switch_approved_at: at(),
		switch_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		switched_at: at(),
		// The cloud identity of what the switch replaced: the old copy, kept until `retire_after`.
		replaced_ref: text(),
		switch_actor_kind: text().$type<ActorKind>(),
		switch_actor_id: uuid(),
		switch_via: text().$type<EventVia>(),
		switch_client: text(),
		switch_credential_ref: text(),
		// ── Step 3, RETIRE: the old copy is kept until `retire_after` (≥ 7 days after the switch) ──
		retire_after: at(),
		retire_approval_id: uuid(),
		retire_approved_at: at(),
		retire_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		retired_at: at(),
		retire_actor_kind: text().$type<ActorKind>(),
		retire_actor_id: uuid(),
		retire_via: text().$type<EventVia>(),
		retire_client: text(),
		retire_credential_ref: text(),
		state: text().$type<RestoreRunState>().default("planning").notNull(),
		finished_at: at(),
		// One line saying why it ended as it did (required for discarded, failed, refused, abandoned),
		// or what a live step is waiting on.
		outcome_reason: text(),
		// ── Who asked (STD-07, DECISIONS A-32), the same columns and meaning as deployment_events ─────
		actor_kind: text().$type<ActorKind>().notNull(),
		actor_id: uuid().notNull(),
		via: text().$type<EventVia>().notNull(),
		client: text(),
		credential_ref: text(),
		command_id: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("restore_runs_org_id_present", sql`${t.org_id} IS NOT NULL`),
		...resourceChecks("restore_runs"),
		oneOf("restore_runs_point_kind", "point_kind", RESTORE_POINT_KINDS, false),
		oneOf("restore_runs_state", "state", RESTORE_RUN_STATES, false),
		// A point in time names the time and the window it was checked against, and lies inside it; a
		// backup restore names the backup. A time outside the window is refused here.
		check(
			"restore_runs_point",
			sql`(${t.point_kind} = 'point_in_time' AND ${t.target_time} IS NOT NULL AND ${t.backup_ref} IS NULL AND ${t.window_earliest} IS NOT NULL AND ${t.window_latest} IS NOT NULL AND ${t.window_read_at} IS NOT NULL AND ${t.target_time} BETWEEN ${t.window_earliest} AND ${t.window_latest})
			 OR (${t.point_kind} = 'backup' AND ${t.backup_ref} IS NOT NULL AND ${t.target_time} IS NULL)`,
		),
		check("restore_runs_window_order", sql`${t.window_earliest} IS NULL OR ${t.window_latest} IS NULL OR ${t.window_earliest} <= ${t.window_latest}`),
		check("restore_runs_window_pair", sql`(${t.window_earliest} IS NULL) = (${t.window_latest} IS NULL) AND (${t.window_earliest} IS NULL) = (${t.window_read_at} IS NULL)`),
		matches("restore_runs_backup_ref", "backup_ref", REF),
		matches("restore_runs_restored_name", "restored_name", DNS_LABEL),
		locationRef("restore_runs_restored_ref", "restored_ref"),
		locationRef("restore_runs_replaced_ref", "replaced_ref"),
		matches("restore_runs_plan_digest", "plan_digest", SHA256),
		matches("restore_runs_switch_plan_digest", "switch_plan_digest", SHA256),
		check("restore_runs_restored_read_pair", sql`(${t.restored_ref} IS NULL) = (${t.restored_read_at} IS NULL)`),
		// Three SEPARATE approvals (R-27): no approval may stand for two steps.
		check(
			"restore_runs_approvals_distinct",
			sql`${t.switch_approval_id} IS DISTINCT FROM ${t.approval_id} OR ${t.switch_approval_id} IS NULL`,
		),
		check(
			"restore_runs_retire_approval_distinct",
			sql`${t.retire_approval_id} IS NULL OR (${t.retire_approval_id} IS DISTINCT FROM ${t.approval_id} AND ${t.retire_approval_id} IS DISTINCT FROM ${t.switch_approval_id})`,
		),
		check("restore_runs_approved_at_pair", sql`${t.approved_at} IS NULL OR ${t.approval_id} IS NOT NULL`),
		check("restore_runs_switch_approved_at_pair", sql`${t.switch_approved_at} IS NULL OR ${t.switch_approval_id} IS NOT NULL`),
		check("restore_runs_retire_approved_at_pair", sql`${t.retire_approved_at} IS NULL OR ${t.retire_approval_id} IS NOT NULL`),
		// Each waiting state names the approval it waits on.
		check("restore_runs_awaiting_names_approval", sql`${t.state} <> 'awaiting_approval' OR ${t.approval_id} IS NOT NULL`),
		check(
			"restore_runs_awaiting_switch_names_approval",
			sql`${t.state} <> 'awaiting_switch_approval' OR (${t.switch_approval_id} IS NOT NULL AND ${t.switch_plan_digest} IS NOT NULL)`,
		),
		check("restore_runs_awaiting_retire_names_approval", sql`${t.state} <> 'awaiting_retire_approval' OR ${t.retire_approval_id} IS NOT NULL`),
		// Each step's states carry that step's facts.
		inStates("restore_runs_approved_states", RESTORE_RUN_APPROVED_STATES, "approval_id IS NOT NULL AND approved_at IS NOT NULL AND plan_digest IS NOT NULL"),
		inStates("restore_runs_started_states", RESTORE_RUN_STARTED_STATES, "started_at IS NOT NULL"),
		check("restore_runs_started_after_approved", sql`${t.started_at} IS NULL OR (${t.approved_at} IS NOT NULL AND ${t.approved_at} <= ${t.started_at})`),
		inStates("restore_runs_restored_states", RESTORE_RUN_RESTORED_STATES, "restored_at IS NOT NULL AND restored_ref IS NOT NULL"),
		check("restore_runs_restored_after_started", sql`${t.restored_at} IS NULL OR (${t.started_at} IS NOT NULL AND ${t.started_at} <= ${t.restored_at})`),
		inStates(
			"restore_runs_switch_approved_states",
			RESTORE_RUN_SWITCH_APPROVED_STATES,
			"switch_approval_id IS NOT NULL AND switch_approved_at IS NOT NULL AND switch_plan_digest IS NOT NULL",
		),
		check("restore_runs_switch_after_restored", sql`${t.switch_approved_at} IS NULL OR (${t.restored_at} IS NOT NULL AND ${t.restored_at} <= ${t.switch_approved_at})`),
		inStates(
			"restore_runs_switched_states",
			RESTORE_RUN_SWITCHED_STATES,
			"switched_at IS NOT NULL AND replaced_ref IS NOT NULL AND retire_after IS NOT NULL AND switch_actor_kind IS NOT NULL",
		),
		check("restore_runs_switched_after_approved", sql`${t.switched_at} IS NULL OR (${t.switch_approved_at} IS NOT NULL AND ${t.switch_approved_at} <= ${t.switched_at})`),
		// The old copy is kept at least 7 days after the switch (R-27), and retired only after that.
		check(
			"restore_runs_keep_old_copy",
			sql.raw(`retire_after IS NULL OR (switched_at IS NOT NULL AND retire_after >= switched_at + interval '${RESTORE_KEEP_OLD_DAYS} days')`),
		),
		inStates("restore_runs_retire_approved_states", RESTORE_RUN_RETIRE_APPROVED_STATES, "retire_approval_id IS NOT NULL AND retire_approved_at IS NOT NULL"),
		check("restore_runs_retire_after_keep", sql`${t.retire_approved_at} IS NULL OR (${t.retire_after} IS NOT NULL AND ${t.retire_approved_at} >= ${t.retire_after})`),
		check("restore_runs_retired", sql`(${t.state} = 'retired') = (${t.retired_at} IS NOT NULL) AND (${t.state} <> 'retired' OR ${t.retire_actor_kind} IS NOT NULL)`),
		check("restore_runs_retired_after_approved", sql`${t.retired_at} IS NULL OR ${t.retired_at} >= ${t.retire_approved_at}`),
		// A discard throws away a restored copy that was never switched to.
		check("restore_runs_discarded", sql`${t.state} <> 'discarded' OR (${t.restored_at} IS NOT NULL AND ${t.switched_at} IS NULL)`),
		// finished_at is set exactly when the run is final.
		check("restore_runs_finished_when_final", sql.raw(`(state IN (${inList(RESTORE_RUN_LIVE_STATES)})) = (finished_at IS NULL)`)),
		check("restore_runs_started_before_finished", sql`${t.started_at} IS NULL OR ${t.finished_at} IS NULL OR ${t.started_at} <= ${t.finished_at}`),
		inStates("restore_runs_outcome_reason_required", RESTORE_RUN_EXPLAINED_STATES, "outcome_reason IS NOT NULL"),
		oneLine("restore_runs_outcome_reason", "outcome_reason", 300),
		...actorChecks("restore_runs", "", false),
		check("restore_runs_command_id_len", sql`char_length(${t.command_id}) <= 200`),
		...actorChecks("restore_runs", "switch_", true),
		...actorChecks("restore_runs", "retire_", true),
		// One live restore per source resource.
		...resourceKeyIndexes("restore_runs", `state IN (${inList(RESTORE_RUN_LIVE_STATES)})`),
		// "This resource's restores, newest first", keyset on (created_at, id). NULLS FIRST is what a bare
		// `ORDER BY … DESC` means; drizzle's `.desc()` alone emits NULLS LAST (#7539).
		index("idx_restore_runs_database").on(t.database_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		index("idx_restore_runs_cluster").on(t.cluster_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// The same per environment: the history of a resource that was deleted.
		index("idx_restore_runs_environment").on(t.environment_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// "Runs waiting on a person in this org", newest first.
		index("idx_restore_runs_waiting")
			.on(t.org_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst())
			.where(sql.raw(`state IN (${inList(RESTORE_RUN_WAITING_STATES)})`)),
		// "Old copies due for retirement", soonest first.
		index("idx_restore_runs_retire_due").on(t.org_id, t.retire_after, t.id).where(sql`${t.state} = 'switched'`),
	],
);

export const restoreDrills = pgTable(
	"restore_drills",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// The policy that scheduled it, or whose copies it tested. SET NULL keeps the drill.
		policy_id: uuid().references(() => backupPolicies.id, { onDelete: "set null" }),
		// ── What was restored ────────────────────────────────────────────────────────────────────
		resource_kind: text().$type<BackupResourceKind>().notNull(),
		database_id: databaseRef(),
		cluster_id: clusterRef(),
		volume_namespace: text(),
		volume_claim: text(),
		provider: text().notNull(),
		resource_name: text().notNull(),
		method: text().$type<BackupMethod>().notNull(),
		trigger_kind: text().$type<DrillTrigger>().notNull(),
		// When a scheduled drill is due. A requested drill is due when asked.
		due_at: at(),
		state: text().$type<DrillState>().default("scheduled").notNull(),
		// The approval a drill needs where it creates a throwaway copy at a cost (production).
		approval_id: uuid(),
		approved_at: at(),
		job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		// The point restored (the latest, as read back) or the backup restored, and the throwaway copy:
		// its name, its cloud identity as read back, and when it was deleted (a drill leaves nothing).
		restored_point_at: at(),
		backup_ref: text(),
		drill_instance_name: text(),
		drill_instance_ref: text(),
		drill_instance_deleted_at: at(),
		// The checks that ran against the copy, as references (the output is in the receipt).
		checks: jsonb().$type<RestoreDrillCheck[]>().default([]).notNull(),
		// Time to restore, in seconds: from the restore request to the copy answering.
		restore_seconds: integer(),
		started_at: at(),
		finished_at: at(),
		// ── The signed RECEIPT: reference, digest, and the signing key's id and algorithm ─────────
		// The key id resolves through org_signing_key.key_id (or the platform key's published id). The
		// signature itself is inside the receipt; no private key material is ever sent to the console.
		receipt_ref: text(),
		receipt_digest: text(),
		signature_key_id: text(),
		signature_algorithm: text().$type<ReceiptSignatureAlgorithm>(),
		// One line saying why it failed or was cancelled.
		outcome_reason: text(),
		// ── Who asked (STD-07): the system actor for a scheduled drill ───────────────────────────
		actor_kind: text().$type<ActorKind>().notNull(),
		actor_id: uuid().notNull(),
		via: text().$type<EventVia>().notNull(),
		client: text(),
		credential_ref: text(),
		command_id: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("restore_drills_org_id_present", sql`${t.org_id} IS NOT NULL`),
		...resourceChecks("restore_drills"),
		oneOf("restore_drills_trigger_kind", "trigger_kind", DRILL_TRIGGERS, false),
		oneOf("restore_drills_state", "state", DRILL_STATES, false),
		oneOf("restore_drills_signature_algorithm", "signature_algorithm", RECEIPT_SIGNATURE_ALGORITHMS, true),
		check("restore_drills_scheduled_due", sql`${t.trigger_kind} <> 'scheduled' OR ${t.due_at} IS NOT NULL`),
		check("restore_drills_scheduled_by_system", sql.raw(`trigger_kind <> 'scheduled' OR (actor_kind = 'system' AND actor_id = '${SYSTEM_ACTOR}' AND via = 'schedule')`)),
		matches("restore_drills_backup_ref", "backup_ref", REF),
		matches("restore_drills_instance_name", "drill_instance_name", DNS_LABEL),
		locationRef("restore_drills_instance_ref", "drill_instance_ref"),
		matches("restore_drills_receipt_ref", "receipt_ref", REF),
		matches("restore_drills_receipt_digest", "receipt_digest", SHA256),
		matches("restore_drills_signature_key_id", "signature_key_id", `'${SIGNATURE_KEY_ID_PATTERN}'`),
		// A receipt is always signed: reference, digest, key id and algorithm come together.
		check(
			"restore_drills_receipt_signed",
			sql`(${t.receipt_ref} IS NULL) = (${t.receipt_digest} IS NULL) AND (${t.receipt_ref} IS NULL) = (${t.signature_key_id} IS NULL) AND (${t.receipt_ref} IS NULL) = (${t.signature_algorithm} IS NULL)`,
		),
		check("restore_drills_approved_at_pair", sql`${t.approved_at} IS NULL OR ${t.approval_id} IS NOT NULL`),
		check("restore_drills_awaiting_names_approval", sql`${t.state} <> 'awaiting_approval' OR ${t.approval_id} IS NOT NULL`),
		check("restore_drills_started", sql`${t.state} NOT IN ('running', 'succeeded', 'failed') OR ${t.started_at} IS NOT NULL`),
		check("restore_drills_started_after_approved", sql`${t.approved_at} IS NULL OR ${t.started_at} IS NULL OR ${t.approved_at} <= ${t.started_at}`),
		check("restore_drills_finished_when_final", sql.raw(`(state IN (${inList(DRILL_FINAL_STATES)})) = (finished_at IS NOT NULL)`)),
		check("restore_drills_started_before_finished", sql`${t.started_at} IS NULL OR ${t.finished_at} IS NULL OR ${t.started_at} <= ${t.finished_at}`),
		check("restore_drills_restore_seconds", sql`${t.restore_seconds} IS NULL OR ${t.restore_seconds} BETWEEN 0 AND 604800`),
		// The checks: an array of at most 50 references (16 KiB in all), each with a check name and a known
		// outcome. A jsonpath filter on a missing key is unknown, which a bare CHECK passes, so each part is
		// `IS TRUE`.
		check(
			"restore_drills_checks_shape",
			sql.raw(
				`(jsonb_typeof(checks) = 'array' AND jsonb_array_length(checks) <= 50 AND octet_length(checks::text) <= 16384) IS TRUE AND (NOT jsonb_path_exists(checks, '$[*] ? (!(@.type() == "object") || !(exists(@.check)) || !(exists(@.outcome)) || !(@.check.type() == "string") || !(@.outcome == "pass" || @.outcome == "fail"))')) IS TRUE`,
			),
		),
		// A succeeded drill restored something, ran at least one check, every check passed, the copy is
		// gone, and the receipt is signed. That is what lets the Restorable badge go green.
		check(
			"restore_drills_succeeded",
			sql.raw(
				`state <> 'succeeded' OR ((receipt_ref IS NOT NULL AND restore_seconds IS NOT NULL AND drill_instance_deleted_at IS NOT NULL AND (restored_point_at IS NOT NULL OR backup_ref IS NOT NULL) AND jsonb_array_length(checks) >= 1) IS TRUE AND (NOT jsonb_path_exists(checks, '$[*] ? (@.outcome != "pass")')) IS TRUE)`,
			),
		),
		check("restore_drills_reason_required", sql`${t.state} NOT IN ('failed', 'cancelled') OR ${t.outcome_reason} IS NOT NULL`),
		oneLine("restore_drills_outcome_reason", "outcome_reason", 300),
		...actorChecks("restore_drills", "", false),
		check("restore_drills_command_id_len", sql`char_length(${t.command_id}) <= 200`),
		// One live drill per resource ("a drill is already running").
		...resourceKeyIndexes("restore_drills", `state IN (${inList(DRILL_LIVE_STATES)})`),
		// "Drills due or overdue in this org", soonest first.
		index("idx_restore_drills_due").on(t.org_id, t.due_at, t.id).where(sql`${t.state} = 'scheduled'`),
		// "This resource's drills, newest first" (the drill history with receipts), keyset on (created_at, id).
		index("idx_restore_drills_database").on(t.database_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		index("idx_restore_drills_cluster").on(t.cluster_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		index("idx_restore_drills_environment").on(t.environment_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// "Drills waiting on a person in this org".
		index("idx_restore_drills_waiting")
			.on(t.org_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst())
			.where(sql`${t.state} = 'awaiting_approval'`),
	],
);
