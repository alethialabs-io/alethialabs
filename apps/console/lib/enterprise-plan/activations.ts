// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise activations, staff side (#8081): create one (a contract or a pilot) for ONE named admin
// contact, resend or revoke its link, extend a pilot, and read them. Reached only from the platform
// API (app/api/internal/platform/enterprise/**), which has already checked the staff app's bearer and
// verified the acting staff member's Access token; `staffEmail` here is that verified address.
//
// Every act writes an `enterprise_event` row in the same transaction as the act. Creating and
// resending also write the link's email to the outbox (`activation_link_notice`), keyed on the link
// generation, so each link is sent once. The link is never stored or returned (./link.ts).
//
// WHAT CREATING REFUSES, before anything is written:
//   · an organization, request or source contract that does not exist;
//   · a source contract, or a running pilot of the same request, for a DIFFERENT organization than
//     the one given — a contract converts the pilot "in place", so it is pre-bound to the pilot's org;
//   · a contract whose term does not end in the future, or a pilot outside 14–30 days;
//   · a contract with no stored order form (./order-forms.ts), or one that is not a PDF;
//   · a pilot for an org already on Enterprise. A pilot for an org that pays a Pro subscription is
//     allowed (ruling of 2026-11-30): it runs beside Pro and leaves its billing untouched (./overlay.ts).
//
// ONLY AN ADMIN ACTS (#8227): the platform routes refuse a support member before calling here. Every
// act is also written to the platform audit log (./audit.ts) in its own transaction.

import { and, eq, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb, type Tx } from "@/lib/db";
import { enterpriseActivation, enterpriseContract, enterpriseEvent, enterpriseLead, organization } from "@/lib/db/schema";
import {
	ENTERPRISE_ACTIVATION_KINDS,
	ENTERPRISE_ACTIVATION_STATES,
	type EnterpriseActivation,
} from "@/lib/db/schema/enterprise";
import {
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetPageInput,
	keysetSortKey,
} from "@/lib/queries/keyset";
import {
	ACTIVATION_LINK_DAYS,
	DAY_MS,
	ENTERPRISE_PLAN,
	PILOT_GRACE_DAYS,
	PILOT_MAX_DAYS,
	PILOT_MAX_TOTAL_DAYS,
	PILOT_MIN_DAYS,
	plusDays,
} from "./constants";
import { recordEnterpriseAudit } from "./audit";
import { applyLeadUpdateOnTx } from "./leads";
import { ORDER_FORM_KEY, readOrderForm } from "./order-forms";
import { pilotOverlayRunning } from "./overlay";
import { livePlanSubscription, lockBillingRow, moveActivationPlanEnd } from "./plan";
import { sendActivationWelcome } from "./notice-sender";
import { settleProHandover } from "./pro-handover";
import {
	activationSnapshot,
	planEndOf,
	proStillActive,
	type StaffActivationView,
	toStaffActivationView,
} from "./records";

/** A staff email: lower-cased. */
const staffEmailField = z.email().max(320).transform((v) => v.toLowerCase());

/** What every activation request names. */
const commonFields = {
	leadId: z.uuid().optional(),
	contactEmail: z.email().max(320).transform((v) => v.trim().toLowerCase()),
	contactName: z.string().trim().min(1).max(200).optional(),
	/** Defaults to the request's owner, else the acting staff member. */
	salesOwnerEmail: staffEmailField.optional(),
	/** Pre-binds the organization. Leave it out and the contact chooses one they own. */
	organizationId: z.uuid().optional(),
	seats: z.number().int().min(1).max(100_000),
};

/** The create request staff send. */
export const createActivationInput = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("contract"),
		...commonFields,
		/** The `enterprise_contract` it renews; pre-binds that contract's organization. */
		sourceContractId: z.uuid().optional(),
		termStart: z.iso.datetime(),
		termEnd: z.iso.datetime(),
		orderForm: z.object({
			key: z.string().regex(ORDER_FORM_KEY, "Not a stored order form."),
			reference: z.string().trim().min(1).max(100),
			countersignedAt: z.iso.datetime(),
		}),
	}),
	z.object({
		kind: z.literal("pilot"),
		...commonFields,
		pilotDays: z.number().int().min(PILOT_MIN_DAYS).max(PILOT_MAX_DAYS),
	}),
]);

