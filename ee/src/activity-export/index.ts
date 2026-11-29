// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The activity export capability port (`ActivityExportPort` in @alethia/enterprise-api): the
// engine that builds an organization's activity log export.
//
// The activity log itself is core: core records it, pages it, and owns the query that reads it.
// This module performs the paid part, which is the export. Each operation decides the
// `activityExport` entitlement for the organization it names before anything else, and only then
// reads the log through the reader core hands it, for that same organization.

import type {
  ActivityExportEntry,
  ActivityExportPort,
  PortRefusal,
  PortResult,
} from "@alethia/enterprise-api";
import type { Entitlements } from "@/lib/authz/types";

/** The entitlement every operation of the port requires. */
export const ACTIVITY_EXPORT_CAPABILITY = "activityExport";

/** The refusal an organization without the entitlement is given. */
export const ACTIVITY_EXPORT_NOT_ENTITLED_MESSAGE = "Activity export requires an Enterprise license.";

/** The most entries one export holds: a larger cap than a page of the activity feed. */
export const ACTIVITY_EXPORT_LIMIT = 10_000;

/** The CSV header, in column order. */
export const ACTIVITY_EXPORT_COLUMNS = [
  "time",
  "actor",
  "action",
  "resource_type",
  "resource_id",
  "decision",
  "reason",
  "resource_name",
] as const;

/** What the port needs from the enterprise module. */
export interface ActivityExportPortDeps {
  /** The entitlements an organization holds: the instance licence when it grants, else its plan. */
  resolveEntitlements: (orgId: string) => Promise<Entitlements>;
}

/**
 * Escapes a value as a CSV cell (always quoted, doubled inner quotes). A value a spreadsheet would
 * read as a formula (leading `=`, `+`, `-`, `@`, tab or CR) is prefixed with `'`: the export
 * carries resource names (#6735), which are text a member typed, and opening the file must not
 * evaluate one.
 */
export function csvCell(value: string | boolean | null): string {
  const raw = value === null ? "" : String(value);
  const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${s.replace(/"/g, '""')}"`;
}

/** The CSV document for `entries`: the header row, then one row per entry, in the order given. */
export function activityCsv(entries: readonly ActivityExportEntry[]): string {
  const header = ACTIVITY_EXPORT_COLUMNS.join(",");
  const lines = entries.map((entry) =>
    [
      csvCell(entry.ts.toISOString()),
      csvCell(entry.actorEmail ?? entry.actorId),
      csvCell(entry.action),
      csvCell(entry.resourceType),
      csvCell(entry.resourceId),
      csvCell(entry.decision ? "allow" : "deny"),
      csvCell(entry.reason),
      csvCell(entry.resourceName),
    ].join(","),
  );
  return [header, ...lines].join("\n");
}

/** The refusal for an organization that does not hold the entitlement. */
function notEntitled(): PortRefusal {
  return {
    reason: "not-entitled",
    capability: ACTIVITY_EXPORT_CAPABILITY,
    message: ACTIVITY_EXPORT_NOT_ENTITLED_MESSAGE,
  };
}

/**
 * The refusal for a request that acts for organization `orgId`, or null when that organization
 * holds the entitlement. No organization at all is refused.
 */
async function activityExportRefusal(
  deps: ActivityExportPortDeps,
  orgId: string,
): Promise<PortRefusal | null> {
  if (!orgId) return notEntitled();
  return (await deps.resolveEntitlements(orgId)).activityExport === true ? null : notEntitled();
}

/**
 * The activity export port. Every operation decides its own entitlement before it reads anything.
 *
 * @param deps the entitlement resolver of the enterprise module
 */
export function activityExportPort(deps: ActivityExportPortDeps): ActivityExportPort {
  return {
    exportCsv: async (input, ctx): Promise<PortResult<string>> => {
      const refused = await activityExportRefusal(deps, input.organizationId);
      if (refused) return { ok: false, refusal: refused };
      const entries = await ctx.readEntries({ organizationId: input.organizationId, limit: ACTIVITY_EXPORT_LIMIT });
      return { ok: true, value: activityCsv(entries) };
    },
  };
}
