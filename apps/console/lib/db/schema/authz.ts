// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Authorization tables (project 07 Part D). The PDP (lib/authz) owns these via the
// service connection; they are authz METADATA, not tenant data, so they are not
// under the per-tenant RLS. `resource_type`/`action` are text storing the registry
// keys — lib/authz/registry.ts (registry-as-code) is the single source of truth.
//
// Two exceptions carry their own RLS in programmables.sql: the Activity log (org-scoped SELECT, WORM)
// and the per-person "seen up to here" mark beside it (`activity_last_seen`, user AND org).

import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { EventDetails } from "@/types/jsonb.types";
import { user } from "./auth";
import type { ActorKind, EventVia, LastSeenSurface } from "@/lib/events/kinds";

/** The permission registry, seeded from lib/authz/registry.ts. Key = `resource:action`. */
export const permission = pgTable("permission", {
	key: text().primaryKey(),
	resource: text().notNull(),
	action: text().notNull(),
	description: text().notNull(),
});

/** Roles. Built-ins have organization_id NULL + is_builtin; custom roles (ee/) are org-scoped copies. */
export const role = pgTable("role", {
	id: uuid().primaryKey().defaultRandom(),
	organization_id: uuid(),
	name: text().notNull(),
	/** Human description — built-ins seed from the registry; custom roles author their own. */
	description: text(),
	is_builtin: boolean().default(false).notNull(),
});

export const rolePermission = pgTable(
	"role_permission",
	{
		role_id: uuid()
			.notNull()
			.references(() => role.id, { onDelete: "cascade" }),
		permission_key: text()
			.notNull()
			.references(() => permission.key, { onDelete: "cascade" }),
	},
	(t) => [primaryKey({ columns: [t.role_id, t.permission_key] })],
);

/**
 * A grant: a principal gets a role OR a single permission at a scope, as an ALLOW or
 * an explicit DENY. resource_id NULL = org-wide (wildcard). A grant references EXACTLY
 * one of role_id / permission_key. Explicit deny overrides allow (IAM semantics) and
 * inherits down the hierarchy, so "view the org's projects EXCEPT project S" = an allow on
 * the org + a deny scoped to S.
 */
export const grants = pgTable(
	"grants",
	{
		id: uuid().primaryKey().defaultRandom(),
		org_id: uuid().notNull(),
		// 'user' | 'team' (text; the principal kind).
		principal_type: text().notNull(),
		principal_id: uuid().notNull(),
		// 'allow' | 'deny'. Deny wins over allow at any covered scope.
		effect: text().notNull().default("allow"),
		// A role bundle (XOR with permission_key) …
		role_id: uuid().references(() => role.id, { onDelete: "cascade" }),
		// … or a single permission key (XOR with role_id), for fine-grained grants/denies.
		permission_key: text().references(() => permission.key, {
			onDelete: "cascade",
		}),
		resource_type: text().notNull(),
		resource_id: uuid(),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("idx_grants_org_principal").on(t.org_id, t.principal_id),
		index("idx_grants_effect").on(t.org_id, t.principal_id, t.effect),
	],
);

/** Org→Project edges the PDP walks (recursive CTE) so a higher grant flows down. */
export const resourceHierarchy = pgTable(
	"resource_hierarchy",
	{
		child_type: text().notNull(),
		child_id: uuid().notNull(),
		parent_type: text().notNull(),
		parent_id: uuid().notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.child_type, t.child_id, t.parent_type, t.parent_id],
		}),
		index("idx_resource_hierarchy_child").on(t.child_type, t.child_id),
	],
);

/** Append-only Activity log; written by the PDP on every enforce() (and by the explicit
 *  recordActivity seam for non-PDP governance events) so activity can't be skipped. Append-only
 *  is DB-ENFORCED in programmables.sql: an org-scoped RLS SELECT policy + a GC-aware WORM trigger
 *  (UPDATE/TRUNCATE always rejected; DELETE only via the retention GC) + REVOKE of mutation from
 *  the app role. */
