// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Enterprise activation sweep (#8081), booted from the reconcile loop (lib/reconcile/loop.ts)
// every hour. Each pass visits every candidate of each step:
//
//   1. CONTRACTS DUE TO START. A `scheduled` contract whose start date has come is started on its org
//      (./start.ts) — or, while the org still pays a live Pro subscription, its handover is marked due,
//      the sales inbox told once, and the provider asked to end that subscription now
//      (./pro-handover.ts). A provider that refuses is asked again on the next pass.
//   2. PILOTS THAT ENDED. A running pilot past its end is told once (`pilot_ended_notice`, keyed on the
//      end, so an extended pilot is told again for its new end). Seven days later, still unsigned, the
//      org returns to the plan it had before the pilot (./plan.ts `restorePreviousPlan`, which writes
//      nothing if the row no longer holds the pilot's own Enterprise), and the pilot is `ended`.
//   3. CONTRACTS NEARING OR PAST THEIR END (#8083, ./contract-end.ts): the 60-, 30- and 7-day notices,
//      the ended notice, and after 30 days of grace the move to Hobby.
//   4. THE EMAILS THIS MODULE SENDS ITSELF (./notice-sender.ts): the welcome to the org's owners and
//      the contact-sales confirmation link, each retried here if its first send failed.
//
// Every write happens under the activation's row lock (`FOR UPDATE SKIP LOCKED`), so overlapping passes
// on several instances act on each activation once; every outbox row carries a dedupe key besides.

import { and, asc, eq, gt, lte } from "drizzle-orm";
import { getServiceDb, type Tx } from "@/lib/db";
import { enterpriseActivation, enterpriseEvent } from "@/lib/db/schema";
import type { EnterpriseActivation } from "@/lib/db/schema/enterprise";
import type { EnterprisePreviousPlan } from "@/types/jsonb.types";
import { recordEnterpriseAudit, SWEEP_ACTOR } from "./audit";
import { contractEndHorizon, settleContractEnd } from "./contract-end";
import { runEnterpriseNoticeSend } from "./notice-sender";
import { settleProHandover } from "./pro-handover";
import { restorePreviousPlan } from "./plan";
import { activationSnapshot, planEndOf } from "./records";
import { startContractOnTx } from "./start";

/** Ids are read this many at a time; every candidate is visited each pass. */
const SWEEP_PAGE = 100;

/** What a pass did — flat counts, for the reconcile heartbeat. */
export type EnterpriseSweepResult = {
	contractsStarted: number;
	contractsWaitingOnPro: number;
	proHandoversEnded: number;
	proHandoversFailed: number;
	pilotsEnded: number;
	pilotsReturned: number;
	contractEndNotices: number;
	contractsLapsed: number;
	noticesSent: number;
};

/**
 * The ids of every activation in `state` of `kind` whose `column` is at or before `upTo`, read in pages
 * by id. Every candidate is visited, so one that has nothing to do this pass (a contract already told
 * its 60-day notice) never starves the ones behind it. The set is Enterprise contracts and pilots: small.
 */
async function dueIds(
	kind: EnterpriseActivation["kind"],
	state: EnterpriseActivation["state"],
	column: typeof enterpriseActivation.termStart | typeof enterpriseActivation.termEnd,
	upTo: Date,
): Promise<string[]> {
	const a = enterpriseActivation;
	const ids: string[] = [];
	for (;;) {
		const last = ids.at(-1);
		const rows = await getServiceDb()
			.select({ id: a.id })
			.from(a)
			.where(and(eq(a.kind, kind), eq(a.state, state), lte(column, upTo), last ? gt(a.id, last) : undefined))
			.orderBy(asc(a.id))
			.limit(SWEEP_PAGE);
		ids.push(...rows.map((r) => r.id));
		if (rows.length < SWEEP_PAGE) return ids;
	}
}

/** Runs `fn` on activation `id` under its row lock, skipping it when another pass holds it. */
async function withLockedActivation<T>(id: string, fn: (tx: Tx, row: EnterpriseActivation) => Promise<T>): Promise<T | null> {
	return getServiceDb().transaction(async (tx) => {
		const [row] = await tx.select().from(enterpriseActivation).where(eq(enterpriseActivation.id, id)).for("update", { skipLocked: true });
		return row ? fn(tx, row) : null;
	});
}

/** Whether a pilot is over its grace at `now`, and so returns the org to its previous plan. */
export function pilotGraceOver(row: Pick<EnterpriseActivation, "kind" | "termEnd">, now: Date): boolean {
	const end = planEndOf(row);
	return end !== null && end.getTime() <= now.getTime();
}

