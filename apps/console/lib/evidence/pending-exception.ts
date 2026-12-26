// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The organization's exception limit and the renewal an environment's next deploy carries (#10095, S4).
// Tables: lib/db/schema/verify-exceptions.ts. Rules: lib/evidence/exception-policy.ts.
//
// WHY A RENEWAL WAITS FOR A DEPLOY. An exception is read at a deploy's verification gate, from that
// deploy's own row; nothing re-reads it in between. So "renew" cannot edit the exception that already
// ran — that deploy is done, and its receipt sealed what it allowed. It writes the exception the NEXT
// deploy of the environment carries. `provisionProject` takes it in the transaction that inserts the
// DEPLOY, writes it IN the insert (so no runner can claim the job without it), and marks it consumed by
// that job. A deploy that names its own exception (Deploy with an exception) supersedes the pending
// one: it is cancelled, never merged.
//
// WHICH DEPLOYS CARRY ONE. Every deploy queued through `provisionProject`: the console, `POST
// /api/jobs`, the MCP and CLI apply path, and a git-mode sync. A promotion's deploy and the
// auto-heal re-apply build their own job and do NOT carry it, on purpose: neither is a person deciding
// to deploy this environment now, and an exception is a person's decision.

import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Executor } from "@/lib/approvals/binding";
import { environmentPendingExceptions, orgExceptionPolicy } from "@/lib/db/schema";
import { effectiveCapHours } from "@/lib/evidence/exception-policy";
import type { VerifyOverrideInput } from "@/types/jsonb.types";

/** The renewal waiting for an environment's next deploy, as the console shows it. */
export interface PendingRenewal {
	id: string;
	controls: string[];
	reason: string;
	by: string;
	/** When the renewed exception ends, ISO. */
	expiry: string;
	createdAt: string;
	/** The deploy whose exception it renews. */
	renewsJobId: string | null;
}

/** The longest an exception may run in `orgId`, in hours: the owner's setting, else 168. */
export async function readExceptionCapHours(db: Executor, orgId: string): Promise<number> {
	const [row] = await db
		.select({ maxHours: orgExceptionPolicy.max_hours })
		.from(orgExceptionPolicy)
		.where(eq(orgExceptionPolicy.org_id, orgId))
		.limit(1);
	return effectiveCapHours(row?.maxHours ?? null);
}

/** The owner's setting as stored: null when no owner has chosen one (the default applies). */
export async function readExceptionPolicy(
	db: Executor,
	orgId: string,
): Promise<{ maxHours: number | null; capHours: number; updatedAt: string | null }> {
	const [row] = await db
		.select({ maxHours: orgExceptionPolicy.max_hours, updatedAt: orgExceptionPolicy.updated_at })
		.from(orgExceptionPolicy)
		.where(eq(orgExceptionPolicy.org_id, orgId))
		.limit(1);
	const maxHours = row?.maxHours ?? null;
	return { maxHours, capHours: effectiveCapHours(maxHours), updatedAt: row?.updatedAt.toISOString() ?? null };
}

/** Sets `orgId`'s limit to `maxHours` (null returns it to the default), as `userId`. */
export async function writeExceptionPolicy(db: Executor, orgId: string, userId: string, maxHours: number | null) {
	await db
		.insert(orgExceptionPolicy)
		.values({ org_id: orgId, max_hours: maxHours, updated_by: userId })
		.onConflictDoUpdate({
			target: orgExceptionPolicy.org_id,
			set: { max_hours: maxHours, updated_by: userId, updated_at: sql`now()` },
		});
}

/** The open-renewal predicate for one environment: not consumed, not cancelled. */
function openFor(environmentId: string) {
	return and(
		eq(environmentPendingExceptions.environment_id, environmentId),
		isNull(environmentPendingExceptions.consumed_at),
		isNull(environmentPendingExceptions.cancelled_at),
	);
}