export const authzActivityLog = pgTable(
	"authz_activity_log",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		org_id: uuid().notNull(),
		actor_id: uuid().notNull(),
		action: text().notNull(),
		resource_type: text().notNull(),
		resource_id: uuid(),
		// The resource's display name AS IT WAS when the event was written (#6735). The feed used to
		// resolve names live, so a deleted project's own deletion row read "deleted a project". Null on
		// rows written before this column, on org-wide resources (billing, the org itself), and on
		// people (member / invitation): a person's name is personal data, and this table is WORM —
		// it could never be erased from here, so it is never copied in.
		resource_name: text(),
		decision: boolean().notNull(),
		reason: text(),
		ts: timestamp({ withTimezone: true }).defaultNow().notNull(),
		// The writing transaction's id (EDN-S3, spec editions-identity-schema.md §3.8), for the audit
		// stream's commit-safe cursor `(xact_id, id)` read below `pg_snapshot_xmin(pg_current_snapshot())`
		// (§7.2): `id` alone can skip a row that commits after a later id. Added in TWO steps so this WORM
		// table is not rewritten and existing rows stay NULL — the migration adds the nullable column,
		// and programmables.sql then sets its default `(pg_current_xact_id()::text)::bigint`. The default
		// is deliberately NOT declared here: drizzle would emit it on the ADD COLUMN, and a volatile
		// default there rewrites the table and stamps every existing row with the migration's own id.
		xact_id: bigint({ mode: "number" }),
		// Structured detail of an event whose one sentence is not enough (#6927): today only an
		// environment release, which records the reason, the resource count, the cloud account and
		// the handover bundle's digest. NULL on every other row. Nullable with no default, so adding it
		// does not rewrite this WORM table.
		details: jsonb().$type<EventDetails>(),
		// ── The event contract (#10665, DECISIONS A-31/A-32, STD-07) ───────────────────────────────────
		// Every column below is NULLABLE WITH NO DEFAULT, so adding them is a catalog-only change: this
		// WORM table is not rewritten and no existing row is touched (an UPDATE would be refused by the
		// WORM trigger anyway, so there is no backfill). A row written before #10665 reads NULL in each;
		// lib/events/actor.ts `actorOfRow` and lib/events/catalogue.ts `eventIdOf` give such a row its
		// kind and its event, so old rows stay readable. The writer (lib/events/record.ts) sets them.
		//
		// Who acted, and for whom. `actor_id` above stays the ACCOUNTABLE PERSON: the person themself, the
		// person an agent acts for, the person who minted a token, the PR author when they are a member;
		// SYSTEM_ACTOR_ID for Alethia and STAFF_ACTOR_ID for staff (checks below).
		actor_kind: text().$type<ActorKind>(),
		// The surface it arrived through.
		via: text().$type<EventVia>(),
		// The program that acted, as a person reads it: "Claude Code", an OAuth client's name, a service
		// token's name. NEVER a person's name or login (this table is WORM; erasure could not reach it).
		client: text(),
		// Which credential of its kind: a service token's id, an OAuth client id, a conversation id. An id,
		// never a secret.
		credential_ref: text(),
		// One id per request, shared by every row the request leads to (request → approval → job →
		// outcome), so a reader renders a chain as one row (team views Δ3). The job's traceparent where
		// there is one.
		request_id: text(),
		// Where, and what it is linked to. No foreign keys: a WORM row outlives every one of these, and a
		// cascading delete would be refused by the WORM trigger.
		project_id: uuid(),
		environment_id: uuid(),
		job_id: uuid(),
		approval_id: uuid(),
		// The design component's stable id (A-37), for a resource's history in the service dock.
		component_id: uuid(),
		// The catalogued event name (lib/events/catalogue.json), e.g. `deploy.requested`.
		event: text(),
	},
	(t) => [
		// The audit stream's cursor read (E8): `WHERE org_id = ? AND (xact_id, id) > (?, ?)` ordered by
		// `(xact_id, id)`. Partial: rows written before the column have no xact id and are never streamed
		// (a stream starts at its creation, spec §9.2 Q25).
		index("idx_authz_activity_org_xact").on(t.org_id, t.xact_id, t.id).where(sql`xact_id IS NOT NULL`),
		// The hot read (lib/rpc/procedures/activity.ts + api/cli/activity) is
		// `WHERE org_id = ? [AND id < ?] ORDER BY id DESC LIMIT n` — a per-org keyset
		// page, newest first. A composite (org_id, id DESC) btree serves the org filter,
		// the `id <` cursor bound, AND the descending order as a single index range scan,
		// so paging is a bounded probe instead of an org-index scan + in-memory sort. This
		// SUPERSEDES a standalone (org_id) index (a lone org filter is just a prefix of this
		// one), so we don't keep the old idx_authz_activity_org — it would be redundant.
		//
		// NULLS FIRST is what makes that true (#7539). drizzle's `.desc()` alone emits DESC NULLS
		// LAST, and a bare `ORDER BY id DESC` means NULLS FIRST; the planner does not treat the two
		// as the same order even on a NOT NULL column, so for months this index served only the
		// org filter and every page was sorted on top of it (or walked the pkey backwards). Its
		// EXPLAIN test passed while it was the only index leading with org_id, and went red the
		// moment a second one did.
		index("idx_authz_activity_org_id_desc").on(t.org_id, t.id.desc().nullsFirst()),
		// The Settings › Activity read (lib/queries/activity.ts, the console keyset contract since
		// LST-10 #7492) is `WHERE org_id = ? [AND (sort_key, id) < (?, ?)] ORDER BY sort_key DESC,
		// id DESC LIMIT n`, with sort_key the instant truncated to the millisecond. This serves the
		// org filter, the row-value cursor bound and the order as one range scan, so a large org's
		// wide window is no longer sorted in memory (#7539). The expression is the UTC form
		// (`keysetUtcSortKey`): `date_trunc(text, timestamptz)` is STABLE and cannot be indexed,
		// the `timestamp` overload is IMMUTABLE, and the order is the same. It must match the
		// query's expression exactly — a different spelling of the same order is a silent sort.
		// `id` is DESC NULLS FIRST on purpose: that is what the query's bare `id desc` means, and
		// drizzle's `.desc()` alone emits NULLS LAST, which the planner treats as a different
		// order (it then adds an Incremental Sort on id) even though the column is NOT NULL.
		index("idx_authz_activity_org_ts_ms_id").on(
			t.org_id,
			sql`date_trunc('milliseconds', (${t.ts} at time zone 'UTC')) desc`,
			t.id.desc().nullsFirst(),
		),
		// Retention GC (gc_authz_activity_log) range-scans `ts < now() - p_age` and takes the
		// oldest first (ORDER BY ts) with no org predicate, so the (org_id, id) index above
		// can't serve it — its leading org_id column is unconstrained. This ts btree
		// (ascending, matching `ORDER BY ts`) turns the GC's range filter + ordered LIMIT into
		// an index scan instead of a seq-scan + sort every pass. Mirrors idx_fleet_actions_created_at.
		index("idx_authz_activity_ts").on(t.ts),
		// ── The event contract's reads (#10665). Each is PARTIAL on its own column, so no existing query
		// (which names none of these columns) can be planned onto one, and the existing keyset indexes
		// above keep serving the reads they serve. Each repeats the Settings › Activity keyset order
		// exactly (see idx_authz_activity_org_ts_ms_id for why the spelling must match), so a scoped
		// page is one range scan: the environment timeline, a project's Activity, a resource's history in
		// the dock, and "what my agents and tokens did" (actor_id = me, kind agent or token).
		index("idx_authz_activity_org_env_ts_ms_id")
			.on(t.org_id, t.environment_id, sql`date_trunc('milliseconds', (${t.ts} at time zone 'UTC')) desc`, t.id.desc().nullsFirst())
			.where(sql`environment_id IS NOT NULL`),
		index("idx_authz_activity_org_project_ts_ms_id")
			.on(t.org_id, t.project_id, sql`date_trunc('milliseconds', (${t.ts} at time zone 'UTC')) desc`, t.id.desc().nullsFirst())
			.where(sql`project_id IS NOT NULL`),
		index("idx_authz_activity_org_component_ts_ms_id")
			.on(t.org_id, t.component_id, sql`date_trunc('milliseconds', (${t.ts} at time zone 'UTC')) desc`, t.id.desc().nullsFirst())
			.where(sql`component_id IS NOT NULL`),
		index("idx_authz_activity_org_actor_delegated")
			.on(t.org_id, t.actor_id, sql`date_trunc('milliseconds', (${t.ts} at time zone 'UTC')) desc`, t.id.desc().nullsFirst())
			.where(sql`actor_kind IN ('agent', 'token')`),
		// A chain's rows, gathered by request id.
		index("idx_authz_activity_org_request").on(t.org_id, t.request_id).where(sql`request_id IS NOT NULL`),
		// The closed sets. NULL passes every check, so existing rows satisfy them without being touched.
		check("authz_activity_actor_kind", sql`${t.actor_kind} IN ('person', 'agent', 'token', 'git', 'system', 'staff')`),
		check("authz_activity_via", sql`${t.via} IN ('console', 'cli', 'mcp', 'assistant', 'api', 'git', 'schedule', 'runner')`),
		// Alethia is always the system actor, and staff always the staff actor, so a feed keyed on either
		// id and a feed keyed on the kind cannot disagree.
		check(
			"authz_activity_actor_kind_id",
			sql`(${t.actor_kind} IS DISTINCT FROM 'system' OR ${t.actor_id} = '00000000-0000-0000-0000-000000000001') AND (${t.actor_kind} IS DISTINCT FROM 'staff' OR ${t.actor_id} = '00000000-0000-0000-0000-000000000002')`,
		),
		check("authz_activity_event_name", sql`${t.event} ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$' AND char_length(${t.event}) <= 100`),
		check(
			"authz_activity_text_bounds",
			sql`char_length(${t.client}) <= 200 AND char_length(${t.credential_ref}) <= 200 AND char_length(${t.request_id}) <= 200`,
		),
	],
);

