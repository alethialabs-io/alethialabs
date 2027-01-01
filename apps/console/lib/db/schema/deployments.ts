// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The deployment tables (DD-D4, #10690): the console's stored mirror of the engine-neutral delivery
// contract (packages/core/delivery/contract), one delivery unit per service per environment.
//
//  1. deployments          — one row per delivery unit: identity, source, destination, sync policy and
//                            the unit's CURRENT observed status (sync, health, operation, running
//                            revision), upserted from the cluster agent's deltas.
//  2. deployment_revisions — every revision a unit has run (contract HistoryEntry), with the commit,
//                            its author and the actor who shipped it. The engine keeps a short history;
//                            this table keeps the full list, which is the reason it exists at all.
//  3. deployment_events    — Alethia-level delivery events (contract ChangeKind) and the receipts of
//                            the actions people and agents ask for (sync now, restart, roll back).
//                            They feed Activity, alerts and the detail view's Events tab.
//
// ENGINE-NEUTRAL BY CONSTRUCTION (GP-X-15, A-70; scripts/beta-checks/delivery-boundary.mjs reads this
// file). The engine is DATA: `deployments.engine` holds the engine's stable name (contract
// EngineInfo.Name) as text, and its address for the unit is the opaque (engine_namespace, engine_name)
// pair (contract UnitRef). No enum, column or table is named after an engine, so adding an engine
// needs no migration.
//
// THE CLOSED SETS ARE THE CONTRACT'S. Sync, health, operation phase, unit kind, change kind and action
// are CHECK constraints generated from the lists below, and tests/lib/db/deployments-vocabulary.test.ts
// fails when any list differs from the Go vocabulary (through the fixture
// packages/core/delivery/contract/testdata/vocabulary.json, which a Go test writes from the Go lists).
// Text + CHECK, not pgEnum, so a vocabulary change is a constraint swap, never an ALTER TYPE.
//
// WHAT IS NOT STORED, on purpose. The resource tree, the rendered manifest, a diff, pod logs and
// Kubernetes events are read live through the contract and never written here: a rendered manifest
// or a diff carries every value of every ConfigMap and environment variable, and the contract redacts
// only Secret objects. A revision stores `manifest_sha256` — the digest of its rendered manifest —
// so two revisions can be told apart without keeping the YAML.
//
// RETENTION. deployments and deployment_revisions live as long as their environment (ON DELETE
// CASCADE from it); a unit the engine reports removed keeps its row and history with `removed_at`
// set. deployment_events grow with every delta: they are kept for DEPLOYMENT_EVENTS_RETENTION_DAYS
// and pruned oldest-first by a bounded `gc_deployment_events` pass on the reconcile loop, which the
// ingest lane adds together with its retention-register entry (lib/retention/registry.ts). Until it
// lands nothing writes here, so nothing grows.
//
// TENANCY. Every table carries `org_id`, a copy the database keeps equal to the parent's (triggers in
// programmables.sql: deployments derive it from their project, revisions and events from their
// deployment, and a project or deployment that changes org takes its children with it). The `_org_id_present`
// CHECK makes NULL unstorable on any path that skips the triggers. Row security is in
// programmables.sql: org-bounded reads for all three; the app role may not write deployments or
// revisions (the ingest writes them with the service role) and may only INSERT events (receipts are
// written in the caller's scope; an event is never edited or deleted by the app).

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	bigint,
	boolean,
	check,
	foreignKey,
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
import type { DeliveryCondition, DeliveryImage } from "@/types/jsonb.types";
import { profiles } from "./accounts";
import { jobs } from "./jobs";
import { projectServices } from "./project-components";
import { projectEnvironments } from "./project-environments";
import { projects } from "./projects";

// ── The contract's vocabularies (packages/core/delivery/contract/vocabulary.go), in Go's order ────────

/** contract.SyncStates: whether what runs matches what git says. */
export const DELIVERY_SYNC_STATES = ["synced", "out_of_sync", "unknown"] as const;
/** One sync state. */
export type DeliverySyncState = (typeof DELIVERY_SYNC_STATES)[number];

/** contract.HealthStates: whether what runs is working. `asleep` is a preview scaled to zero. */
export const DELIVERY_HEALTH_STATES = [
	"healthy",
	"progressing",
	"degraded",
	"suspended",
	"missing",
	"asleep",
	"unknown",
] as const;
/** One health state. */
export type DeliveryHealthState = (typeof DELIVERY_HEALTH_STATES)[number];