/** The staff list filter. */
export const listActivationsInput = z.object({
	kind: z.enum(ENTERPRISE_ACTIVATION_KINDS).optional(),
	state: z.enum(ENTERPRISE_ACTIVATION_STATES).optional(),
	leadId: z.uuid().optional(),
	organizationId: z.uuid().optional(),
	/** `pro_still_active`: the staff queue's contracts whose org's Pro has not been ended yet (#8227). */
	queue: z.literal("pro_still_active").optional(),
	...keysetPageInput(),
});

/** A pilot extension. */
export const extendPilotInput = z.object({ days: z.number().int().min(1).max(PILOT_MAX_DAYS) }).strict();

/** Why a create was refused. A closed set, so the staff UI branches without parsing prose. */
export type CreateActivationRefusal =
	| "lead_not_found"
	| "org_not_found"
	| "source_contract_not_found"
	| "org_differs_from_source_contract"
	| "org_differs_from_pilot"
	| "term_not_in_future"
	| "term_out_of_order"
	| "order_form_not_found"
	| "order_form_not_pdf"
	| "org_on_enterprise";

/** What creating answers. */
export type CreateActivationResult =
	| { ok: true; activation: StaffActivationView }
	| { ok: false; reason: CreateActivationRefusal };

/** Why a resend, revoke or extension was refused. */
export type ActivationActRefusal =
	| "not_found"
	| "already_used"
	| "revoked"
	| "not_a_running_pilot"
	| "pilot_too_long"
	| "plan_moved";

/** What a resend, revoke or extension answers. */
export type ActivationActResult = { ok: true; activation: StaffActivationView } | { ok: false; reason: ActivationActRefusal };

/** Raised inside the create transaction so it rolls back with its reason. */
class Refused extends Error {
	readonly reason: CreateActivationRefusal;

	/** Builds the refusal. */
	constructor(reason: CreateActivationRefusal) {
		super(reason);
		this.name = "ActivationRefused";
		this.reason = reason;
	}
}

/** The running pilot of `leadId`, if it has one with an organization. */
async function runningPilotOf(tx: Tx, leadId: string): Promise<EnterpriseActivation | null> {
	const [pilot] = await tx
		.select()
		.from(enterpriseActivation)
		.where(
			and(
				eq(enterpriseActivation.leadId, leadId),
				eq(enterpriseActivation.kind, "pilot"),
				eq(enterpriseActivation.state, "active"),
			),
		)
		.limit(1);
	return pilot && pilot.organizationId ? pilot : null;
}

/** Writes the link email for `row` at its current generation (once per generation). */
async function writeLinkNotice(tx: Tx, row: EnterpriseActivation, now: Date): Promise<void> {
	await tx
		.insert(enterpriseEvent)
		.values({
			kind: "activation_link_notice",
			activationId: row.id,
			organizationId: row.organizationId,
			payload: {
				kind: "activation_link_notice",
				audience: "admin_contact",
				linkGeneration: row.linkGeneration,
				linkExpiresAt: row.linkExpiresAt.toISOString(),
				...activationSnapshot(row),
			},
			dedupeKey: `activation:${row.id}:link:${row.linkGeneration}`,
			createdAt: now,
		})
		.onConflictDoNothing();
}

/**
 * Creates an activation and sends its link to the admin contact (as an outbox row). The request it
 * came from, when given, moves to `pilot` or `contract_sent` and gets an owner if it had none.
 */