/**
 * The per-person "seen up to here" mark (DECISIONS A-36, team views Q5): the newest Activity row a person
 * has seen in an organization, kept on the server so the "New since your last visit" line is the same in
 * every browser. Moved when the person leaves the page; it only ever moves forward
 * (lib/events/last-seen.ts).
 *
 * `surface` keeps one mark per place that has one: `activity` (Settings › Activity and the team views)
 * and `notifications` (the bell's read state, #10700, which today lives in localStorage).
 *
 * RLS (programmables.sql): USER **AND** ORG, like elench_drafts — a mark is the person's own and nobody
 * else in the organization reads it. The writer runs on the service role and names both columns.
 * Removed with the person (`user` FK, cascade); no FK on `org_id`, because a community org's id is the
 * user's id and has no `organization` row.
 */
export const activityLastSeen = pgTable(
	"activity_last_seen",
	{
		org_id: uuid().notNull(),
		user_id: uuid()
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		surface: text().$type<LastSeenSurface>().notNull(),
		// The newest `authz_activity_log.id` the person has seen; null for a surface that keeps only a time.
		last_seen_activity_id: bigint({ mode: "number" }),
		seen_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.org_id, t.user_id, t.surface] }),
		check("activity_last_seen_surface", sql`${t.surface} IN ('activity', 'notifications')`),
	],
);

