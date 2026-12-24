// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which audit rows count toward ONE ENVIRONMENT's design revision.
//
// A design belongs to an environment: a save reconciles that environment's components only
// (`updateProjectDesign` in app/server/actions/projects.ts). Its REVISION is the id of the latest
// design-write audit row (`CREATED` or `UPDATED`) of that environment. Before this module the
// revision was the project's latest such row, so a save to environment A moved environment B's
// revision too: an agent that read B and then patched it after a save to A was refused as stale
// (`apply_design_patch` answered `conflict` for a design nobody had changed), and the board called
// B's current plan stale ("design-changed").
//
// Every design write now records `changes.environment_id`. A row that names no environment counts
// toward EVERY environment of its project: those are the rows written before the field was
// recorded, which cannot be attributed, so each environment's revision stays what it was and only
// grows. Never counting them would make an environment's revision go DOWN, and a base revision an
// agent already holds would then match a design that has since changed.

import { type SQL, and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { auditLog } from "@/lib/db/schema";

/** The audit actions that write a design. */
export const DESIGN_WRITE_ACTIONS = ["CREATED", "UPDATED"] as const;

/** The environment a design-write audit row names, as text; null on a row written before it was recorded. */
const rowEnvironment = sql<string | null>`${auditLog.changes}->>'environment_id'`;

/**
 * The audit rows that count toward environment `environmentId`'s design revision within project
 * `projectId`: its design writes, plus the design writes that name no environment (see the header).
 */
export function designWritesOfEnvironment(projectId: string, environmentId: string): SQL {
	const condition = and(
		eq(auditLog.project_id, projectId),
		inArray(auditLog.action, [...DESIGN_WRITE_ACTIONS]),
		or(isNull(rowEnvironment), eq(rowEnvironment, environmentId)),
	);
	// `and` answers undefined only when handed no condition; it is handed three.
	return condition ?? sql`false`;
}
