// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Starting a contract's Enterprise on its organization (#8081) — at activation when the start date has
// come, or from the sweep (./sweep.ts) on the start date. One function, so both reach the same answer.
//
// THE PRO HANDOVER (ruling of 2026-11-28: Pro ends on the start date and its unused time is credited
// on the first Enterprise invoice). While the org's row holds a LIVE Pro subscription, Enterprise is not
// written (./plan.ts says why: the subscription's webhook would write Pro back over it). Instead the
// handover is marked `due` and the sales inbox is told, once, with the credit as it stands: the Pro
// subscription has to be ended at the provider, which the billing code cannot do yet (it can only
// cancel at period end, lib/billing/provider/types.ts). Until then the org stays on the Pro it pays for
// — never on Hobby. The sweep tries again every pass; once the row no longer holds the subscription
// live, Enterprise is written and the handover is `settled`, with the credit worked out again from the
// day Enterprise actually started, and the sales inbox is told the final figure.

import { eq } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { enterpriseActivation, enterpriseEvent } from "@/lib/db/schema";
import type { EnterpriseActivation } from "@/lib/db/schema/enterprise";
import type { EnterpriseProHandover } from "@/types/jsonb.types";
import {
	type ActivationBillingRow,
	livePlanSubscription,
	lockBillingRow,
	paidPaddlePeriod,
	proCredit,
	writeEnterprisePlan,
} from "./plan";
import { activationSnapshot, planEndOf } from "./records";

/** What starting a contract did. */
export type ContractStart =
	| { started: true; planEndsAt: Date }
	| { started: false; reason: "waiting_on_pro_handover" | "not_due" | "not_startable" };

/** The credit a handover is owed if Enterprise starts at `at`. */
async function handoverCredit(
	tx: Tx,
	sub: { provider: "stripe" | "paddle"; subscriptionId: string },
	row: ActivationBillingRow | null,
	at: Date,
): Promise<EnterpriseProHandover["credit"]> {
	const period = sub.provider === "paddle" ? await paidPaddlePeriod(tx, sub.subscriptionId, at) : null;
	return proCredit(at, period, row?.currentPeriodEnd ?? null);
}

/**
 * Starts `activation` (a `scheduled` contract, read `FOR UPDATE` by the caller) on its org at `now`,
 * if its start has come. Writes the plan, the state and the events on `tx`.
 */
export async function startContractOnTx(tx: Tx, activation: EnterpriseActivation, now: Date): Promise<ContractStart> {
	if (activation.kind !== "contract" || activation.state !== "scheduled") return { started: false, reason: "not_startable" };
	const orgId = activation.organizationId;
	const planEndsAt = planEndOf(activation);
	if (!orgId || !activation.termStart || !planEndsAt) return { started: false, reason: "not_startable" };
	if (activation.termStart.getTime() > now.getTime()) return { started: false, reason: "not_due" };

	const row = await lockBillingRow(tx, orgId);
	const live = livePlanSubscription(row);
	const snapshot = activationSnapshot(activation);
	if (live) {
		const handover: EnterpriseProHandover = {
			provider: live.provider,
			subscriptionId: live.subscriptionId,
			state: "due",
			credit: await handoverCredit(tx, live, row, now),
		};
		await tx
			.update(enterpriseActivation)
			.set({ proHandover: handover, updatedAt: now })
			.where(eq(enterpriseActivation.id, activation.id));
		await tx
			.insert(enterpriseEvent)
			.values({
				kind: "pro_handover_notice",
				activationId: activation.id,
				organizationId: orgId,
				payload: { kind: "pro_handover_notice", audience: "sales_inbox", handover, ...snapshot },
				dedupeKey: `activation:${activation.id}:pro-handover:due:${live.subscriptionId}`,
				createdAt: now,
			})
			.onConflictDoNothing();
		return { started: false, reason: "waiting_on_pro_handover" };
	}

	await writeEnterprisePlan(tx, orgId, row, activation.seats, planEndsAt);
	let settled: EnterpriseProHandover | null = null;
	if (activation.proHandover && activation.proHandover.state !== "settled") {
		settled = {
			...activation.proHandover,
			state: "settled",
			credit: await handoverCredit(tx, activation.proHandover, row, now),
		};
	}
	await tx
		.update(enterpriseActivation)
		.set({ state: "active", startedAt: now, updatedAt: now, ...(settled ? { proHandover: settled } : {}) })
		.where(eq(enterpriseActivation.id, activation.id));
	const startsAt = activation.termStart.toISOString();
	const endsAt = (activation.termEnd ?? planEndsAt).toISOString();
	await tx.insert(enterpriseEvent).values([
		{
			kind: "activation_started",
			activationId: activation.id,
			organizationId: orgId,
			payload: { kind: "activation_started", startsAt, endsAt, planEndsAt: planEndsAt.toISOString() },
			createdAt: now,
		},
		{
			kind: "activation_started_notice",
			activationId: activation.id,
			organizationId: orgId,
			payload: {
				kind: "activation_started_notice",
				audience: "admin_contact",
				planEndsAt: planEndsAt.toISOString(),
				...snapshot,
			},
			dedupeKey: `activation:${activation.id}:started`,
			createdAt: now,
		},
	]);
	if (settled) {
		await tx
			.insert(enterpriseEvent)
			.values({
				kind: "pro_handover_notice",
				activationId: activation.id,
				organizationId: orgId,
				payload: { kind: "pro_handover_notice", audience: "sales_inbox", handover: settled, ...snapshot },
				dedupeKey: `activation:${activation.id}:pro-handover:settled`,
				createdAt: now,
			})
			.onConflictDoNothing();
	}
	return { started: true, planEndsAt };
}