export async function createActivation(
	staffEmail: string,
	input: z.output<typeof createActivationInput>,
	now: Date = new Date(),
): Promise<CreateActivationResult> {
	// The order form is read before the transaction: it is object storage, not a row.
	const orderForm = input.kind === "contract" ? await readOrderForm(input.orderForm.key) : null;
	if (input.kind === "contract") {
		if (!orderForm) return { ok: false, reason: "order_form_not_found" };
		if (!orderForm.isPdf) return { ok: false, reason: "order_form_not_pdf" };
		const start = new Date(input.termStart);
		const end = new Date(input.termEnd);
		if (end.getTime() <= start.getTime()) return { ok: false, reason: "term_out_of_order" };
		if (end.getTime() <= now.getTime()) return { ok: false, reason: "term_not_in_future" };
	}
	try {
		const row = await getServiceDb().transaction(async (tx) => {
			let orgId = input.organizationId ?? null;
			let salesOwner = input.salesOwnerEmail ?? null;
			let pilotId: string | null = null;

			if (input.leadId) {
				const [lead] = await tx.select().from(enterpriseLead).where(eq(enterpriseLead.id, input.leadId)).limit(1);
				if (!lead) throw new Refused("lead_not_found");
				salesOwner = salesOwner ?? lead.ownerEmail;
				if (input.kind === "contract") {
					const pilot = await runningPilotOf(tx, input.leadId);
					if (pilot) {
						if (orgId && orgId !== pilot.organizationId) throw new Refused("org_differs_from_pilot");
						orgId = pilot.organizationId;
						pilotId = pilot.id;
					}
				}
			}
			if (input.kind === "contract" && input.sourceContractId) {
				const [contract] = await tx
					.select({ organizationId: enterpriseContract.organizationId })
					.from(enterpriseContract)
					.where(eq(enterpriseContract.id, input.sourceContractId))
					.limit(1);
				if (!contract) throw new Refused("source_contract_not_found");
				if (orgId && orgId !== contract.organizationId) {
					throw new Refused("org_differs_from_source_contract");
				}
				orgId = contract.organizationId;
			}
			if (orgId) {
				const [org] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, orgId)).limit(1);
				if (!org) throw new Refused("org_not_found");
				if (input.kind === "pilot") {
					const billing = await lockBillingRow(tx, orgId);
					const enterpriseRunning =
						billing?.plan === ENTERPRISE_PLAN &&
						billing.status === "active" &&
						(billing.currentPeriodEnd === null || billing.currentPeriodEnd.getTime() > now.getTime());
					// A pilot already running beside Pro (./overlay.ts) is Enterprise too.
					if (enterpriseRunning || (await pilotOverlayRunning(tx, orgId, now))) {
						throw new Refused("org_on_enterprise");
					}
				}
			}

			const [created] = await tx
				.insert(enterpriseActivation)
				.values({
					kind: input.kind,
					leadId: input.leadId ?? null,
					sourceContractId: input.kind === "contract" ? (input.sourceContractId ?? null) : null,
					pilotId,
					contactEmail: input.contactEmail,
					contactName: input.contactName ?? null,
					salesOwnerEmail: salesOwner ?? staffEmail,
					organizationId: orgId,
					orgBoundBy: orgId ? "staff" : null,
					orgBoundAt: orgId ? now : null,
					seats: input.seats,
					termStart: input.kind === "contract" ? new Date(input.termStart) : null,
					termEnd: input.kind === "contract" ? new Date(input.termEnd) : null,
					pilotDays: input.kind === "pilot" ? input.pilotDays : null,
					orderFormReference: input.kind === "contract" ? input.orderForm.reference : null,
					orderFormKey: input.kind === "contract" ? input.orderForm.key : null,
					orderFormSha256: orderForm?.sha256 ?? null,
					orderFormBytes: orderForm?.bytes ?? null,
					orderFormCountersignedAt: input.kind === "contract" ? new Date(input.orderForm.countersignedAt) : null,
					linkExpiresAt: plusDays(now, ACTIVATION_LINK_DAYS),
					createdByEmail: staffEmail,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!created) throw new Error("the activation could not be recorded");
			await tx.insert(enterpriseEvent).values({
				kind: "activation_created",
				activationId: created.id,
				leadId: created.leadId,
				organizationId: created.organizationId,
				actorEmail: staffEmail,
				payload: { kind: "activation_created", ...activationSnapshot(created) },
				createdAt: now,
			});
			await writeLinkNotice(tx, created, now);
			await recordEnterpriseAudit(tx, {
				actor: staffEmail,
				action: "enterprise_activation_create",
				orgId: created.organizationId,
				input: {
					activationId: created.id,
					activationKind: created.kind,
					seats: created.seats,
					termStart: created.termStart?.toISOString() ?? null,
					termEnd: created.termEnd?.toISOString() ?? null,
				},
			});
			if (input.leadId) {
				await applyLeadUpdateOnTx(
					tx,
					staffEmail,
					input.leadId,
					{ status: input.kind === "pilot" ? "pilot" : "contract_sent", ...(salesOwner ? {} : { ownerEmail: staffEmail }) },
					now,
				);
			}
			return created;
		});
		return { ok: true, activation: toStaffActivationView(row, now) };
	} catch (err) {
		if (err instanceof Refused) return { ok: false, reason: err.reason };
		throw err;
	}
}

/** Reads one activation `FOR UPDATE`. */
async function lockActivation(tx: Tx, activationId: string): Promise<EnterpriseActivation | null> {
	const [row] = await tx.select().from(enterpriseActivation).where(eq(enterpriseActivation.id, activationId)).for("update");
	return row ?? null;
}

