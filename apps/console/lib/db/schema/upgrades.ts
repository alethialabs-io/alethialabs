// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cluster upgrade tables (GP-D7-06, #10691): the record of a staged, approved cluster upgrade.
//
//  1. cluster_upgrade_runs   — one row per upgrade of one cluster: from which version (as READ BACK
//                              from the cloud) to which version (and where the offer came from), who
//                              asked and through what, the pre-flight receipt and its findings (as
//                              references), the approval it waits on or received, state and times,
//                              the receipt when done, and the outcome (succeeded, refused, abandoned,
//                              rolled back, failed).
//  2. cluster_upgrade_stages — the run's stages in order (control plane, cloud add-ons, node OS, each
//                              node pool, Alethia add-ons, verify): state, times, the job that ran it,
//                              progress, the version it reached AS READ BACK, and a one-line reason.
//
// HISTORY IS KEPT, BY THE DATABASE. A run is never updated away: its identity (cluster, versions and
// their sources, requester, kind) is immutable, its approval and digests are immutable once approved,
// and a finished run is frozen except for the one transition succeeded → rolled_back. A RETRY IS A NEW
// ATTEMPT ROW of the failed stage inside the same run (attempt 2, 3, …), not a new run: the run binds
// one target, one plan digest and one approval, and a retry changes none of them, so it stays under
// them while every failed attempt keeps its own row. Anything that changes the target or the digests
// ends the run and starts a new one. A rollback is a new run of kind `rollback` naming the run it
// undoes. Neither table can be deleted from directly: rows go only with their environment or project
// (cluster_upgrade_keep_history in programmables.sql).
//
// THE CLOSED SETS. The read-back vocabularies (state, drift, support source, method) are the Go
// reader's (packages/core/upgrade/readback): tests/lib/db/upgrades-vocabulary.test.ts holds each list
// below equal to the fixture packages/core/upgrade/readback/testdata/vocabulary.json, which a Go test
// writes from the reader, and to the console's read-back parser (lib/clusters/version-readback.ts).
// The run and stage vocabularies (kind, state, pre-flight outcome) have no Go side yet; the executor
// and pre-flight lanes add their Go constants to that fixture. Text + CHECK, not pgEnum, so a
// vocabulary change is a constraint swap, never an ALTER TYPE.
//
// WHAT IS NOT STORED. No plan output, no pre-flight report body, no manifest, no log: the plan and the
// pre-flight receipt are referenced by id and sha256 digest, each finding by check, outcome, code and
// the object it names. A stage's reason is one bounded line.
//
// ON DELETE. The project and the environment CASCADE: the history's home is the environment, and it
// goes with it (as deployments do). The CLUSTER is SET NULL: a cluster torn down and rebuilt keeps its
// environment's upgrade history readable, with the provider and cluster name copied onto the run. A
// live run whose cluster is deleted is ended as `abandoned` by the same trigger. Jobs are SET NULL
// (the job row may be pruned; the run and stage stay).
//
// RETENTION. As long as the environment. There is no pruner: an upgrade is a handful of rows per
// cluster per year, and the history is the reason the tables exist.
//
// TENANCY. Every table carries `org_id`, kept equal to the parent's by triggers in programmables.sql
// (runs from their project, stages from their run; a project that changes org takes its runs and
// their stages). `<table>_org_id_present` makes NULL unstorable. A bind trigger keeps the environment
// in the project and the cluster in that environment. Row security: org-bounded reads; the app role
// writes nothing (the upgrade executor writes on the service role).

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	check,
	date,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
// Relative, not "@/": a value import the drizzle-kit and migrate tooling must resolve without path aliases.
import { ACTOR_KINDS, type ActorKind, EVENT_VIA, type EventVia } from "../../events/kinds";
import type { UpgradePreflightFinding } from "@/types/jsonb.types";
import { jobs } from "./jobs";
import { projectCluster } from "./project-components";
import { projectEnvironments } from "./project-environments";
import { projects } from "./projects";