/** Maps a row to what the console shows. */
function toRenewal(row: typeof environmentPendingExceptions.$inferSelect): PendingRenewal {
	return {
		id: row.id,
		controls: row.controls,
		reason: row.reason,
		by: row.created_by,
		expiry: row.expiry.toISOString(),
		createdAt: row.created_at.toISOString(),
		renewsJobId: row.renews_job_id,
	};
}

/** The renewal waiting for `environmentId`'s next deploy, if any (an expired one included: the page says so). */
export async function readPendingRenewal(db: Executor, environmentId: string): Promise<PendingRenewal | null> {
	const [row] = await db.select().from(environmentPendingExceptions).where(openFor(environmentId)).limit(1);
	return row ? toRenewal(row) : null;
}

/**
 * Records a renewal for the environment's next deploy, replacing (cancelling) any renewal already
 * waiting there. Run inside one transaction so the partial unique index never sees two open rows.
 */
export async function writePendingRenewal(
	tx: Executor,
	row: {
		orgId: string;
		projectId: string;
		environmentId: string;
		controls: string[];
		reason: string;
		by: string;
		expiry: Date;
		renewsJobId: string;
	},
): Promise<PendingRenewal> {
	await tx
		.update(environmentPendingExceptions)
		.set({ cancelled_at: sql`now()`, cancelled_by: row.by })
		.where(openFor(row.environmentId));
	const [written] = await tx
		.insert(environmentPendingExceptions)
		.values({
			org_id: row.orgId,
			project_id: row.projectId,
			environment_id: row.environmentId,
			controls: row.controls,
			reason: row.reason,
			created_by: row.by,
			expiry: row.expiry,
			renews_job_id: row.renewsJobId,
		})
		.returning();
	if (!written) throw new Error("renewal not recorded");
	return toRenewal(written);
}

/**
 * Withdraws the renewal waiting on `environmentId` (when `id` is given, only that one). Returns
 * whether one was withdrawn: false when it had already been consumed, replaced or withdrawn.
 */
export async function cancelPendingRenewal(
	tx: Executor,
	environmentId: string,
	by: string | null,
	id?: string,
): Promise<boolean> {
	const rows = await tx
		.update(environmentPendingExceptions)
		.set({ cancelled_at: sql`now()`, cancelled_by: by })
		.where(id ? and(openFor(environmentId), eq(environmentPendingExceptions.id, id)) : openFor(environmentId))
		.returning({ id: environmentPendingExceptions.id });
	return rows.length > 0;
}

/**
 * The renewal `environmentId`'s next deploy would carry, as the override it writes: open and not yet
 * past its end. Called in the transaction that inserts the DEPLOY. No row lock: two deploys queued in
 * the same instant may both carry it, which is harmless — it is the same exception, for the same
 * environment — and {@link settlePendingRenewal}'s conditional update records the first as the one
 * that consumed it.
 */
export async function takePendingRenewal(
	tx: Executor,
	environmentId: string,
): Promise<{ id: string; override: VerifyOverrideInput } | null> {
	const [row] = await tx
		.select()
		.from(environmentPendingExceptions)
		.where(and(openFor(environmentId), gt(environmentPendingExceptions.expiry, sql`now()`)))
		.limit(1);
	if (!row) return null;
	return {
		id: row.id,
		override: { controls: row.controls, reason: row.reason, by: row.created_by, expiry: row.expiry.toISOString() },
	};
}

/**
 * Settles the environment's renewal once its deploy is inserted: consumed by `jobId` when that deploy
 * carries it (`takenId`), otherwise cancelled because the deploy named its own exception.
 */
export async function settlePendingRenewal(
	tx: Executor,
	environmentId: string,
	jobId: string,
	outcome: { takenId: string } | { supersededBy: string },
): Promise<void> {
	if ("takenId" in outcome) {
		await tx
			.update(environmentPendingExceptions)
			.set({ consumed_job_id: jobId, consumed_at: sql`now()` })
			.where(and(openFor(environmentId), eq(environmentPendingExceptions.id, outcome.takenId)));
		return;
	}
	await cancelPendingRenewal(tx, environmentId, outcome.supersededBy);
}