/** contract.OperationPhases: the phase of the unit's current or last operation. */
export const DELIVERY_OPERATION_PHASES = ["none", "running", "terminating", "succeeded", "failed", "error"] as const;
/** One operation phase. */
export type DeliveryOperationPhase = (typeof DELIVERY_OPERATION_PHASES)[number];

/** contract.UnitKinds: what a delivery unit delivers. */
export const DELIVERY_UNIT_KINDS = ["service", "add_on", "external"] as const;
/** One unit kind. */
export type DeliveryUnitKind = (typeof DELIVERY_UNIT_KINDS)[number];

/** contract.ChangeKinds: the delivery events Activity shows and alerts key off. */
export const DELIVERY_CHANGE_KINDS = [
	"observed",
	"sync_started",
	"sync_finished",
	"sync_failed",
	"sync_changed",
	"health_changed",
	"revision_changed",
	"rolled_back",
	"auto_sync_paused",
	"auto_sync_resumed",
	"restarted",
	"operation_terminated",
	"slept",
	"woke",
	"removed",
] as const;
/** One change kind. */
export type DeliveryChangeKind = (typeof DELIVERY_CHANGE_KINDS)[number];

/** contract.Actions: the commands an engine can be asked to run on one unit. */
export const DELIVERY_ACTIONS = [
	"refresh",
	"hard_refresh",
	"sync",
	"restart",
	"rollback",
	"suspend_auto_sync",
	"resume_auto_sync",
	"terminate_operation",
	"sleep",
	"wake",
] as const;
/** One action. */
export type DeliveryAction = (typeof DELIVERY_ACTIONS)[number];

/** How long deployment_events rows are kept (see RETENTION above). */
export const DEPLOYMENT_EVENTS_RETENTION_DAYS = 90;

/** The system and staff actor ids (lib/authz/system-actor.ts), pinned as the activity log pins them. */
const SYSTEM_ACTOR = "00000000-0000-0000-0000-000000000001";
const STAFF_ACTOR = "00000000-0000-0000-0000-000000000002";

/** A git commit id: 40 hex (SHA-1) or 64 hex (SHA-256 object format), lower-case. */
const COMMIT_SHA = "'^[0-9a-f]{40}([0-9a-f]{24})?$'";

/**
 * Refuses an http(s) repository URL that carries userinfo. An engine reports the repository URL it was
 * given, and an imported unit's may embed a token (`https://<token>@host/…`); stored here it would be
 * a credential at rest, shown on every list row. ssh URLs (`git@host:…`, `ssh://git@host/…`) carry a
 * user name, never a secret, and pass. The ingest strips userinfo first; this makes a miss unstorable.
 */
function noRepoCredential(name: string) {
	return check(name, sql.raw("source_repo_url !~* '^https?://[^/]*@'"));
}

/**
 * Renders a closed list as the body of a SQL `IN (…)`. The lists are this file's constants; each
 * member is re-checked here so nothing but a lower-case word can ever reach `sql.raw`.
 */