// ── The read-back vocabularies (packages/core/upgrade/readback), in Go's order ─────────────────────

/** readback.State: whether a version was read. */
export const READBACK_STATES = ["read", "not_read"] as const;
/** One read-back state. */
export type ReadbackState = (typeof READBACK_STATES)[number];

/** readback.DriftStatus: the applied version against the running one. */
export const READBACK_DRIFT_STATUSES = ["none", "ahead", "behind", "unpinned", "unknown"] as const;
/** One drift status. */
export type ReadbackDriftStatus = (typeof READBACK_DRIFT_STATUSES)[number];

/** readback.SupportSource: where a date (and here, an offered version) came from. */
export const READBACK_SUPPORT_SOURCES = ["provider_api", "dated_table"] as const;
/** One support source. */
export type ReadbackSupportSource = (typeof READBACK_SUPPORT_SOURCES)[number];

/** readback Result.Method: the API that answered, per provider, in Read's order. */
export const READBACK_METHODS = ["eks-api", "aks-arm", "gke-api", "talos-kube-api"] as const;
/** One read-back method. */
export type ReadbackMethod = (typeof READBACK_METHODS)[number];

// ── The run and stage vocabularies (no Go side yet; see the header) ───────────────────────────────

/** What a run does: one minor hop, a patch, a node image refresh, or undoing an earlier run. */
export const UPGRADE_RUN_KINDS = ["minor", "patch", "node_image", "rollback"] as const;
/** One run kind. */
export type UpgradeRunKind = (typeof UPGRADE_RUN_KINDS)[number];

/**
 * A run's state. The first six are LIVE (at most one per cluster): pre-flight running, waiting for a
 * person's approval, approved and not yet started, rolling, paused between stages by a person, and
 * stopped because a stage failed (waiting for retry, roll back or abandon). The rest are final and are
 * the run's outcome.
 */
export const UPGRADE_RUN_STATES = [
	"preflight",
	"awaiting_approval",
	"approved",
	"running",
	"paused",
	"stopped",
	"succeeded",
	"failed",
	"refused",
	"abandoned",
	"rolled_back",
] as const;
/** One run state. */
export type UpgradeRunState = (typeof UPGRADE_RUN_STATES)[number];

/** The live states: the partial unique index allows one such run per cluster. */
export const UPGRADE_RUN_LIVE_STATES = [
	"preflight",
	"awaiting_approval",
	"approved",
	"running",
	"paused",
	"stopped",
] as const satisfies readonly UpgradeRunState[];

/** The live states in which the run waits on a person: an approval, a resume, or a retry decision. */
export const UPGRADE_RUN_WAITING_STATES = ["awaiting_approval", "paused", "stopped"] as const satisfies readonly UpgradeRunState[];

/** The states a run reaches only after a person approved it. */
const UPGRADE_RUN_APPROVED_STATES = [
	"approved",
	"running",
	"paused",
	"stopped",
	"succeeded",
	"rolled_back",
] as const satisfies readonly UpgradeRunState[];

/** The states a run reaches only after its first stage started. */
const UPGRADE_RUN_STARTED_STATES = ["running", "paused", "stopped", "succeeded", "rolled_back"] as const satisfies readonly UpgradeRunState[];

/** The final states that must say why in `outcome_reason`. */
const UPGRADE_RUN_EXPLAINED_STATES = ["failed", "refused", "abandoned"] as const satisfies readonly UpgradeRunState[];

/** A stage's kind, in the order the design runs them. */
export const UPGRADE_STAGE_KINDS = [
	"control_plane",
	"cloud_add_ons",
	"node_os",
	"node_pool",
	"alethia_add_ons",
	"verify",
] as const;
/** One stage kind. */
export type UpgradeStageKind = (typeof UPGRADE_STAGE_KINDS)[number];

