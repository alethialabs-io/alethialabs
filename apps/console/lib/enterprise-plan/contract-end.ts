// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// When an Enterprise contract ends (#8083): the notices, the grace and the move to Hobby. Run by the
// activation sweep (./sweep.ts) every hour.
//
// THE RULINGS (2026-11-28).
//   · Notices 60, 30 and 7 days before the term ends, To the admin contact and Cc the sales owner. They
//     are outbox rows (`contract_ending_notice`) carrying everything a template needs; the templates and
//     their sender are designed separately. Each is owed while the end is between the next lead and its
//     own (60: 30–60 days out; 30: 7–30; 7: 0–7), so a contract activated 20 days before its end is
//     told 30 and 7, not 60, and is never told twice for one end (the dedupe key names the end).
//   · Then 30 days of grace with everything working. The org's row already carries Enterprise until the
//     term end plus the grace (./plan.ts writes it so); the end itself is one more notice
//     (`contract_ended_notice`).
//   · Then Hobby, under the read-only rules a gift's end uses (lib/gifts/read-only.ts and its database
//     twin `org_gift_lapsed`): nobody is removed, nothing is deleted, the owner works within Hobby's
//     limits and everyone else is view-only. The row is written down (`community`, `canceled`) only
//     while it still holds THIS contract's Enterprise — a renewal, a purchase or any later grant is
//     never undone — and the activation is `ended`, which is what the read-only gate reads.
//
// A RENEWED CONTRACT is owed no notices: another contract activation for the same org, activated and
// running past this one's end, means Enterprise does not end here.

import { and, eq, gt, inArray, ne } from "drizzle-orm";
import { upsertOrgBilling } from "@/lib/billing/queries";
import type { Tx } from "@/lib/db";
import { enterpriseActivation, enterpriseEvent } from "@/lib/db/schema";
import type { EnterpriseActivation } from "@/lib/db/schema/enterprise";
import { recordEnterpriseAudit, SWEEP_ACTOR } from "./audit";
import { DAY_MS } from "./constants";
import { lockBillingRow, rowHoldsActivationPlan } from "./plan";
import { activationSnapshot, planEndOf } from "./records";

/** The leads a contract's end is announced at, longest first. */
export const CONTRACT_ENDING_LEADS = [60, 30, 7] as const;

/** One of `CONTRACT_ENDING_LEADS`. */
export type ContractEndingLead = (typeof CONTRACT_ENDING_LEADS)[number];

/** What one contract's pass did. */
export type ContractEndStep = { noticed: ContractEndingLead | "ended" | null; lapsed: boolean };

/**
 * The ending notice owed for a term ending at `termEnd`, at `now`: the shortest lead the end is within,
 * or null when it is more than 60 days out or already past.
 */
export function owedEndingLead(termEnd: Date, now: Date): ContractEndingLead | null {
	const left = termEnd.getTime() - now.getTime();
	if (left <= 0) return null;
	let owed: ContractEndingLead | null = null;
	for (const lead of CONTRACT_ENDING_LEADS) if (left <= lead * DAY_MS) owed = lead;
	return owed;
}

/** Whether another contract activation for the same org runs past `row`'s end. */
async function isRenewed(tx: Tx, row: EnterpriseActivation): Promise<boolean> {
	if (!row.organizationId || !row.termEnd) return false;
	const a = enterpriseActivation;
	const [next] = await tx
		.select({ id: a.id })
		.from(a)
		.where(
			and(
				eq(a.organizationId, row.organizationId),
				eq(a.kind, "contract"),
				ne(a.id, row.id),
				inArray(a.state, ["scheduled", "active"]),
				gt(a.termEnd, row.termEnd),
			),
		)
		.limit(1);
	return next !== undefined;
}

/**
 * One pass over one `active` contract (read `FOR UPDATE` by the caller): the notice it is owed, and the
 * move to Hobby once its grace is over.
 */