/**
 * The durable tuple-repair queue: one row per grant whose OpenFGA tuples must be brought in line
 * with Postgres after a write. Postgres writes it, never the application: triggers in
 * programmables.sql insert a row in the SAME transaction as the write that makes the tuples wrong —
 * a deleted grant (`remove`, with the keys its tuples expanded to), a permission taken out of a role
 * some grants use (`remove`, the removed keys), a new deny (`sync`). So a change that committed always
 * has its repair recorded, whichever code path made it, and a process that stops before its tuple
 * write cannot lose it. Since the first kinds, also: a permission added to a role a deny uses (`sync`),
 * a person put on or taken off a team (`team_member`), and a resource hierarchy edge added or removed
 * (`edge`).
 *
 * Which columns a row carries depends on its kind (`authz_tuple_repair_shape`): a grant row (`remove`,
 * `sync`) carries the grant's org, principal, effect and scope; a `team_member` row carries the person
 * (`principal_id`), the team (`resource_id`) and the team's org when it still exists; an `edge` row
 * carries the child (`resource_type`, `resource_id`) and the parent (`parent_type`, `parent_id`), and no
 * org. A `team_member` or `edge` row is reconciled to whether its row exists when it runs.
 *
 * A row that keeps failing is PARKED (`parked_at`, never retried) and reported to the operator; see
 * lib/authz/tuple-repair.ts.
 *
 * The write's own request still makes the first attempt (lib/authz/grant-revoke.ts); the reconcile
 * loop's `tuple-repair` task (lib/authz/tuple-repair.ts) re-runs every row once it is due and deletes
 * it when the reconcile succeeds. Re-running a reconcile that already succeeded changes nothing, so
 * the queue does not need to know whether the first attempt did. A row older than the alert age is
 * reported, and reported again each day it is still there (`alerted_at`). Rows that take access away
 * (`narrows`) are claimed before the rest.
 *
 * SERVICE-ROLE ONLY: RLS on with no app policy, and every grant revoked from the app role
 * (programmables.sql). No FK on `org_id` or `role_id`: the row must outlive the role and the grant it
 * repairs. It holds ids only, and lives minutes.
 */
