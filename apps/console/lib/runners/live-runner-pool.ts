// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The live runners that could claim a lifecycle job, counted BEFORE the job is queued (#10725), so a
// job no live runner can read is refused with a sentence instead of queued and then failed.
//
// LIVE and the pool are the claim path's own definitions (programmables.sql
// live_runner_has_capabilities, written out the same way as lib/reconcile/waiting-for-runner.ts):
// ONLINE, heard from inside runner_liveness_window(), claiming or holding work, passing the claim's
// cloud-identity and provider filters, and either managed (a plan or deploy never requires a self
// runner) or a self runner of the job's org.

import "server-only";

import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import type { LiveRunnerPool } from "@/lib/runners/snapshot-capabilities";

/** The job a pool is counted for. */
export interface LiveRunnerPoolQuery {
	/** The org the job is filed under (the project's). */
	orgId: string;
	/** The job's cloud identity. */
	cloudIdentityId: string;
	/** The job's cloud. */
	provider: string;
	/** The capability being asked about. */
	capability: string;
}

/** Counts the live runners in a plan or deploy job's pool, by operator and by whether they advertise `capability`. */
export async function readLiveRunnerPool(db: Db, q: LiveRunnerPoolQuery): Promise<LiveRunnerPool> {
	const rows = await db.execute<{
		self_capable: number;
		self_incapable: number;
		managed_capable: number;
		managed_incapable: number;
	}>(sql`
		SELECT
		  count(*) FILTER (WHERE r.operator = 'self' AND ${q.capability} = ANY(r.capabilities))::int AS self_capable,
		  count(*) FILTER (WHERE r.operator = 'self' AND NOT (${q.capability} = ANY(r.capabilities)))::int AS self_incapable,
		  count(*) FILTER (WHERE r.operator = 'managed' AND ${q.capability} = ANY(r.capabilities))::int AS managed_capable,
		  count(*) FILTER (WHERE r.operator = 'managed' AND NOT (${q.capability} = ANY(r.capabilities)))::int AS managed_incapable
		  FROM public.runners r
		 WHERE r.status = 'ONLINE'
		   AND r.last_heartbeat > now() - public.runner_liveness_window()
		   AND (
		     r.last_claim_at > now() - public.runner_liveness_window()
		     OR EXISTS (
		       SELECT 1 FROM public.jobs k
		        WHERE k.runner_id = r.id AND k.status IN ('CLAIMED', 'PROCESSING')
		     )
		   )
		   AND (r.cloud_identity_id IS NULL OR r.cloud_identity_id = ${q.cloudIdentityId}::uuid)
		   AND (r.supported_providers IS NULL OR ${q.provider}::public.cloud_provider = ANY(r.supported_providers))
		   AND (r.operator = 'managed' OR (r.operator = 'self' AND r.org_id = ${q.orgId}::uuid))
	`);
	const [row] = [...rows];
	return {
		selfCapable: row?.self_capable ?? 0,
		selfIncapable: row?.self_incapable ?? 0,
		managedCapable: row?.managed_capable ?? 0,
		managedIncapable: row?.managed_incapable ?? 0,
	};
}
