// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Starting a contract's Enterprise on its organization (#8081) — at activation when the start date has
// come, or from the sweep (./sweep.ts) on the start date. One function, so both reach the same answer.
//
// THE PRO HANDOVER (ruling of 2026-11-30: Pro ends AT the contract's start through the provider's API,
// and its unused time is credited on the first Enterprise invoice). While the org's row holds a LIVE
// Pro subscription, Enterprise is not written over it (./plan.ts says why: the subscription's webhook
// would write Pro back). Instead the handover is marked `due`, with the credit as it stands, and the
// sales inbox is told once. The caller then asks the provider to end the subscription
// (./pro-handover.ts `settleProHandover`), outside this transaction. Once the provider has accepted,
// this function is called again: a row whose only live subscription is the one the provider ended
// (`providerEndedAt`) is written over, and Enterprise starts. A failed provider call leaves the org on
// the Pro it pays for — never on Hobby — and the handover in the staff queue.
//
// THE WELCOME (#8227). Starting writes one `activation_welcome_notice` outbox row, keyed on the
// activation, so the org's owners are welcomed exactly once (./notice-sender.ts delivers it).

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
import { recordEnterpriseAudit } from "./audit";
import { activationSnapshot, planEndOf, welcomeNoticeRow } from "./records";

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
 * The live subscription that still stands in the way of Enterprise: `live`, unless it is the very one
 * the provider has accepted ending for this handover — its row has not heard yet, but it is over.
 */
export function endedAtProvider(
	handover: EnterpriseProHandover | null,
	live: { provider: "stripe" | "paddle"; subscriptionId: string } | null,
): { provider: "stripe" | "paddle"; subscriptionId: string } | null {
	if (!live) return null;
	if (handover?.providerEndedAt && handover.subscriptionId === live.subscriptionId) return null;
	return live;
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
	const live = endedAtProvider(activation.proHandover, livePlanSubscription(row));
	const snapshot = activationSnapshot(activation);
	if (live) {
		const previous = activation.proHandover?.subscriptionId === live.subscriptionId ? activation.proHandover : null;
		const handover: EnterpriseProHandover = {
			...(previous ?? {}),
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
		welcomeNoticeRow(activation, planEndsAt, now),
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
	await recordEnterpriseAudit(tx, {
		actor: activation.contactEmail,
		action: "enterprise_contract_start",
		orgId,
		input: {
			activationId: activation.id,
			activationKind: "contract",
			plan: "enterprise",
			seats: activation.seats,
			termStart: startsAt,
			termEnd: endsAt,
		},
	});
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