export const authzTupleRepair = pgTable(
	"authz_tuple_repair",
	{
		id: uuid().primaryKey().defaultRandom(),
		// 'remove' (delete what `permission_keys` expanded to, keep what the subject's rows still need)
		// or 'sync' (write what the subject's rows need).
		kind: text().notNull(),
		org_id: uuid(),
		principal_type: text(),
		principal_id: uuid(),
		effect: text(),
		role_id: uuid(),
		permission_key: text(),
		permission_keys: text().array().notNull().default(sql`'{}'::text[]`),
		resource_type: text(),
		resource_id: uuid(),
		// An `edge` row's parent.
		parent_type: text(),
		parent_id: uuid(),
		attempts: integer().notNull().default(0),
		last_error: text(),
		// The first attempt is the request's own; the queue waits a minute before it re-runs the row.
		next_attempt_at: timestamp({ withTimezone: true })
			.notNull()
			.default(sql`now() + interval '1 minute'`),
		alerted_at: timestamp({ withTimezone: true }),
		// Set when the row was given up on after too many failed attempts; it is not retried after.
		parked_at: timestamp({ withTimezone: true }),
		// True when the change this row repairs TAKES ACCESS AWAY (an allow removed, a deny added, a
		// person taken off a team, an edge removed). The triggers set it; the worker claims these rows
		// first, so a backlog of additions cannot put a revocation behind it.
		narrows: boolean().notNull().default(false),
		created_at: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [
		index("idx_authz_tuple_repair_due").on(t.next_attempt_at),
		index("idx_authz_tuple_repair_created").on(t.created_at),
		check("authz_tuple_repair_kind", sql`${t.kind} IN ('remove', 'sync', 'team_member', 'edge')`),
		check(
			"authz_tuple_repair_shape",
			sql`(${t.kind} IN ('remove', 'sync') AND ${t.org_id} IS NOT NULL AND ${t.principal_type} IS NOT NULL AND ${t.principal_id} IS NOT NULL AND ${t.effect} IS NOT NULL AND ${t.resource_type} IS NOT NULL) OR (${t.kind} = 'team_member' AND ${t.principal_id} IS NOT NULL AND ${t.resource_id} IS NOT NULL) OR (${t.kind} = 'edge' AND ${t.resource_type} IS NOT NULL AND ${t.resource_id} IS NOT NULL AND ${t.parent_type} IS NOT NULL AND ${t.parent_id} IS NOT NULL)`,
		),
		check("authz_tuple_repair_principal_type", sql`${t.principal_type} IN ('user', 'team')`),
		check("authz_tuple_repair_effect", sql`${t.effect} IN ('allow', 'deny')`),
	],
);

export type Permission = typeof permission.$inferSelect;
export type Role = typeof role.$inferSelect;
export type Grant = typeof grants.$inferSelect;
export type ResourceHierarchyEdge = typeof resourceHierarchy.$inferSelect;
export type AuthzTupleRepair = typeof authzTupleRepair.$inferSelect;
export type AuthzActivityRow = typeof authzActivityLog.$inferSelect;
export type ActivityLastSeen = typeof activityLastSeen.$inferSelect;