/** The stage kinds that move a version, so a succeeded one must carry a read-back. */
const UPGRADE_STAGE_VERSIONED_KINDS = ["control_plane", "node_os", "node_pool"] as const satisfies readonly UpgradeStageKind[];

/** A stage's state. `refused`: a re-check before it started failed. `cancelled`: its run ended first. */
export const UPGRADE_STAGE_STATES = ["pending", "running", "succeeded", "failed", "skipped", "refused", "cancelled"] as const;
/** One stage state. */
export type UpgradeStageState = (typeof UPGRADE_STAGE_STATES)[number];

/** The final stage states. */
export const UPGRADE_STAGE_FINAL_STATES = ["succeeded", "failed", "skipped", "refused", "cancelled"] as const satisfies readonly UpgradeStageState[];

/** A pre-flight finding's outcome: `block` stops the request, `warn` needs a named acknowledgement. */
export const UPGRADE_PREFLIGHT_OUTCOMES = ["pass", "warn", "block"] as const;
/** One pre-flight outcome. */
export type UpgradePreflightOutcome = (typeof UPGRADE_PREFLIGHT_OUTCOMES)[number];

/** The system and staff actor ids (lib/authz/system-actor.ts), pinned as the activity log pins them. */
const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000001";
const STAFF_ACTOR = "00000000-0000-0000-0000-000000000002";

/** A Kubernetes version as the reader normalises it: no leading "v", a cloud suffix allowed. */
const K8S_VERSION = "'^[0-9]{1,3}\\.[0-9]{1,3}(\\.[0-9]{1,4})?([-+][0-9A-Za-z.+_-]{1,60})?$'";
/** A receipt or evidence id: an opaque token, never a URL or free text. */
const REF = "'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$'";
/** A sha256 digest, lower-case hex. */
const SHA256 = "'^[0-9a-f]{64}$'";

/**
 * Renders a closed list as the body of a SQL `IN (…)`. The lists are this file's constants; each
 * member is re-checked here so nothing but a lower-case word can ever reach `sql.raw`.
 */
function inList(values: readonly string[]): string {
	for (const v of values) {
		if (!/^[a-z][a-z0-9_-]*$/.test(v)) throw new Error(`upgrades: ${v} is not a vocabulary word`);
	}
	return values.map((v) => `'${v}'`).join(", ");
}

/** A CHECK that `column` is NULL or one of `values`. */
function oneOf(name: string, column: string, values: readonly string[], nullable: boolean) {
	const body = `${column} IN (${inList(values)})`;
	return check(name, sql.raw(nullable ? `${column} IS NULL OR ${body}` : body));
}

/** A CHECK bounding a text column's length (NULL passes). */
function maxLen(name: string, column: string, max: number) {
	return check(name, sql.raw(`char_length(${column}) <= ${max}`));
}

/** A CHECK that a text column is NULL or one line of at most `max` characters. */
function oneLine(name: string, column: string, max: number) {
	return check(name, sql.raw(`${column} IS NULL OR (char_length(${column}) BETWEEN 1 AND ${max} AND ${column} !~ '[\\r\\n]')`));
}

/** A CHECK that a text column is NULL or matches a pattern literal. */
function matches(name: string, column: string, pattern: string) {
	return check(name, sql.raw(`${column} IS NULL OR ${column} ~ ${pattern}`));
}

/**
 * The actor checks STD-07 and the activity log share: kind and surface from the closed lists, the
 * system and staff ids pinned. `nullable` for a table where the actor is optional (set together).
 */
function actorChecks(table: string, nullable = false) {
	return [
		oneOf(`${table}_actor_kind`, "actor_kind", ACTOR_KINDS, nullable),
		oneOf(`${table}_via`, "via", EVENT_VIA, nullable),
		check(
			`${table}_actor_kind_id`,
			sql.raw(
				`(actor_kind IS DISTINCT FROM 'system' OR actor_id = '${SYSTEM_ACTOR}') AND (actor_kind IS DISTINCT FROM 'staff' OR actor_id = '${STAFF_ACTOR}')`,
			),
		),
		maxLen(`${table}_client_len`, "client", 200),
		maxLen(`${table}_credential_ref_len`, "credential_ref", 200),
		maxLen(`${table}_command_id_len`, "command_id", 200),
	];
}

