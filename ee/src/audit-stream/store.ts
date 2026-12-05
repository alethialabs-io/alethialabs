// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The audit-stream worker's SQL, over the service connection (`CoreContext.db`). Every statement is
// a single autocommit statement: nothing holds a transaction open across a delivery, because an open
// transaction would hold back `pg_snapshot_xmin` — the very horizon the read below waits on — for
// every other stream in the instance.
//
// THE COMMIT-SAFE READ (spec §7.2, Q23). Activity ids are allocated at INSERT, and `recordActivity`
// is a fire-and-forget insert, so a row with a smaller id can commit after one with a larger id; a
// cursor on `id` alone would step past it for good. The cursor is `(xact_id, id)` instead, and a row
// is read only when its writing transaction is below `pg_snapshot_xmin(pg_current_snapshot())`: every
// transaction below that horizon has finished, so no row can still appear behind the cursor. A row
// whose transaction is at or above the horizon waits — `heldRowsExist` says so, and the worker looks
// again shortly instead of advancing past it.
//
// THE CLAIM (§7.2). A destination is claimed with `FOR UPDATE SKIP LOCKED` inside one UPDATE that
// stamps a lease: `next_attempt_at` moves to the lease's end (so no other worker finds it due) and
// `last_attempt_at` becomes the claim's token. Every write that ends the claim is conditional on that
// token and on `updated_at` (which only an owner's edit changes), so a worker whose lease expired, or
// whose destination an owner edited mid-delivery, writes no state. The cursor alone advances
// unconditionally, and only forwards: a batch that reached the destination was delivered.

import { type SQL, sql } from "drizzle-orm";
import type { ActivityRow } from "./envelope";
import { DATADOG_MAX_AGE_HOURS, LEASE_MS, RETENTION_DAYS } from "./policy";
import { bool, int, json, optStr, str } from "./rows";

/** A tagged-SQL runner over the service connection (`CoreContext.db` satisfies it). */
export interface StreamDb {
  execute(query: SQL): Promise<unknown[]>;
}

/** The delivery cursor: the last delivered row's `(xact_id, id)`, as text (both `int8`). */
export interface Cursor {
  xactId: string;
  id: string;
}

/** A destination as a claim hands it to the worker. `config` and `secret` are narrowed by ./config. */
export interface ClaimedDestination {
  id: string;
  orgId: string;
  name: string;
  kind: string;
  config: unknown;
  secret: unknown;
  state: "active" | "failing" | "invalid";
  consecutiveFailures: number;
  lastError: string | null;
  cursor: Cursor | null;
  /** RFC 3339: nothing written before it is sent (Q25). */
  startsAt: string;
  lastSuccessAt: string | null;
  /** The claim's token: `last_attempt_at` and `updated_at` as written by the claim, as text. */
  lease: { attemptedAt: string; updatedAt: string };
}

/** Which destinations a claim may take. */
export type ClaimScope =
  /** The destinations whose retry is due (the backoff timer). */
  | { kind: "due" }
  /** One organization's destinations that are idle or due (its activity log grew). */
  | { kind: "org"; orgId: string }
  /** Every destination that is idle or due (boot: catch up on what happened while nothing listened). */
  | { kind: "all" };

/** Reads the destination state column, refusing a value outside the three states. */
function stateOf(row: unknown): ClaimedDestination["state"] {
  const state = str(row, "state");
  if (state === "active" || state === "failing" || state === "invalid") return state;
  throw new Error(`audit-stream: unknown destination state ${state}`);
}

/** The predicate of a claim scope. An `invalid` or paused destination is never claimed. */
function scopePredicate(scope: ClaimScope): SQL {
  switch (scope.kind) {
    case "due":
      return sql`next_attempt_at <= now()`;
    case "org":
      return sql`org_id = ${scope.orgId}::uuid and (next_attempt_at is null or next_attempt_at <= now())`;
    case "all":
      return sql`(next_attempt_at is null or next_attempt_at <= now())`;
  }
}

/** `id` is none of `ids` (a pass does not claim a destination twice). */
function notAmong(ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`true`;
  return sql`not (id = any(${`{${ids.join(",")}}`}::uuid[]))`;
}

/**
 * Claims one destination in `scope` that is enabled, not `invalid`, not held by another claim and
 * not in `exclude`; null when there is none. The lease ends {@link LEASE_MS} from now.
 */
