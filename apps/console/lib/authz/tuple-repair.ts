// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The durable tuple-repair queue's worker. Where OpenFGA decides (ee builds), a grant's tuples ARE its
// access, so a committed write that leaves them wrong must be repaired even when the process that made
// it stops first. Postgres records each repair in the same transaction as the write
// (`authz_tuple_repair`, filled by the triggers in programmables.sql); this drains it.
//
// The write's own request makes the first attempt (lib/authz/grant-revoke.ts) and answers
// `propagating` when it fails. The reconcile loop runs `drainTupleRepairs` every minute: it claims the
// due rows (`FOR UPDATE SKIP LOCKED`, so two instances never take the same row), re-runs each grant's
// reconcile and deletes the row once it succeeds. A reconcile that already succeeded changes nothing
// when run again, so the queue does not track whether the first attempt did. A failed row waits
// longer each time (`repairBackoffSeconds`), and a row still there after `REPAIR_ALERT_AGE_MINUTES`
// raises one alert for its organization AND one for the platform operator, whatever the
// organization's plan (`system.platform.authz_repair_overdue` on `ALETHIA_PLATFORM_ALERT_ORG_ID`, the
// route the background-loop alerts take), and again every `REPAIR_REALERT_HOURS` while it is still
// there. A row that has failed `REPAIR_PARK_ATTEMPTS` times is PARKED: never retried again, kept for a
// person, and counted in the operator's alert, which keeps repeating while any row is parked. A hosted
// deployment with no operator org logs that loudly, once per process, because then only the log has it.
//
// ORDER. Rows whose change TAKES ACCESS AWAY (`narrows`, set by the triggers) are claimed before the
// rest, then oldest first; and a pass keeps claiming while it fills whole batches, up to
// `REPAIR_PASS_BUDGET_MS`. So a bulk import that queues thousands of additions cannot put a revocation
// queued after it behind them.
//
// Rows of kind `team_member` and `edge` stand for a membership or a hierarchy edge rather than a grant;
// each is reconciled to whether its row exists when it runs (write the tuple if it does, delete it if
// not), so an add and a later removal queued for the same pair both end where Postgres is.
//
// With no ee/ loaded the tuple sync is a no-op: every row succeeds and is deleted on its first pass.

import { sql } from "drizzle-orm";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { AUTHZ_REPAIR_OVERDUE_EVENT } from "@/lib/alerts/catalog";
import { grantScopeFromRow } from "@/lib/authz/fga-tuples";
import { getTupleSync, type ScopedGrant } from "@/lib/authz/tuple-sync";
import type { Db } from "@/lib/db";
import { log } from "@/lib/observability/log";

/** The most rows one pass claims. A backlog drains over passes. */
export const REPAIR_BATCH = 100;

/** How long a row is reported after it was written and is still there, in minutes. */
export const REPAIR_ALERT_AGE_MINUTES = 15;

/** How long one pass keeps claiming batches while a backlog remains, in ms (the loop runs every minute). */
export const REPAIR_PASS_BUDGET_MS = 30_000;

/** How often a row still overdue or parked is reported again, in hours. */
export const REPAIR_REALERT_HOURS = 24;

/** After this many failed attempts a row is parked: about two days at the hourly cap. */
export const REPAIR_PARK_ATTEMPTS = 48;

/** The longest wait between two attempts at one row, in seconds. */
const REPAIR_MAX_BACKOFF_SECONDS = 3600;

/** A claimed `authz_tuple_repair` row, as the worker reads it. */
export type TupleRepairRow = {
	id: string;
	kind: string;
	org_id: string | null;
	principal_type: string | null;
	principal_id: string | null;
	effect: string | null;
	role_id: string | null;
	permission_key: string | null;
	permission_keys: string[];
	resource_type: string | null;
	resource_id: string | null;
	parent_type: string | null;
	parent_id: string | null;
	attempts: number;
};

/** What one pass did. */
export type TupleRepairResult = { repaired: number; failed: number; parked: number; alerted: number };

/** Seconds to wait before attempt `attempts + 1`: one minute, doubling, capped at an hour. */
export function repairBackoffSeconds(attempts: number): number {
	const exponent = Math.max(0, Math.min(attempts - 1, 12));
	return Math.min(60 * 2 ** exponent, REPAIR_MAX_BACKOFF_SECONDS);
}

/**
 * The grant a repair row stands for, as the tuple sync takes it, or null when its scope confers
 * nothing (an allow row that scopes to nothing, #4584) and so has no tuples. `permission_keys` are the
 * keys a `remove` takes away; the sync deletes only what those expand to.
 */
