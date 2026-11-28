// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The phantom usage a gate adds to what it measured, for a TEST organization (#7985).
//
// Every gate that reads it — assertUsageAllowed, assertJobQuotaAllowed, the AI guard's two paths,
// the AI spend alert, and the usage the console and CLI display — adds these numbers to its own
// count and then makes exactly the comparison it always made. The concurrency cap reads the same
// row in SQL (programmables.sql `org_managed_inflight`). Nothing that REPORTS usage to a payment
// provider reads it: the Paddle overage sweeper and the runner-minutes meter see only real jobs.
//
// An organization with no `test_organization` row — every real customer — reads zeros. A read that
// fails also reads zeros: a phantom is a testing convenience, and it must never be the reason a
// real gate errors.

import "server-only";
import { eq } from "drizzle-orm";
import { type Db, getServiceDb, type Tx } from "@/lib/db";
import { testOrganization } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { NO_PHANTOM_USAGE, type PhantomUsage } from "./presets";

/** Reads the phantom usage row on `db`; zeros when there is none. Throws on a failed read. */
async function readPhantomUsage(orgId: string, db: Db | Tx): Promise<PhantomUsage> {
	const [row] = await db
		.select({
			runnerMinutes: testOrganization.phantomRunnerMinutes,
			dailyJobs: testOrganization.phantomDailyJobs,
			inflightJobs: testOrganization.phantomInflightJobs,
			aiSessionCredits: testOrganization.phantomAiSessionCredits,
			aiWeeklyCredits: testOrganization.phantomAiWeeklyCredits,
		})
		.from(testOrganization)
		.where(eq(testOrganization.organizationId, orgId))
		.limit(1);
	return row ?? { ...NO_PHANTOM_USAGE };
}

/** Logs a failed read and answers zeros. */
function zerosAfter(orgId: string, err: unknown): PhantomUsage {
	log.error("[test-org] phantom usage read failed; reading zeros", { org_id: orgId, err });
	return { ...NO_PHANTOM_USAGE };
}

/** The phantom usage for an organization, on the pool: zeros unless it is a test organization. */
export async function phantomUsage(orgId: string): Promise<PhantomUsage> {
	try {
		return await readPhantomUsage(orgId, getServiceDb());
	} catch (err) {
		return zerosAfter(orgId, err);
	}
}

/**
 * {@link phantomUsage} on an open transaction, inside a savepoint: a failed read on `tx` itself would
 * abort the caller's transaction, so it rolls back the savepoint alone and reads zeros.
 */
export async function phantomUsageInTx(tx: Tx, orgId: string): Promise<PhantomUsage> {
	try {
		return await tx.transaction((sp) => readPhantomUsage(orgId, sp));
	} catch (err) {
		return zerosAfter(orgId, err);
	}
}