export async function claimDestination(
  db: StreamDb,
  scope: ClaimScope,
  exclude: readonly string[] = [],
): Promise<ClaimedDestination | null> {
  const lease = sql.raw(`interval '${Math.round(LEASE_MS / 1000)} seconds'`);
  const rows = await db.execute(sql`
    update audit_stream_destination d
       set next_attempt_at = clock_timestamp() + ${lease},
           last_attempt_at = clock_timestamp()
     where d.id = (
       select id from audit_stream_destination
        where enabled and state <> 'invalid' and ${scopePredicate(scope)} and ${notAmong(exclude)}
        order by next_attempt_at nulls first, id
        limit 1
        for update skip locked
     )
    returning d.id::text as id, d.org_id::text as org_id, d.name, d.kind, d.config, d.secret, d.state,
              d.consecutive_failures, d.last_error, d.cursor_xact_id::text as cursor_xact_id, d.cursor_id::text as cursor_id,
              to_char(d.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as starts_at,
              to_char(d.last_success_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_success_at,
              d.last_attempt_at::text as lease_attempted_at, d.updated_at::text as lease_updated_at
  `);
  const row: unknown = rows[0];
  if (row === undefined) return null;
  const cursorXact = optStr(row, "cursor_xact_id");
  const cursorId = optStr(row, "cursor_id");
  return {
    id: str(row, "id"),
    orgId: str(row, "org_id"),
    name: str(row, "name"),
    kind: str(row, "kind"),
    config: json(row, "config"),
    secret: json(row, "secret"),
    state: stateOf(row),
    consecutiveFailures: int(row, "consecutive_failures"),
    lastError: optStr(row, "last_error"),
    cursor: cursorXact !== null && cursorId !== null ? { xactId: cursorXact, id: cursorId } : null,
    startsAt: str(row, "starts_at"),
    lastSuccessAt: optStr(row, "last_success_at"),
    lease: { attemptedAt: str(row, "lease_attempted_at"), updatedAt: str(row, "lease_updated_at") },
  };
}

/** `(xact_id, id) > cursor`, or TRUE before the first delivery. */
function afterCursor(cursor: Cursor | null): SQL {
  if (cursor === null) return sql`true`;
  return sql`(xact_id, id) > (${cursor.xactId}::bigint, ${cursor.id}::bigint)`;
}

/** The transaction horizon: every transaction below it has finished. */
const HORIZON = sql`(pg_snapshot_xmin(pg_current_snapshot())::text)::bigint`;

/**
 * The next `limit` rows of the destination's organization past its cursor, in `(xact_id, id)` order,
 * from transactions below the horizon and written at or after `starts_at` (Q25). Rows written before
 * the `xact_id` column existed carry none and are never streamed.
 */
export async function readBatch(
  db: StreamDb,
  dest: Pick<ClaimedDestination, "orgId" | "startsAt">,
  cursor: Cursor | null,
  limit: number,
): Promise<ActivityRow[]> {
  const datadogAge = sql.raw(`interval '${DATADOG_MAX_AGE_HOURS} hours'`);
  const rows = await db.execute(sql`
    select id::text as id, xact_id::text as xact_id, org_id::text as org_id, actor_id::text as actor_id,
           action, resource_type, resource_id::text as resource_id, resource_name, decision, reason,
           to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as ts,
           ts < now() - ${datadogAge} as too_old_for_datadog
      from authz_activity_log
     where org_id = ${dest.orgId}::uuid
       and xact_id is not null
       and xact_id < ${HORIZON}
       and ts >= ${dest.startsAt}::timestamptz
       and ${afterCursor(cursor)}
     order by xact_id, id
     limit ${limit}
  `);
  return rows.map((row) => ({
    id: str(row, "id"),
    xactId: str(row, "xact_id"),
    orgId: str(row, "org_id"),
    actorId: str(row, "actor_id"),
    action: str(row, "action"),
    resourceType: str(row, "resource_type"),
    resourceId: optStr(row, "resource_id"),
    resourceName: optStr(row, "resource_name"),
    decision: bool(row, "decision"),
    reason: optStr(row, "reason"),
    ts: str(row, "ts"),
    tooOldForDatadog: bool(row, "too_old_for_datadog"),
  }));
}

/**
 * Whether committed rows past the cursor wait behind the horizon — an older transaction is still
 * open, so they cannot be read yet without risking a skip. The worker then looks again shortly.
 */
export async function heldRowsExist(
  db: StreamDb,
  dest: Pick<ClaimedDestination, "orgId" | "startsAt">,
  cursor: Cursor | null,
): Promise<boolean> {
  const rows = await db.execute(sql`
    select exists (
      select 1 from authz_activity_log
       where org_id = ${dest.orgId}::uuid
         and xact_id is not null
         and xact_id >= ${HORIZON}
         and ts >= ${dest.startsAt}::timestamptz
         and ${afterCursor(cursor)}
    ) as held
  `);
  return bool(rows[0], "held");
}