export function scopedGrantOfRepair(r: TupleRepairRow): ScopedGrant | null {
	if (r.org_id === null || r.principal_id === null || r.resource_type === null) return null;
	const scope = grantScopeFromRow({
		orgId: r.org_id,
		principalType: r.principal_type === "team" ? "team" : "user",
		principalId: r.principal_id,
		effect: r.effect === "deny" ? "deny" : "allow",
		resourceType: r.resource_type,
		resourceId: r.resource_id,
	});
	if (scope === null) return null;
	return { ...scope, roleId: r.role_id, permissionKey: r.permission_key, permissionKeys: r.permission_keys };
}

/** Whether the membership or edge a `team_member` or `edge` row stands for exists now. */
async function rowExists(db: Db, r: TupleRepairRow): Promise<boolean> {
	const found =
		r.kind === "team_member"
			? await db.execute(sql`
				select 1 from team_member where team_id = ${r.resource_id} and user_id = ${r.principal_id} limit 1
			`)
			: await db.execute(sql`
				select 1 from resource_hierarchy
				where child_type = ${r.resource_type} and child_id = ${r.resource_id}
				  and parent_type = ${r.parent_type} and parent_id = ${r.parent_id}
				limit 1
			`);
	return found.length > 0;
}

/**
 * Runs one row's reconcile: `sync` writes what the subject's rows need, `remove` also deletes; a
 * `team_member` or `edge` row writes its tuple when its row exists now and deletes it when not.
 */
async function repairOne(db: Db, r: TupleRepairRow): Promise<void> {
	const sync = getTupleSync();
	if (r.kind === "team_member") {
		if (r.resource_id === null || r.principal_id === null) return;
		if (await rowExists(db, r)) await sync.syncTeamMember(r.resource_id, r.principal_id);
		else await sync.removeTeamMember(r.resource_id, r.principal_id);
		return;
	}
	if (r.kind === "edge") {
		if (r.resource_type === null || r.resource_id === null || r.parent_type === null || r.parent_id === null) return;
		const edge = { childType: r.resource_type, childId: r.resource_id, parentType: r.parent_type, parentId: r.parent_id };
		if (await rowExists(db, r)) await sync.syncHierarchyEdge(edge);
		else await sync.removeHierarchyEdge(edge);
		return;
	}
	const grant = scopedGrantOfRepair(r);
	if (grant === null) return;
	if (r.kind === "sync") await sync.syncScopedGrant(grant);
	else await sync.removeScopedGrant(grant);
}

/** The error's message, bounded, for `last_error`. */
function errorText(err: unknown): string {
	const text = err instanceof Error ? err.message : String(err);
	return text.slice(0, 500);
}

/** Logged once per process when a hosted deployment has no operator org to alert. */
let operatorWarningLogged = false;

/**
 * On a hosted deployment with no `ALETHIA_PLATFORM_ALERT_ORG_ID`, logs once per process that overdue
 * and parked repairs reach nobody but the log. A self-managed instance may run without an operator org.
 */
function warnIfOperatorUnreachable(): void {
	if (operatorWarningLogged) return;
	if (process.env.ALETHIA_DEPLOYMENT_MODE !== "hosted" || process.env.ALETHIA_PLATFORM_ALERT_ORG_ID) return;
	operatorWarningLogged = true;
	log.error(
		"[authz] ALETHIA_PLATFORM_ALERT_ORG_ID is unset on a hosted deployment: overdue and parked tuple repairs alert no operator",
	);
}

/** Forgets the once-per-process warning. Tests only. */
export function resetTupleRepairWarnings(): void {
	operatorWarningLogged = false;
}

/**
 * Claims up to {@link REPAIR_BATCH} due rows, access-narrowing first, then oldest first, and repairs
 * each: deletes it on success, records the failure and pushes the next attempt back otherwise, parking
 * the row after {@link REPAIR_PARK_ATTEMPTS} failures.
 */
