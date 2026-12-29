// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import type { PlanCounts } from "./approvals";

// A plan's resource counts, counted IN SQL so a list read never pulls a plan's JSON (which can run to
// megabytes) to the server just to count it. One ladder for every reader — the approvals list and the
// Evidence chain's Planned step — and it is lib/plan/parse-plan.ts `resolveAction`'s: create AND
// delete is a replace; else create; else update; else delete; anything else (a read, a no-op) is not
// counted.

/** The two columns of a job row the counts read: `jobs` itself, or an alias of it. */
interface JobTable {
	id: AnyColumn;
	execution_metadata: AnyColumn;
}

/** The plan's `resource_changes` on `job`, or an empty array when the stored plan has none readable. */
function planChanges(job: JobTable): SQL {
	return sql`(case when jsonb_typeof(${job.execution_metadata}->'plan_result'->'resource_changes') = 'array' then ${job.execution_metadata}->'plan_result'->'resource_changes' else '[]'::jsonb end)`;
}

/** `job`'s plan counts as a jsonb object, or null when there is no such job or it stored no plan. */
export function planCountsSqlOf(job: JobTable): SQL<PlanCounts | null> {
	return sql<PlanCounts | null>`(case when ${job.id} is null or ${job.execution_metadata}->'plan_result' is null then null else (
	select jsonb_build_object(
		'create', count(*) filter (where x.a ? 'create' and not x.a ? 'delete'),
		'update', count(*) filter (where x.a ? 'update' and not x.a ? 'create'),
		'replace', count(*) filter (where x.a ? 'create' and x.a ? 'delete'),
		'delete', count(*) filter (where x.a ? 'delete' and not x.a ? 'create' and not x.a ? 'update'))
	from jsonb_array_elements(${planChanges(job)}) rc,
	lateral (select case when jsonb_typeof(rc->'change'->'actions') = 'array' then rc->'change'->'actions' else '[]'::jsonb end as a) x
) end)`;
}

/** A counts object as Postgres returned it (numbers may arrive as strings), or null. */
export function countsOf(value: unknown): PlanCounts | null {
	if (value === null || typeof value !== "object") return null;
	const n = (key: string): number => {
		const v: unknown = Reflect.get(value, key);
		const num = typeof v === "number" ? v : typeof v === "string" ? Number(v) : 0;
		return Number.isFinite(num) ? num : 0;
	};
	return { create: n("create"), update: n("update"), replace: n("replace"), delete: n("delete") };
}