const ts = () => timestamp({ withTimezone: true }).defaultNow().notNull();
const at = () => timestamp({ withTimezone: true });

export const clusterUpgradeRuns = pgTable(
	"cluster_upgrade_runs",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		// The environment that owns the cluster. The history lives and goes with it.
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// The cluster upgraded. Required on insert (the bind trigger); SET NULL when the cluster is deleted,
		// so the history stays readable (see the header).
		cluster_id: uuid().references(() => projectCluster.id, { onDelete: "set null" }),
		// Copied at request time so a run still names its cluster after the cluster row is gone.
		provider: text().notNull(),
		cluster_name: text(),
		kind: text().$type<UpgradeRunKind>().notNull(),
		state: text().$type<UpgradeRunState>().default("preflight").notNull(),
		// FROM: the version the cluster RAN when the run was asked for, read back from the cloud (never the
		// designed version, GP-D7-05), with the API that read it and when, and the drift it showed.
		from_version: text().notNull(),
		from_version_method: text().$type<ReadbackMethod>().notNull(),
		from_version_read_at: timestamp({ withTimezone: true }).notNull(),
		from_drift: text().$type<ReadbackDriftStatus>(),
		// TO: the version asked for, where the cloud's offer of it came from (its API, or a dated table
		// copied on `to_version_support_as_of`), and the end of support for it on this cloud.
		to_version: text().notNull(),
		to_version_source: text().$type<ReadbackSupportSource>().notNull(),
		to_version_support_end: date({ mode: "string" }),
		to_version_support_as_of: date({ mode: "string" }),
		// The pre-flight receipt (a signed evidence receipt), by id and digest, and its findings as
		// references. The report body is the receipt's, never copied here.
		preflight_receipt_ref: text(),
		preflight_digest: text(),
		preflight_findings: jsonb().$type<UpgradePreflightFinding[]>().default([]).notNull(),
		preflight_finished_at: at(),
		// The PLAN the approval binds, by its job and digest. The plan output is never stored.
		plan_job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		plan_digest: text(),
		// The approval the run waits on (awaiting_approval) or received. No foreign key: approvals live in
		// the approval tables of their kind, as deployment_events.approval_id. Immutable once approved.
		approval_id: uuid(),
		approved_at: at(),
		started_at: at(),
		finished_at: at(),
		// The last moment the cloud allows undoing this upgrade (EKS: 7 days), NULL where it allows none.
		rollback_until: at(),
		// For kind `rollback`: the run it undoes (same cluster, a succeeded run; the bind trigger).
		rollback_of_run_id: uuid().references((): AnyPgColumn => clusterUpgradeRuns.id, { onDelete: "no action" }),
		// The run's signed receipt when it finished (required for succeeded).
		receipt_ref: text(),
		receipt_digest: text(),
		// One line saying why it ended as it did (required for failed, refused and abandoned).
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
		check("cluster_upgrade_runs_org_id_present", sql`${t.org_id} IS NOT NULL`),
		oneOf("cluster_upgrade_runs_kind", "kind", UPGRADE_RUN_KINDS, false),
		oneOf("cluster_upgrade_runs_state", "state", UPGRADE_RUN_STATES, false),
		oneOf("cluster_upgrade_runs_from_version_method", "from_version_method", READBACK_METHODS, false),
		oneOf("cluster_upgrade_runs_from_drift", "from_drift", READBACK_DRIFT_STATUSES, true),
		oneOf("cluster_upgrade_runs_to_version_source", "to_version_source", READBACK_SUPPORT_SOURCES, false),
		check("cluster_upgrade_runs_provider", sql`${t.provider} ~ '^[a-z][a-z0-9_-]{0,39}$'`),
		maxLen("cluster_upgrade_runs_cluster_name_len", "cluster_name", 253),
		matches("cluster_upgrade_runs_from_version_format", "from_version", K8S_VERSION),
		matches("cluster_upgrade_runs_to_version_format", "to_version", K8S_VERSION),
		check("cluster_upgrade_runs_versions_differ", sql`${t.kind} = 'node_image' OR ${t.from_version} <> ${t.to_version}`),
		// A dated table must say when it was copied (readback.Support.AsOf); an API answer has no such date.
		check(
			"cluster_upgrade_runs_support_as_of",
			sql`(${t.to_version_source} = 'dated_table') = (${t.to_version_support_as_of} IS NOT NULL)`,
		),
		matches("cluster_upgrade_runs_preflight_receipt_ref", "preflight_receipt_ref", REF),
		matches("cluster_upgrade_runs_receipt_ref", "receipt_ref", REF),
		matches("cluster_upgrade_runs_preflight_digest", "preflight_digest", SHA256),
		matches("cluster_upgrade_runs_plan_digest", "plan_digest", SHA256),
		matches("cluster_upgrade_runs_receipt_digest", "receipt_digest", SHA256),
		check("cluster_upgrade_runs_receipt_pair", sql`(${t.receipt_ref} IS NULL) = (${t.receipt_digest} IS NULL)`),
		check(
			"cluster_upgrade_runs_preflight_pair",
			sql`(${t.preflight_receipt_ref} IS NULL) = (${t.preflight_digest} IS NULL) AND (${t.preflight_receipt_ref} IS NULL) = (${t.preflight_finished_at} IS NULL)`,
		),
		// The findings: an array of at most 100 references (64 KiB in all), each with a check name and a
		// known outcome. A jsonpath filter on a missing key is unknown, which a bare CHECK passes, so each
		// part is `IS TRUE`.
		check(
			"cluster_upgrade_runs_preflight_findings_shape",
			sql.raw(
				`(jsonb_typeof(preflight_findings) = 'array' AND jsonb_array_length(preflight_findings) <= 100 AND octet_length(preflight_findings::text) <= 65536) IS TRUE AND (NOT jsonb_path_exists(preflight_findings, '$[*] ? (!(@.type() == "object") || !(exists(@.check)) || !(exists(@.outcome)) || !(@.check.type() == "string") || !(@.outcome == "pass" || @.outcome == "warn" || @.outcome == "block"))')) IS TRUE`,
			),
		),
		// A rollback names the run it undoes; nothing else does.
		check("cluster_upgrade_runs_rollback_of", sql`(${t.kind} = 'rollback') = (${t.rollback_of_run_id} IS NOT NULL)`),
		check("cluster_upgrade_runs_rollback_of_self", sql`${t.rollback_of_run_id} IS DISTINCT FROM ${t.id}`),
		// Waiting on an approval names it; every state past it names the approval and when it was given.
		check(
			"cluster_upgrade_runs_awaiting_names_approval",
			sql`${t.state} <> 'awaiting_approval' OR ${t.approval_id} IS NOT NULL`,
		),
		check(
			"cluster_upgrade_runs_approved_states",
			sql.raw(
				`state NOT IN (${inList(UPGRADE_RUN_APPROVED_STATES)}) OR (approval_id IS NOT NULL AND approved_at IS NOT NULL AND plan_digest IS NOT NULL)`,
			),
		),
		check("cluster_upgrade_runs_approved_at_pair", sql`${t.approved_at} IS NULL OR ${t.approval_id} IS NOT NULL`),
		check("cluster_upgrade_runs_started_states", sql.raw(`state NOT IN (${inList(UPGRADE_RUN_STARTED_STATES)}) OR started_at IS NOT NULL`)),
		check("cluster_upgrade_runs_started_after_approved", sql`${t.started_at} IS NULL OR (${t.approved_at} IS NOT NULL AND ${t.approved_at} <= ${t.started_at})`),
		// finished_at is set exactly when the run is final.
		check(
			"cluster_upgrade_runs_finished_when_final",
			sql.raw(`(state IN (${inList(UPGRADE_RUN_LIVE_STATES)})) = (finished_at IS NULL)`),
		),
		check("cluster_upgrade_runs_started_before_finished", sql`${t.started_at} IS NULL OR ${t.started_at} <= ${t.finished_at}`),
		check("cluster_upgrade_runs_succeeded_receipt", sql`${t.state} <> 'succeeded' OR ${t.receipt_ref} IS NOT NULL`),
		check(
			"cluster_upgrade_runs_outcome_reason_required",
			sql.raw(`state NOT IN (${inList(UPGRADE_RUN_EXPLAINED_STATES)}) OR outcome_reason IS NOT NULL`),
		),
		oneLine("cluster_upgrade_runs_outcome_reason", "outcome_reason", 300),
		...actorChecks("cluster_upgrade_runs"),
		// One live run per cluster.
		uniqueIndex("uq_cluster_upgrade_runs_live")
			.on(t.cluster_id)
			.where(sql.raw(`state IN (${inList(UPGRADE_RUN_LIVE_STATES)})`)),
		// "This cluster's runs, newest first", keyset on (created_at, id). NULLS FIRST is what a bare
		// `ORDER BY … DESC` means; drizzle's `.desc()` alone emits NULLS LAST (#7539).
		index("idx_cluster_upgrade_runs_cluster").on(t.cluster_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// The same per environment: the history of a cluster that was deleted and rebuilt.
		index("idx_cluster_upgrade_runs_environment").on(
			t.environment_id,
			t.created_at.desc().nullsFirst(),
			t.id.desc().nullsFirst(),
		),
		// "Runs waiting on a person in this org", newest first.
		index("idx_cluster_upgrade_runs_waiting")
			.on(t.org_id, t.created_at.desc().nullsFirst(), t.id.desc().nullsFirst())
			.where(sql.raw(`state IN (${inList(UPGRADE_RUN_WAITING_STATES)})`)),
	],
);