function inList(values: readonly string[]): string {
	for (const v of values) {
		if (!/^[a-z][a-z_]*$/.test(v)) throw new Error(`deployments: ${v} is not a vocabulary word`);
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

/** The actor checks STD-07 and the activity log share: kind and id together, system and staff pinned. */
function actorChecks(table: string) {
	return [
		oneOf(`${table}_actor_kind`, "actor_kind", ACTOR_KINDS, true),
		oneOf(`${table}_via`, "via", EVENT_VIA, true),
		check(`${table}_actor_pair`, sql.raw("(actor_kind IS NULL) = (actor_id IS NULL)")),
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

/**
 * Who shipped or asked (STD-07, DECISIONS A-32), the same columns and meaning as the activity log's:
 * `actor_id` is the ACCOUNTABLE person read by `actor_kind` (the person, the person an agent acts for,
 * the person who minted a token, the PR author when a member; the system or staff id otherwise). Both
 * NULL means nobody in Alethia's records started it (a revision the engine ran before the cluster
 * agent saw the unit), which is shown as unknown, never as the system. No foreign key on `actor_id`:
 * the system and staff ids are not profiles.
 */
const actorColumns = () => ({
	actor_kind: text().$type<ActorKind>(),
	actor_id: uuid(),
	// The surface it arrived through.
	via: text().$type<EventVia>(),
	// The program that acted ("Claude Code", a token's name). Never a person's name.
	client: text(),
	// Which credential of its kind: a service token id, an OAuth client id. An id, never a secret.
	credential_ref: text(),
	// contract Command.ID when it was started through the contract: joins an engine operation back to
	// the request, its approval and its job.
	command_id: text(),
	approval_id: uuid(),
	// Alethia's own deploy job, when one shipped it. The job row may be pruned; the revision stays.
	job_id: uuid().references(() => jobs.id, { onDelete: "set null" }),
});

export const deployments = pgTable(
	"deployments",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled by derive_component_org_id from the project (programmables.sql); never written by the app.
		org_id: uuid(),
		project_id: uuid()
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		// The environment the unit belongs to. Its deployments, revisions and events go with it.
		environment_id: uuid()
			.notNull()
			.references(() => projectEnvironments.id, { onDelete: "cascade" }),
		// The service it delivers, for kind `service`. SET NULL: deleting the service keeps the unit's
		// history until the engine reports it removed. A bind trigger keeps it in this environment.
		service_id: uuid().references(() => projectServices.id, { onDelete: "set null" }),
		kind: text().$type<DeliveryUnitKind>().notNull(),
		// contract Unit.Service: the service name, the add-on id, or the external unit's name. Kept as
		// text so the list still names a unit whose service row is gone.
		name: text().notNull(),
		// contract EngineInfo.Name: the engine's stable identifier, lower-case. Data, never a branch.
		engine: text().notNull(),
		// contract UnitRef: the engine's own address for the unit, opaque; stored and echoed, never parsed.
		engine_namespace: text().notNull(),
		engine_name: text().notNull(),
		// contract Source.
		source_repo_url: text().notNull(),
		source_path: text().notNull(),
		target_revision: text().notNull(),
		// contract Destination.
		destination_namespace: text().notNull(),
		// contract SyncPolicy.
		auto_sync: boolean().notNull(),
		self_heal: boolean().notNull(),
		prune: boolean().notNull(),
		// contract Preview: set together for a pull-request preview unit, NULL otherwise. Asleep is the
		// health state `asleep`, not a column.
		preview_pull_request: integer(),
		preview_branch: text(),
		preview_idle_since: timestamp({ withTimezone: true }),
		// ── Current observed status (contract Status), replaced on every delta ──────────────────────
		sync: text().$type<DeliverySyncState>().default("unknown").notNull(),
		health: text().$type<DeliveryHealthState>().default("unknown").notNull(),
		sync_detail: text(),
		health_detail: text(),
		operation_phase: text().$type<DeliveryOperationPhase>().default("none").notNull(),
		operation_message: text(),
		operation_action: text().$type<DeliveryAction>(),
		operation_started_at: timestamp({ withTimezone: true }),
		operation_finished_at: timestamp({ withTimezone: true }),
		// The revision running now, one of THIS unit's revisions (composite foreign key below).
		running_revision_id: uuid(),
		conditions: jsonb().$type<DeliveryCondition[]>().default([]).notNull(),
		// When the status was read in the cluster (contract Status.ObservedAt). NULL: never observed. A
		// reader older than its window shows it stale with its age (STD-04 D6). `updated_at` is when the
		// console received it.
		observed_at: timestamp({ withTimezone: true }),
		// Set when the engine reported the unit removed (ChangeRemoved); the row and history stay.
		removed_at: timestamp({ withTimezone: true }),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		check("deployments_org_id_present", sql`${t.org_id} IS NOT NULL`),
		oneOf("deployments_kind", "kind", DELIVERY_UNIT_KINDS, false),
		oneOf("deployments_sync", "sync", DELIVERY_SYNC_STATES, false),
		oneOf("deployments_health", "health", DELIVERY_HEALTH_STATES, false),
		oneOf("deployments_operation_phase", "operation_phase", DELIVERY_OPERATION_PHASES, false),
		oneOf("deployments_operation_action", "operation_action", DELIVERY_ACTIONS, true),
		// The engine's name as EngineInfo.Name states it: lower-case, no spaces.
		check("deployments_engine_name", sql`${t.engine} ~ '^[a-z][a-z0-9_-]{0,39}$'`),
		// Only a service unit names a project service; add-ons and external units carry their name alone.
		check("deployments_service_kind", sql`${t.service_id} IS NULL OR ${t.kind} = 'service'`),
		check(
			"deployments_preview_pair",
			sql`(${t.preview_pull_request} IS NULL) = (${t.preview_branch} IS NULL) AND (${t.preview_pull_request} IS NOT NULL OR ${t.preview_idle_since} IS NULL)`,
		),
		check("deployments_preview_pull_request", sql`${t.preview_pull_request} IS NULL OR ${t.preview_pull_request} > 0`),
		noRepoCredential("deployments_source_repo_url_no_userinfo"),
		maxLen("deployments_name_len", "name", 253),
		maxLen("deployments_engine_ref_len", "engine_namespace", 253),
		maxLen("deployments_engine_name_len", "engine_name", 253),
		maxLen("deployments_detail_len", "sync_detail", 1000),
		maxLen("deployments_health_detail_len", "health_detail", 1000),
		maxLen("deployments_operation_message_len", "operation_message", 2000),
		// The target of the revision foreign keys: a revision is addressed together with its unit.
		foreignKey({
			name: "deployments_running_revision_fk",
			columns: [t.id, t.running_revision_id],
			foreignColumns: [deploymentRevisions.deployment_id, deploymentRevisions.id],
		}),
		// One live unit per service (or add-on, or external name) per environment, and per preview.
		uniqueIndex("uq_deployments_live_unit")
			.on(t.environment_id, t.kind, t.name, sql`coalesce(${t.preview_pull_request}, 0)`)
			.where(sql`${t.removed_at} IS NULL`),
		// One live row per engine address in an environment: the ingest's upsert key.
		uniqueIndex("uq_deployments_live_engine_ref")
			.on(t.environment_id, t.engine, t.engine_namespace, t.engine_name)
			.where(sql`${t.removed_at} IS NULL`),
		// The list: a project's units grouped by environment, then by name, keyset on (name, id).
		index("idx_deployments_project_env_name").on(t.project_id, t.environment_id, t.name, t.id),
		// A service's units across environments (Overview: "the same service elsewhere").
		index("idx_deployments_service").on(t.service_id).where(sql`${t.service_id} IS NOT NULL`),
	],
);

export const deploymentRevisions = pgTable(
	"deployment_revisions",
	{
		id: uuid().primaryKey().defaultRandom(),
		// Filled from the deployment by derive_org_id_from_parent (programmables.sql).
		org_id: uuid(),
		// ON DELETE CASCADE: a unit's history goes with it (which happens only with its environment).
		deployment_id: uuid()
			.notNull()
			.references((): AnyPgColumn => deployments.id, { onDelete: "cascade" }),
		// contract HistoryEntry.ID: stable for the unit's lifetime; what an emergency rollback targets.
		engine_history_id: text().notNull(),
		// contract Revision.Commit: the full commit the engine applied.
		commit: text().notNull(),
		// contract Revision.Version: the human version label (an image tag or chart version).
		version: text(),
		// contract Revision.Images, each pinned by digest when the engine sees one.
		images: jsonb().$type<DeliveryImage[]>().default([]).notNull(),
		// contract HistoryEntry.Source at the time it ran.
		source_repo_url: text().notNull(),
		source_path: text().notNull(),
		target_revision: text().notNull(),
		// contract HistoryEntry.StartedAt / DeployedAt (cluster clock).
		started_at: timestamp({ withTimezone: true }),
		deployed_at: timestamp({ withTimezone: true }).notNull(),
		// contract Initiator.Automated: the engine started it by itself (auto-sync on a new commit).
		automated: boolean().notNull(),
		// The commit as the git host reports it (fetched with the git App). The author is the commit's,
		// not the shipper's: the shipper is the actor below. `commit_author_person_id` is set when the
		// author is a member; the name is kept for authors who are not, and is personal data the
		// erasure plan must reach (it is not WORM).
		commit_title: text(),
		commit_author_name: text(),
		commit_author_person_id: uuid().references(() => profiles.id, { onDelete: "set null" }),
		committed_at: timestamp({ withTimezone: true }),
		// sha256 of the rendered (Secret-redacted) manifest at this revision, lower-case hex. The YAML
		// itself is never stored (see the file header).
		manifest_sha256: text(),
		...actorColumns(),
		// When the console received it (STD-07 E10: cluster time above, receive time here).
		received_at: ts(),
	},
	(t) => [
		check("deployment_revisions_org_id_present", sql`${t.org_id} IS NOT NULL`),
		check("deployment_revisions_commit", sql.raw(`"commit" ~ ${COMMIT_SHA}`)),
		check("deployment_revisions_manifest_sha256", sql`${t.manifest_sha256} IS NULL OR ${t.manifest_sha256} ~ '^[0-9a-f]{64}$'`),
		check("deployment_revisions_started_before_deployed", sql`${t.started_at} IS NULL OR ${t.started_at} <= ${t.deployed_at}`),
		// An engine-started revision has no requester; one started through the contract names its command.
		check("deployment_revisions_automated_no_command", sql`NOT ${t.automated} OR ${t.command_id} IS NULL`),
		noRepoCredential("deployment_revisions_source_repo_url_no_userinfo"),
		maxLen("deployment_revisions_engine_history_id_len", "engine_history_id", 200),
		maxLen("deployment_revisions_version_len", "version", 200),
		maxLen("deployment_revisions_commit_title_len", "commit_title", 500),
		maxLen("deployment_revisions_commit_author_name_len", "commit_author_name", 200),
		...actorChecks("deployment_revisions"),
		unique("deployment_revisions_deployment_history_key").on(t.deployment_id, t.engine_history_id),
		// The composite target the running-revision and event foreign keys name.
		unique("deployment_revisions_deployment_id_id_key").on(t.deployment_id, t.id),
		// History, newest first, keyset on (deployed_at, id). NULLS FIRST is what a bare `ORDER BY … DESC`
		// means; drizzle's `.desc()` alone emits NULLS LAST, which the planner treats as another order (#7539).
		index("idx_deployment_revisions_history").on(t.deployment_id, t.deployed_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// "Which units run / ran this commit" (search over commits).
		index("idx_deployment_revisions_commit").on(t.org_id, t.commit),
	],
);

export const deploymentEvents = pgTable(
	"deployment_events",
	{
		// Monotonic, so events of one instant still have one order (STD-07 E10) and keyset paging is exact.
		id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		// Filled from the deployment by derive_org_id_from_parent (programmables.sql).
		org_id: uuid(),
		deployment_id: uuid()
			.notNull()
			.references(() => deployments.id, { onDelete: "cascade" }),
		kind: text().$type<DeliveryChangeKind>().notNull(),
		// When it happened in the cluster (contract Delta.At) or when the request was made.
		occurred_at: timestamp({ withTimezone: true }).notNull(),
		// The state after the change, from the delta's snapshot. NULL when the event carries none.
		sync: text().$type<DeliverySyncState>(),
		health: text().$type<DeliveryHealthState>(),
		// The revision it is about, and for a rollback or revision change the one it moved from: both
		// THIS unit's revisions (composite foreign keys below).
		revision_id: uuid(),
		previous_revision_id: uuid(),
		// The action this event is the receipt of, when it came from a request.
		action: text().$type<DeliveryAction>(),
		// A person's typed reason (required for an emergency rollback by the writer).
		reason: text(),
		// One line from the engine or the writer ("pre-sync hook failed: exit 1"). Bounded; never a
		// manifest, a diff or an object's data.
		detail: text(),
		...actorColumns(),
		received_at: ts(),
	},
	(t) => [
		check("deployment_events_org_id_present", sql`${t.org_id} IS NOT NULL`),
		oneOf("deployment_events_kind", "kind", DELIVERY_CHANGE_KINDS, false),
		oneOf("deployment_events_sync", "sync", DELIVERY_SYNC_STATES, true),
		oneOf("deployment_events_health", "health", DELIVERY_HEALTH_STATES, true),
		oneOf("deployment_events_action", "action", DELIVERY_ACTIONS, true),
		maxLen("deployment_events_reason_len", "reason", 1000),
		maxLen("deployment_events_detail_len", "detail", 1000),
		...actorChecks("deployment_events"),
		foreignKey({
			name: "deployment_events_revision_fk",
			columns: [t.deployment_id, t.revision_id],
			foreignColumns: [deploymentRevisions.deployment_id, deploymentRevisions.id],
		}),
		foreignKey({
			name: "deployment_events_previous_revision_fk",
			columns: [t.deployment_id, t.previous_revision_id],
			foreignColumns: [deploymentRevisions.deployment_id, deploymentRevisions.id],
		}),
		// The Events tab, newest first, keyset on (occurred_at, id).
		index("idx_deployment_events_deployment").on(t.deployment_id, t.occurred_at.desc().nullsFirst(), t.id.desc().nullsFirst()),
		// The retention pass: oldest first, no org predicate.
		index("idx_deployment_events_received_at").on(t.received_at),
	],
);