async function drainBatch(db: Db): Promise<{ claimed: number; repaired: number; failed: number; parked: number }> {
	// The claim moves each row 5 minutes ahead, so a pass that dies mid-way leaves its rows to a later
	// one rather than to a concurrent instance.
	const claimed = await db.execute<TupleRepairRow>(sql`
		update authz_tuple_repair
		set next_attempt_at = now() + interval '5 minutes', attempts = attempts + 1
		where id in (
			select id from authz_tuple_repair
			where next_attempt_at <= now() and parked_at is null
			order by narrows desc, next_attempt_at
			limit ${REPAIR_BATCH}
			for update skip locked
		)
		returning id, kind, org_id, principal_type, principal_id, effect, role_id, permission_key,
		          permission_keys, resource_type, resource_id, parent_type, parent_id, attempts
	`);
	let repaired = 0;
	let failed = 0;
	let parked = 0;
	for (const r of claimed) {
		try {
			await repairOne(db, r);
			await db.execute(sql`delete from authz_tuple_repair where id = ${r.id}`);
			repaired += 1;
		} catch (err: unknown) {
			failed += 1;
			if (r.attempts >= REPAIR_PARK_ATTEMPTS) {
				parked += 1;
				log.error("[authz] tuple repair parked after repeated failures", { repair_id: r.id, org_id: r.org_id ?? undefined, err });
				await db.execute(sql`
					update authz_tuple_repair
					set last_error = ${errorText(err)}, parked_at = now(), next_attempt_at = 'infinity'
					where id = ${r.id}
				`);
				continue;
			}
			log.warn("[authz] tuple repair failed; retrying later", { repair_id: r.id, org_id: r.org_id ?? undefined, err });
			await db.execute(sql`
				update authz_tuple_repair
				set last_error = ${errorText(err)},
				    next_attempt_at = now() + make_interval(secs => ${repairBackoffSeconds(r.attempts)})
				where id = ${r.id}
			`);
		}
	}
	return { claimed: claimed.length, repaired, failed, parked };
}

/**
 * One pass of the queue: claims and repairs batches ({@link drainBatch}) while they come back full, up
 * to {@link REPAIR_PASS_BUDGET_MS}; then reports the rows older than {@link REPAIR_ALERT_AGE_MINUTES}
 * that were not reported in the last {@link REPAIR_REALERT_HOURS}: one alert per organization, and one
 * to the platform operator with the overdue and the parked counts.
 */
export async function drainTupleRepairs(db: Db, now: () => number = Date.now): Promise<TupleRepairResult> {
	warnIfOperatorUnreachable();
	const started = now();
	let repaired = 0;
	let failed = 0;
	let parked = 0;
	for (;;) {
		const batch = await drainBatch(db);
		repaired += batch.repaired;
		failed += batch.failed;
		parked += batch.parked;
		if (batch.claimed < REPAIR_BATCH || now() - started >= REPAIR_PASS_BUDGET_MS) break;
	}

	const late = await db.execute<{ org_id: string | null; n: number }>(sql`
		with marked as (
			update authz_tuple_repair set alerted_at = now()
			where created_at < now() - make_interval(mins => ${REPAIR_ALERT_AGE_MINUTES})
			  and (alerted_at is null or alerted_at < now() - make_interval(hours => ${REPAIR_REALERT_HOURS}))
			returning org_id
		)
		select org_id, count(*)::int as n from marked group by org_id
	`);
	let overdue = 0;
	for (const { org_id, n } of late) {
		overdue += n;
		log.error("[authz] access changes not enforced in the tuple store", { org_id: org_id ?? undefined, count: n });
		if (org_id === null) continue;
		emitAlertEventSafe(org_id, "authz.grant.revoke", {
			title: `${n} access change(s) not yet enforced after ${REPAIR_ALERT_AGE_MINUTES} minutes; still retrying`,
			severity: "critical",
			action: "revoke",
			resource_type: "grant",
		});
	}
	if (overdue > 0 || parked > 0) await alertOperator(db, overdue, parked);
	return { repaired, failed, parked, alerted: late.length };
}

/**
 * Raises the platform operator's alert for this pass: `overdue` rows newly past the alert age, `parked`
 * rows given up on in this pass, and every parked row there is. It goes to the operator org named by
 * `ALETHIA_PLATFORM_ALERT_ORG_ID`, whatever the affected organizations' plans; unset, only the log has it.
 */
async function alertOperator(db: Db, overdue: number, parked: number): Promise<void> {
	const [total] = await db.execute<{ n: number }>(
		sql`select count(*)::int as n from authz_tuple_repair where parked_at is not null`,
	);
	const parkedTotal = total?.n ?? 0;
	log.error("[authz] tuple repairs need an operator", { overdue, parked, parked_total: parkedTotal });
	const operatorOrg = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
	if (!operatorOrg) return;
	emitAlertEventSafe(operatorOrg, AUTHZ_REPAIR_OVERDUE_EVENT, {
		title: `Access changes not enforced: ${overdue} overdue, ${parked} parked now, ${parkedTotal} parked in all`,
		summary: `Tuple repairs older than ${REPAIR_ALERT_AGE_MINUTES} minutes, or given up on after ${REPAIR_PARK_ATTEMPTS} attempts. Parked rows are not retried; read authz_tuple_repair where parked_at is set.`,
		severity: "critical",
		resource_type: "authz_tuple_repair",
	});
}