/**
 * Sends the activation a fresh link: the generation moves on, so every earlier link stops working, and
 * the new one lasts 30 days from now. Only for an activation whose link has not been used (an expired
 * one may be resent).
 */
export async function resendActivation(staffEmail: string, activationId: string, now: Date = new Date()): Promise<ActivationActResult> {
	return getServiceDb().transaction(async (tx) => {
		const current = await lockActivation(tx, activationId);
		if (!current) return { ok: false, reason: "not_found" };
		if (current.state === "revoked") return { ok: false, reason: "revoked" };
		if (current.state !== "sent") return { ok: false, reason: "already_used" };
		const [row] = await tx
			.update(enterpriseActivation)
			.set({ linkGeneration: current.linkGeneration + 1, linkExpiresAt: plusDays(now, ACTIVATION_LINK_DAYS), updatedAt: now })
			.where(eq(enterpriseActivation.id, activationId))
			.returning();
		if (!row) return { ok: false, reason: "not_found" };
		await tx.insert(enterpriseEvent).values({
			kind: "activation_resent",
			activationId,
			organizationId: row.organizationId,
			actorEmail: staffEmail,
			payload: { kind: "activation_resent", linkGeneration: row.linkGeneration, linkExpiresAt: row.linkExpiresAt.toISOString() },
			createdAt: now,
		});
		await writeLinkNotice(tx, row, now);
		await recordEnterpriseAudit(tx, {
			actor: staffEmail,
			action: "enterprise_activation_resend",
			orgId: row.organizationId,
			input: { activationId, activationKind: row.kind },
		});
		return { ok: true, activation: toStaffActivationView(row, now) };
	});
}

/** Withdraws an activation whose link has not been used. */
export async function revokeActivation(staffEmail: string, activationId: string, now: Date = new Date()): Promise<ActivationActResult> {
	return getServiceDb().transaction(async (tx) => {
		const current = await lockActivation(tx, activationId);
		if (!current) return { ok: false, reason: "not_found" };
		if (current.state === "revoked") return { ok: false, reason: "revoked" };
		if (current.state !== "sent") return { ok: false, reason: "already_used" };
		const [row] = await tx
			.update(enterpriseActivation)
			.set({ state: "revoked", revokedAt: now, revokedByEmail: staffEmail, updatedAt: now })
			.where(eq(enterpriseActivation.id, activationId))
			.returning();
		if (!row) return { ok: false, reason: "not_found" };
		await tx.insert(enterpriseEvent).values({
			kind: "activation_revoked",
			activationId,
			organizationId: row.organizationId,
			actorEmail: staffEmail,
			payload: { kind: "activation_revoked" },
			createdAt: now,
		});
		await recordEnterpriseAudit(tx, {
			actor: staffEmail,
			action: "enterprise_activation_revoke",
			orgId: row.organizationId,
			input: { activationId, activationKind: row.kind },
		});
		return { ok: true, activation: toStaffActivationView(row, now) };
	});
}

/**
 * Where an extension of `days` moves a pilot's end: from its current end, or from `now` when the pilot
 * is already in its grace (so an extension always gives `days` of pilot from today). Null when the
 * pilot would then run longer than `PILOT_MAX_TOTAL_DAYS` from its start.
 */
export function extendedPilotEnd(termStart: Date, termEnd: Date, days: number, now: Date): { termEnd: Date; pilotDays: number } | null {
	const from = termEnd.getTime() > now.getTime() ? termEnd : now;
	const end = plusDays(from, days);
	const pilotDays = Math.ceil((end.getTime() - termStart.getTime()) / DAY_MS);
	return pilotDays > PILOT_MAX_TOTAL_DAYS ? null : { termEnd: end, pilotDays };
}