/** Moves the cursor forward to `to` (never back), whoever holds the claim now. */
export async function advanceCursor(db: StreamDb, destinationId: string, to: Cursor): Promise<void> {
  await db.execute(sql`
    update audit_stream_destination
       set cursor_xact_id = ${to.xactId}::bigint,
           cursor_id = ${to.id}::bigint
     where id = ${destinationId}::uuid
       and (cursor_xact_id is null or (cursor_xact_id, cursor_id) < (${to.xactId}::bigint, ${to.id}::bigint))
  `);
}

/** What ending a claim writes. */
export interface ClaimEnd {
  state: "active" | "failing" | "invalid";
  consecutiveFailures: number;
  lastError: string | null;
  /** Milliseconds from now to the next attempt; null = none (idle until its log grows, or stopped). */
  retryInMs: number | null;
  /** Whether a batch reached the destination during the claim. */
  delivered: boolean;
  /** Whether the state differs from the one the claim read. */
  stateChanged: boolean;
}

/**
 * Ends a claim: writes the state, the failure count, the error and the next attempt — only while the
 * claim still holds (same token, no owner edit since). Answers whether it did.
 */
export async function endClaim(db: StreamDb, dest: ClaimedDestination, end: ClaimEnd): Promise<boolean> {
  const next =
    end.retryInMs === null ? sql`null` : sql`clock_timestamp() + (${end.retryInMs}::int * interval '1 millisecond')`;
  const rows = await db.execute(sql`
    update audit_stream_destination
       set state = ${end.state},
           consecutive_failures = ${end.consecutiveFailures},
           last_error = ${end.lastError},
           next_attempt_at = ${next},
           last_success_at = case when ${end.delivered} then clock_timestamp() else last_success_at end,
           state_changed_at = case when ${end.stateChanged} then clock_timestamp() else state_changed_at end
     where id = ${dest.id}::uuid
       and last_attempt_at = ${dest.lease.attemptedAt}::timestamptz
       and updated_at = ${dest.lease.updatedAt}::timestamptz
    returning id
  `);
  return rows.length > 0;
}

/** The action of a stream's own events in the activity log (spec §4). */
export type StreamEventAction = "audit_stream.state_changed" | "audit_stream.gap";

/**
 * Writes one of the stream's own events to the organization's activity log, as the system actor. It
 * is then streamed like any other event — to this destination too, once it delivers again.
 */
export async function recordStreamEvent(
  db: StreamDb,
  input: { orgId: string; destinationId: string; destinationName: string; action: StreamEventAction; reason: string },
  systemActorId: string,
): Promise<void> {
  await db.execute(sql`
    insert into authz_activity_log (org_id, actor_id, action, resource_type, resource_id, resource_name, decision, reason)
    values (${input.orgId}::uuid, ${systemActorId}::uuid, ${input.action}, 'audit_stream_destination',
            ${input.destinationId}::uuid, ${input.destinationName}, true, ${input.reason})
  `);
}

/**
 * Whether the retention GC may have removed events this destination never sent (Q26), and if so the
 * instant before which they are gone. That is possible only once the destination has not delivered
 * for the whole retention window: its cursor row has been collected (or, before any delivery, its
 * start is older than the window). A destination that delivers keeps its cursor within the window.
 *
 * It does not prove events were lost — an organization with no activity in that window lost none —
 * so the gap it records says "may". It is recorded once: not again while an earlier gap event for
 * this destination is newer than its last delivery.
 */
export async function retentionGap(
  db: StreamDb,
  dest: Pick<ClaimedDestination, "id" | "orgId" | "cursor" | "startsAt" | "lastSuccessAt">,
): Promise<string | null> {
  const retention = sql.raw(`interval '${RETENTION_DAYS} days'`);
  const cursorGone =
    dest.cursor === null
      ? sql`${dest.startsAt}::timestamptz < now() - ${retention}`
      : sql`not exists (select 1 from authz_activity_log where id = ${dest.cursor.id}::bigint)`;
  const since = dest.lastSuccessAt ?? dest.startsAt;
  const rows = await db.execute(sql`
    select to_char((now() - ${retention}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as horizon
     where ${cursorGone}
       and not exists (
         select 1 from authz_activity_log
          where org_id = ${dest.orgId}::uuid
            and action = 'audit_stream.gap'
            and resource_id = ${dest.id}::uuid
            and reason like 'retention:%'
            and ts > ${since}::timestamptz
       )
  `);
  const row: unknown = rows[0];
  return row === undefined ? null : str(row, "horizon");
}
