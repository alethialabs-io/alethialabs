// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// One activity-log row as it goes on the wire (`AuditStreamEvent`, editions identity spec §4). The
// envelope is the same for every destination kind; each kind only wraps it (./requests).

import type { AuditStreamEvent } from "@/types/jsonb.types";

/** One `authz_activity_log` row, as ./store reads it for delivery. */
export interface ActivityRow {
  /** The row's id, as text (an `int8`). */
  id: string;
  /** The writing transaction's id, as text (an `int8`); the cursor's first half. */
  xactId: string;
  orgId: string;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  resourceName: string | null;
  decision: boolean;
  reason: string | null;
  /** RFC 3339, UTC, microseconds. */
  ts: string;
  /** Whether the row is older than Datadog's intake accepts (./policy `DATADOG_MAX_AGE_HOURS`). */
  tooOldForDatadog: boolean;
}

/**
 * The event's stable id, `${org_id}:${activity_id}`. A retry, a replay after an outage and a second
 * worker that took over an expired claim all send the same id, so a receiver drops duplicates on it.
 */
export function eventId(row: Pick<ActivityRow, "orgId" | "id">): string {
  return `${row.orgId}:${row.id}`;
}

/** The wire envelope of one row. */
export function toEvent(row: ActivityRow): AuditStreamEvent {
  return {
    id: eventId(row),
    org_id: row.orgId,
    ts: row.ts,
    actor_id: row.actorId,
    action: row.action,
    resource: { type: row.resourceType, id: row.resourceId, name: row.resourceName },
    decision: row.decision ? "allow" : "deny",
    reason: row.reason,
    schema_version: 1,
  };
}