/** Extends a running pilot by `days`, moving the end of its Enterprise on the org's row with it. */
export async function extendPilot(
	staffEmail: string,
	activationId: string,
	days: number,
	now: Date = new Date(),
): Promise<ActivationActResult> {
	return getServiceDb().transaction(async (tx) => {
		const current = await lockActivation(tx, activationId);
		if (!current) return { ok: false, reason: "not_found" };
		const from = planEndOf(current);
		if (current.kind !== "pilot" || current.state !== "active" || !current.organizationId || !current.termStart || !current.termEnd || !from) {
			return { ok: false, reason: "not_a_running_pilot" };
		}
		const next = extendedPilotEnd(current.termStart, current.termEnd, days, now);
		if (!next) return { ok: false, reason: "pilot_too_long" };
		// A pilot beside a paid Pro subscription never wrote the row (./overlay.ts): its end is the
		// activation's own, so there is nothing on the row to move.
		const besidePro = livePlanSubscription(await lockBillingRow(tx, current.organizationId)) !== null;
		if (!besidePro) {
			const moved = await moveActivationPlanEnd(tx, current.organizationId, from, plusDays(next.termEnd, PILOT_GRACE_DAYS));
			if (!moved) return { ok: false, reason: "plan_moved" };
		}
		const [row] = await tx
			.update(enterpriseActivation)
			.set({ termEnd: next.termEnd, pilotDays: next.pilotDays, updatedAt: now })
			.where(eq(enterpriseActivation.id, activationId))
			.returning();
		if (!row) return { ok: false, reason: "not_found" };
		await tx.insert(enterpriseEvent).values({
			kind: "pilot_extended",
			activationId,
			organizationId: row.organizationId,
			actorEmail: staffEmail,
			payload: { kind: "pilot_extended", byDays: days, termEnd: next.termEnd.toISOString() },
			createdAt: now,
		});
		await recordEnterpriseAudit(tx, {
			actor: staffEmail,
			action: "enterprise_pilot_extend",
			orgId: row.organizationId,
			input: { activationId, activationKind: "pilot", byDays: days, termEnd: next.termEnd.toISOString() },
		});
		return { ok: true, activation: toStaffActivationView(row, now) };
	});
}

/** One activation as staff read it, or null. */
export async function readActivation(activationId: string, now: Date = new Date()): Promise<StaffActivationView | null> {
	const [row] = await getServiceDb().select().from(enterpriseActivation).where(eq(enterpriseActivation.id, activationId)).limit(1);
	return row ? toStaffActivationView(row, now) : null;
}

/** A page of activations, newest first, keyset-paged on `(createdAt, id)`. */
export async function listActivations(
	input: z.output<typeof listActivationsInput>,
	now: Date = new Date(),
): Promise<{ activations: StaffActivationView[]; nextCursor: string | null }> {
	const a = enterpriseActivation;
	const sortKey = keysetSortKey(a.createdAt);
	const filters: (SQL | undefined)[] = [keysetAfter(sortKey, a.id, input.cursor)];
	if (input.kind) filters.push(eq(a.kind, input.kind));
	if (input.state) filters.push(eq(a.state, input.state));
	if (input.leadId) filters.push(eq(a.leadId, input.leadId));
	if (input.organizationId) filters.push(eq(a.organizationId, input.organizationId));
	if (input.queue === "pro_still_active") {
		filters.push(
			eq(a.kind, "contract"),
			eq(a.state, "scheduled"),
			sql`${a.proHandover}->>'state' = 'due'`,
			sql`(${a.proHandover}->>'providerEndedAt') IS NULL`,
		);
	}
	const rows = await getServiceDb()
		.select()
		.from(a)
		.where(and(...filters))
		.orderBy(...keysetOrderBy(sortKey, a.id))
		.limit(keysetFetchLimit(input.limit));
	const page = keysetPage(rows, input.limit, (r) => ({ at: r.createdAt, id: r.id }));
	return { activations: page.rows.map((r) => toStaffActivationView(r, now)), nextCursor: page.nextCursor };
}

/** What an admin's retry of a Pro handover answers. */
export type RetryHandoverResult =
	| { ok: true; outcome: "ended" | "failed"; activation: StaffActivationView }
	| { ok: false; reason: "not_found" | "not_pro_still_active" };

/**
 * Asks the provider again to end the org's Pro subscription for a contract in the "Pro still active"
 * queue (./pro-handover.ts), as `staffEmail`. A failure is recorded on the handover and answered, not
 * thrown: the activation stays as it is.
 */
export async function retryProHandover(staffEmail: string, activationId: string, now: Date = new Date()): Promise<RetryHandoverResult> {
	const [row] = await getServiceDb().select().from(enterpriseActivation).where(eq(enterpriseActivation.id, activationId)).limit(1);
	if (!row) return { ok: false, reason: "not_found" };
	if (!proStillActive(row)) return { ok: false, reason: "not_pro_still_active" };
	const settled = await settleProHandover(activationId, staffEmail, now);
	if (settled.outcome === "not_due") return { ok: false, reason: "not_pro_still_active" };
	const after = await readActivation(activationId, now);
	if (!after) return { ok: false, reason: "not_found" };
	if (settled.outcome === "ended") await sendActivationWelcome(activationId);
	return { ok: true, outcome: settled.outcome, activation: after };
}