export async function settleContractEnd(tx: Tx, row: EnterpriseActivation, now: Date): Promise<ContractEndStep> {
	const none: ContractEndStep = { noticed: null, lapsed: false };
	if (row.kind !== "contract" || row.state !== "active" || !row.termEnd || !row.organizationId) return none;
	const graceEnd = planEndOf(row);
	if (!graceEnd) return none;
	const renewed = await isRenewed(tx, row);
	const snapshot = activationSnapshot(row);
	const endKey = row.termEnd.getTime();

	if (graceEnd.getTime() <= now.getTime()) {
		const billing = await lockBillingRow(tx, row.organizationId);
		const drop = rowHoldsActivationPlan(billing, graceEnd);
		if (drop) {
			await upsertOrgBilling(
				{
					organizationId: row.organizationId,
					plan: "community",
					status: "canceled",
					seats: null,
					currentPeriodEnd: graceEnd,
					stripeCustomerId: billing?.stripeCustomerId ?? null,
				},
				tx,
			);
		}
		await tx
			.update(enterpriseActivation)
			.set({ state: "ended", endedAt: now, updatedAt: now })
			.where(eq(enterpriseActivation.id, row.id));
		await recordEnterpriseAudit(tx, {
			actor: SWEEP_ACTOR,
			action: "enterprise_contract_lapse",
			orgId: row.organizationId,
			input: {
				activationId: row.id,
				activationKind: "contract",
				plan: drop ? "community" : "enterprise",
				termEnd: row.termEnd.toISOString(),
			},
		});
		await tx.insert(enterpriseEvent).values({
			kind: "contract_lapsed",
			activationId: row.id,
			organizationId: row.organizationId,
			payload: { kind: "contract_lapsed", droppedToHobby: drop },
			createdAt: now,
		});
		if (drop) {
			await tx
				.insert(enterpriseEvent)
				.values({
					kind: "contract_lapsed_notice",
					activationId: row.id,
					organizationId: row.organizationId,
					payload: {
						kind: "contract_lapsed_notice",
						audience: "admin_contact",
						ccSalesOwner: true,
						graceEnd: graceEnd.toISOString(),
						...snapshot,
					},
					dedupeKey: `activation:${row.id}:contract-lapsed:${endKey}`,
					createdAt: now,
				})
				.onConflictDoNothing();
		}
		return { noticed: null, lapsed: drop };
	}
	if (renewed) return none;

	if (row.termEnd.getTime() <= now.getTime()) {
		const written = await tx
			.insert(enterpriseEvent)
			.values({
				kind: "contract_ended_notice",
				activationId: row.id,
				organizationId: row.organizationId,
				payload: {
					kind: "contract_ended_notice",
					audience: "admin_contact",
					ccSalesOwner: true,
					graceEnd: graceEnd.toISOString(),
					...snapshot,
				},
				dedupeKey: `activation:${row.id}:contract-ended:${endKey}`,
				createdAt: now,
			})
			.onConflictDoNothing()
			.returning({ id: enterpriseEvent.id });
		return { noticed: written.length > 0 ? "ended" : null, lapsed: false };
	}

	const lead = owedEndingLead(row.termEnd, now);
	if (lead === null) return none;
	const written = await tx
		.insert(enterpriseEvent)
		.values({
			kind: "contract_ending_notice",
			activationId: row.id,
			organizationId: row.organizationId,
			payload: {
				kind: "contract_ending_notice",
				audience: "admin_contact",
				ccSalesOwner: true,
				leadDays: lead,
				graceEnd: graceEnd.toISOString(),
				...snapshot,
			},
			dedupeKey: `activation:${row.id}:contract-ending:${lead}:${endKey}`,
			createdAt: now,
		})
		.onConflictDoNothing()
		.returning({ id: enterpriseEvent.id });
	return { noticed: written.length > 0 ? lead : null, lapsed: false };
}

/** The latest term end the sweep looks at, at `now`: the longest lead out. */
export function contractEndHorizon(now: Date): Date {
	return new Date(now.getTime() + CONTRACT_ENDING_LEADS[0] * DAY_MS);
}