export const clusterUpgradeStages = pgTable(
	"cluster_upgrade_stages",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled from the run by derive_org_id_from_parent (programmables.sql).
		org_id: uuid(),
		// A stage goes only with its run (which goes only with its environment or project).
		run_id: uuid()
			.notNull()
			.references(() => clusterUpgradeRuns.id, { onDelete: "cascade" }),
		// The stage's place in the run, 1-based. A retry is the same ordinal with the next attempt.
		ordinal: integer().notNull(),
		attempt: integer().default(1).notNull(),
		kind: text().$type<UpgradeStageKind>().notNull(),
		// The node pool's name, the add-on's id, or the stage's own name ("control-plane").
		name: text().notNull(),
		state: text().$type<UpgradeStageState>().default("pending").notNull(),
		// The version this stage aims for, where it moves one.
		target_version: text(),
		// Progress the executor reports (nodes done of nodes in the pool). NULL when it reports none.
		progress_done: integer(),
		progress_total: integer(),
		// The job that ran it. The job row may be pruned; the stage stays.
		job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
		started_at: at(),
		finished_at: at(),
		// The version it reached, READ BACK from the cloud after it ran (readback.Result): the state of
		// that read, the API that answered and when. `not_read` is an honest unknown, never a guess.
		reached_version: text(),
		read_back_state: text().$type<ReadbackState>(),
		read_back_method: text().$type<ReadbackMethod>(),
		read_back_at: at(),
		// One line: why it failed or was refused, or what it did ("2 of 3 nodes drained").
		reason: text(),
		// Who asked for THIS attempt, required for a retry (attempt > 1), with the same meaning as the
		// run's requester. NULL on a first attempt: the run's requester and approval cover it.
		actor_kind: text().$type<ActorKind>(),
		actor_id: uuid(),
		via: text().$type<EventVia>(),
		client: text(),
		credential_ref: text(),
		command_id: text(),
		created_at: ts(),
	},
	(t) => [
		check("cluster_upgrade_stages_org_id_present", sql`${t.org_id} IS NOT NULL`),
		oneOf("cluster_upgrade_stages_kind", "kind", UPGRADE_STAGE_KINDS, false),
		oneOf("cluster_upgrade_stages_state", "state", UPGRADE_STAGE_STATES, false),
		oneOf("cluster_upgrade_stages_read_back_state", "read_back_state", READBACK_STATES, true),
		oneOf("cluster_upgrade_stages_read_back_method", "read_back_method", READBACK_METHODS, true),
		check("cluster_upgrade_stages_ordinal", sql`${t.ordinal} BETWEEN 1 AND 200`),
		check("cluster_upgrade_stages_attempt", sql`${t.attempt} BETWEEN 1 AND 50`),
		check("cluster_upgrade_stages_name", sql`char_length(${t.name}) BETWEEN 1 AND 253`),
		matches("cluster_upgrade_stages_target_version_format", "target_version", K8S_VERSION),
		matches("cluster_upgrade_stages_reached_version_format", "reached_version", K8S_VERSION),
		check(
			"cluster_upgrade_stages_progress",
			sql`(${t.progress_done} IS NULL) = (${t.progress_total} IS NULL) AND (${t.progress_done} IS NULL OR (${t.progress_done} BETWEEN 0 AND ${t.progress_total} AND ${t.progress_total} <= 10000))`,
		),
		// A read-back has a time; a version is stored only from a successful read, which names its API.
		check("cluster_upgrade_stages_read_back_at", sql`(${t.read_back_state} IS NULL) = (${t.read_back_at} IS NULL)`),
		check(
			"cluster_upgrade_stages_reached_is_read",
			sql`(${t.reached_version} IS NULL) = (${t.read_back_state} IS DISTINCT FROM 'read')`,
		),
		check("cluster_upgrade_stages_read_names_method", sql`${t.read_back_state} IS DISTINCT FROM 'read' OR ${t.read_back_method} IS NOT NULL`),
		// A stage that moved a version and succeeded says what the cloud runs now (read, or honestly not).
		check(
			"cluster_upgrade_stages_versioned_read_back",
			sql.raw(`state <> 'succeeded' OR kind NOT IN (${inList(UPGRADE_STAGE_VERSIONED_KINDS)}) OR read_back_state IS NOT NULL`),
		),
		check(
			"cluster_upgrade_stages_finished_when_final",
			sql.raw(`(state IN (${inList(UPGRADE_STAGE_FINAL_STATES)})) = (finished_at IS NOT NULL)`),
		),
		check(
			"cluster_upgrade_stages_started",
			sql`${t.state} NOT IN ('running', 'succeeded', 'failed') OR ${t.started_at} IS NOT NULL`,
		),
		check("cluster_upgrade_stages_started_before_finished", sql`${t.started_at} IS NULL OR ${t.started_at} <= ${t.finished_at}`),
		check("cluster_upgrade_stages_reason_required", sql`${t.state} NOT IN ('failed', 'refused') OR ${t.reason} IS NOT NULL`),
		oneLine("cluster_upgrade_stages_reason", "reason", 300),
		...actorChecks("cluster_upgrade_stages", true),
		check(
			"cluster_upgrade_stages_actor_set",
			sql`(${t.actor_kind} IS NULL) = (${t.actor_id} IS NULL) AND (${t.actor_kind} IS NULL) = (${t.via} IS NULL)`,
		),
		check("cluster_upgrade_stages_retry_names_actor", sql`${t.attempt} = 1 OR ${t.actor_kind} IS NOT NULL`),
		// The run's stages in order, every attempt kept.
		unique("cluster_upgrade_stages_run_ordinal_attempt_key").on(t.run_id, t.ordinal, t.attempt),
	],
);
