// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Design history read model (#10694, GP-X-12): one environment's design changes, newest first, each
// with its actor, surface, approval and structural diff, read from the `design` member design writes
// record in `audit_log.changes` (lib/design-history/record.ts).
//
// SCOPE, on every read and never from the request:
//   · the caller's organization — explicitly (`projects.org_id = actor.orgId`) as well as by the
//     transaction's row-level security, whose owner arm would otherwise also admit the caller's
//     personal-workspace projects while they act in a team organization;
//   · the plan's Activity retention, clamped on the server the way the Activity log is (DECISIONS
//     A-39, lib/design-history/retention.ts): whatever cursor the caller sends, nothing older.
// A write that changed nothing (a no-op save still moves the revision) is not an entry.
//
// Paged by the console keyset standard over (created_at ms, audit id), like every list.

import "server-only";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { ResolvedScope } from "@/lib/authz/types";
import { withActorScope } from "@/lib/db";
import { auditLog, projects } from "@/lib/db/schema";
import { ACTOR_KINDS, EVENT_VIA } from "@/lib/events/kinds";
import { DESIGN_WRITE_ACTIONS } from "@/lib/projects/design-revision";
import { getEnterprise } from "@/lib/enterprise";
import { designHistoryRetentionDays, designHistoryRetentionFloor } from "./retention";
import {
	type KeysetListPage,
	type KeysetPageRequest,
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetSortKey,
} from "@/lib/queries/keyset";
import type { DesignChangeRecord } from "@/types/jsonb.types";

/** One Design history entry: when, by whom (the accountable person), and the recorded change. */
export interface DesignHistoryEntry {
	/** The audit row's id — also the environment's design revision after this change. */
	id: number;
	at: string;
	personId: string;
	design: DesignChangeRecord;
}

const changeValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** The stored `design` member, re-validated on read: the table is JSONB and outlives every writer. */
const designChangeRecordSchema = z.object({
	environment_id: z.string(),
	surface: z.enum(EVENT_VIA),
	actor: z.object({
		kind: z.enum(ACTOR_KINDS),
		via: z.enum(EVENT_VIA).nullable(),
		credential_ref: z.string().nullable(),
	}),
	approval_id: z.string().nullable(),
	components: z.array(
		z.object({
			kind: z.enum([
				"databases",
				"caches",
				"queues",
				"topics",
				"nosql_tables",
				"secrets",
				"storage_buckets",
				"container_registries",
				"helm_registries",
				"services",
				"source_repos",
				"network",
				"cluster",
				"dns",
				"repositories",
				"project",
			]),
			id: z.string(),
			name: z.string().nullable(),
			op: z.enum(["added", "removed", "changed"]),
			renamed_from: z.string().optional(),
			fields: z.array(
				z.object({ field: z.string(), from: changeValue, to: changeValue, redacted: z.literal(true).optional() }),
			),
		}),
	),
	truncated: z.number().int().nonnegative(),
});

/** What a Design history page is asked for: the environment, already resolved to ids, and the page. */
export interface DesignHistoryRequest extends KeysetPageRequest {
	projectId: string;
	environmentId: string;
}

/**
 * One page of environment `environmentId`'s Design history, as `actor` may read it. The caller has
 * already authorized `view` on the project; this read narrows to the actor's organization and the plan's
 * retention on its own. A row whose stored entry does not parse is left out rather than failing the page.
 */
export async function readDesignHistoryPage(
	actor: ResolvedScope,
	req: DesignHistoryRequest,
	now: Date = new Date(),
): Promise<KeysetListPage<DesignHistoryEntry>> {
	// The plan's entitlements from the scope, else resolved for the org now (a CLI actor may be built
	// without them), else Community (lib/design-history/retention.ts; #10834's helper replaces this).
	const entitlements = actor.entitlements ?? (await getEnterprise()?.resolveEntitlements?.(actor.orgId));
	const readScope = { orgId: actor.orgId, retentionDays: designHistoryRetentionDays(entitlements) };
	const sortKey = keysetSortKey(auditLog.created_at);
	const rows = await withActorScope(actor, (tx) =>
		tx
			.select({ id: auditLog.id, at: auditLog.created_at, personId: auditLog.user_id, design: sql<unknown>`${auditLog.changes}->'design'` })
			.from(auditLog)
			.innerJoin(projects, and(eq(projects.id, auditLog.project_id), eq(projects.org_id, readScope.orgId)))
			.where(
				and(
					eq(auditLog.project_id, req.projectId),
					inArray(auditLog.action, [...DESIGN_WRITE_ACTIONS]),
					sql`(${auditLog.changes}->'design'->>'environment_id' = ${req.environmentId}) IS TRUE`,
					sql`(${auditLog.changes}->'design'->'components' <> '[]'::jsonb) IS TRUE`,
					gte(auditLog.created_at, designHistoryRetentionFloor(readScope.retentionDays, now)),
					keysetAfter(sortKey, auditLog.id, req.cursor, "integer"),
				),
			)
			.orderBy(...keysetOrderBy(sortKey, auditLog.id))
			.limit(keysetFetchLimit(req.limit)),
	);
	const page = keysetPage(rows, req.limit, (r) => ({ at: r.at, id: r.id }));
	const entries: DesignHistoryEntry[] = [];
	for (const r of page.rows) {
		const design = designChangeRecordSchema.safeParse(r.design);
		if (design.success) entries.push({ id: r.id, at: r.at.toISOString(), personId: r.personId, design: design.data });
	}
	return { rows: entries, nextCursor: page.nextCursor, facets: null, universeEmpty: null };
}