/** Step 2 for one pilot: the ended notice, and once its grace is over, the return. */
async function settlePilot(tx: Tx, row: EnterpriseActivation, now: Date): Promise<{ ended: boolean; returned: boolean }> {
	if (row.kind !== "pilot" || row.state !== "active" || !row.termEnd || !row.organizationId) return { ended: false, returned: false };
	if (row.termEnd.getTime() > now.getTime()) return { ended: false, returned: false };
	const graceEnd = planEndOf(row);
	if (!graceEnd) return { ended: false, returned: false };
	const snapshot = activationSnapshot(row);
	const endKey = row.termEnd.getTime();
	const written = await tx
		.insert(enterpriseEvent)
		.values([
			{
				kind: "pilot_ended",
				activationId: row.id,
				organizationId: row.organizationId,
				payload: { kind: "pilot_ended", termEnd: row.termEnd.toISOString(), graceEnd: graceEnd.toISOString() },
				dedupeKey: `activation:${row.id}:pilot-ended-record:${endKey}`,
				createdAt: now,
			},
			{
				kind: "pilot_ended_notice",
				activationId: row.id,
				organizationId: row.organizationId,
				payload: { kind: "pilot_ended_notice", audience: "admin_contact", graceEnd: graceEnd.toISOString(), ...snapshot },
				dedupeKey: `activation:${row.id}:pilot-ended:${endKey}`,
				createdAt: now,
			},
		])
		.onConflictDoNothing()
		.returning({ id: enterpriseEvent.id });
	if (!pilotGraceOver(row, now)) return { ended: written.length > 0, returned: false };

	const previous: EnterprisePreviousPlan = row.previousPlan ?? {
		hadRow: false,
		plan: "community",
		status: "none",
		seats: null,
		currentPeriodEnd: null,
	};
	await restorePreviousPlan(tx, row.organizationId, previous, graceEnd);
	await tx
		.update(enterpriseActivation)
		.set({ state: "ended", endedAt: now, updatedAt: now })
		.where(eq(enterpriseActivation.id, row.id));
	await recordEnterpriseAudit(tx, {
		actor: SWEEP_ACTOR,
		action: "enterprise_pilot_end",
		orgId: row.organizationId,
		input: { activationId: row.id, activationKind: "pilot", plan: previous.plan, termEnd: row.termEnd.toISOString() },
	});
	await tx.insert(enterpriseEvent).values([
		{
			kind: "pilot_returned",
			activationId: row.id,
			organizationId: row.organizationId,
			payload: { kind: "pilot_returned", restored: previous.plan },
			createdAt: now,
		},
		{
			kind: "pilot_returned_notice",
			activationId: row.id,
			organizationId: row.organizationId,
			payload: { kind: "pilot_returned_notice", audience: "admin_contact", restored: previous.plan, ...snapshot },
			dedupeKey: `activation:${row.id}:pilot-returned`,
			createdAt: now,
		},
	]);
	return { ended: written.length > 0, returned: true };
}

/** One pass of the activation sweep. */
export async function runEnterpriseSweep(now: Date = new Date()): Promise<EnterpriseSweepResult> {
	const result: EnterpriseSweepResult = {
		contractsStarted: 0,
		contractsWaitingOnPro: 0,
		proHandoversEnded: 0,
		proHandoversFailed: 0,
		pilotsEnded: 0,
		pilotsReturned: 0,
		contractEndNotices: 0,
		contractsLapsed: 0,
		noticesSent: 0,
	};
	for (const id of await dueIds("contract", "scheduled", enterpriseActivation.termStart, now)) {
		const start = await withLockedActivation(id, (tx, row) => startContractOnTx(tx, row, now));
		if (start?.started) result.contractsStarted += 1;
		else if (start?.reason === "waiting_on_pro_handover") {
			const settled = await settleProHandover(id, SWEEP_ACTOR, now);
			if (settled.outcome === "ended") {
				result.proHandoversEnded += 1;
				if (settled.start.started) result.contractsStarted += 1;
			} else {
				if (settled.outcome === "failed") result.proHandoversFailed += 1;
				result.contractsWaitingOnPro += 1;
			}
		}
	}
	for (const id of await dueIds("pilot", "active", enterpriseActivation.termEnd, now)) {
		const settled = await withLockedActivation(id, (tx, row) => settlePilot(tx, row, now));
		if (settled?.ended) result.pilotsEnded += 1;
		if (settled?.returned) result.pilotsReturned += 1;
	}
	for (const id of await dueIds("contract", "active", enterpriseActivation.termEnd, contractEndHorizon(now))) {
		const step = await withLockedActivation(id, (tx, row) => settleContractEnd(tx, row, now));
		if (step?.noticed) result.contractEndNotices += 1;
		if (step?.lapsed) result.contractsLapsed += 1;
	}
	result.noticesSent = (await runEnterpriseNoticeSend()).sent;
	return result;
}
