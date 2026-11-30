// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise activation, the admin contact's side (#8081): read the activation a link opens, choose the
// organization when staff did not bind one, acknowledge the order form, give the billing details and
// activate — or, for a pilot, start it. The caller (app/server/actions/enterprise.ts) has established
// WHO is asking from the browser session; this file decides whether they may, and does it.
//
// WHO MAY. Only the activation's one named contact: signed in, with a VERIFIED address equal to
// `contact_email`. Anyone else holding the link sees whose it is and nothing is used up. The link
// (./link.ts) must be the current generation and unexpired, and the activation still `sent`: it is
// single-use, and activating or starting is the use.
//
// THE ORGANIZATION. Staff may pre-bind it; otherwise the contact picks one they OWN, and the choice is
// final (binding refuses an activation already bound). To activate, the contact must still own the org
// they bound — or, for an org staff bound, be its owner or admin, since staff chose it for them.
// A pilot is refused for an org already on Enterprise. On an org that pays a Pro subscription it is
// allowed (ruling of 2026-11-30): it adds Enterprise for its window beside Pro, and never writes the
// billing row (./overlay.ts), so Pro billing is untouched and the org is back on Pro when it ends.
//
// A CONTRACT records its `enterprise_contract` row (built by @repo/platform/contract, the staff app's
// own builder) when the contact activates it, and starts at once when its start date has come
// (./start.ts), else on that date from the sweep. A running pilot on the same org converts into it in
// place: the pilot is marked `converted`, and its Enterprise is kept running up to the contract's
// start, so the org never drops in between.
//
// VAT. A number given for an EU country is format-checked and asked of VIES (lib/billing/vies.ts). An
// `invalid` answer refuses; `unavailable` (a member state's register down) is recorded and admitted,
// the same rule the payer declaration uses (app/server/actions/legal.ts).

import { EU_MEMBER_STATES } from "@repo/legal/commerce";
import { enterpriseContractRow } from "@repo/platform/contract";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { normaliseEuVatNumber } from "@/lib/billing/tax-ids";
import { checkVatNumber, type ViesResult } from "@/lib/billing/vies";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb, type Tx } from "@/lib/db";
import {
	enterpriseActivation,
	enterpriseContract,
	enterpriseEvent,
	member,
	organization,
	organizationBilling,
	user,
} from "@/lib/db/schema";
import type { EnterpriseActivation, EnterpriseOrgBinder } from "@/lib/db/schema/enterprise";
import type { EnterpriseBillingDetails } from "@/types/jsonb.types";
import { ENTERPRISE_PLAN, plusDays } from "./constants";
import { hasControlCharacter } from "./leads";
import { activationLinkMatches, parseActivationLink } from "./link";
import { orderFormBytes } from "./order-forms";
import { pilotOverlayRunning } from "./overlay";
import {
	type ActivationBillingRow,
	livePlanSubscription,
	lockBillingRow,
	moveActivationPlanEnd,
	previousPlanOf,
	writeEnterprisePlan,
} from "./plan";
import { recordEnterpriseAudit } from "./audit";
import { type ActivationLinkState, activationSnapshot, linkState, planEndOf, welcomeNoticeRow } from "./records";
import { sendActivationWelcome } from "./notice-sender";
import { settleProHandover } from "./pro-handover";
import { startContractOnTx } from "./start";

/** The person asking, as the caller established them from the browser session; null when signed out. */
export interface ActivationViewer {
	userId: string;
	email: string;
	emailVerified: boolean;
}

/** The account behind `userId`, as an activation viewer; null when it is gone. */
export async function activationViewer(userId: string): Promise<ActivationViewer | null> {
	const [person] = await getServiceDb()
		.select({ email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	return person ? { userId, email: person.email, emailVerified: person.emailVerified } : null;
}

/** Why an act on an activation was refused. A closed set, so the UI branches without parsing prose. */
export type ActivationRefusal =
	| "not_found"
	| "expired"
	| "used"
	| "revoked"
	| "not_signed_in"
	| "email_unverified"
	| "wrong_account"
	| "wrong_kind"
	| "org_not_bound"
	| "org_already_bound"
	| "not_org_owner"
	| "org_on_enterprise"
	| "order_form_not_acknowledged"
	| "vat_invalid";

/** A refusal raised inside a transaction so it rolls back. */
class Refused extends Error {
	readonly reason: ActivationRefusal;

	/** Builds the refusal. */
	constructor(reason: ActivationRefusal) {
		super(reason);
		this.name = "ActivationRefused";
		this.reason = reason;
	}
}

/** Runs `fn`, answering a {@link Refused} as `{ ok: false, reason }`. */
async function refusable<T>(fn: () => Promise<T>): Promise<T | { ok: false; reason: ActivationRefusal }> {
	try {
		return await fn();
	} catch (err) {
		if (err instanceof Refused) return { ok: false, reason: err.reason };
		throw err;
	}
}

/** The plan an organization is on, as the activation screens name it. */
export type ActivationOrgPlan = "hobby" | "pro" | "enterprise";

/** An organization as the activation screens show it. */
export interface ActivationOrgView {
	id: string;
	name: string;
	slug: string;
	plan: ActivationOrgPlan;
	/** It pays a Pro subscription, which ends when the contract starts. */
	paysForPro: boolean;
}

/** What a link opens, for the screens. Less is shown on a link that is no longer usable. */
export interface ActivationView {
	link: ActivationLinkState;
	viewer: "signed_out" | "contact" | "someone_else";
	kind: EnterpriseActivation["kind"];
	contactName: string | null;
	contactEmail: string;
	salesOwnerEmail: string;
	/** Present while the link is usable, or for the contact. */
	details: {
		state: EnterpriseActivation["state"];
		seats: number;
		termStart: string | null;
		termEnd: string | null;
		/** When Enterprise lapses after its grace, once the term is known. */
		planEndsAt: string | null;
		pilotDays: number | null;
		organization: ActivationOrgView | null;
		orgBoundBy: EnterpriseOrgBinder | null;
		orderForm: { reference: string; countersignedAt: string | null; bytes: number | null } | null;
		orderFormAcknowledged: boolean;
		/** True once activated, while the contract's start is ahead or waits on the Pro handover. */
		scheduled: boolean;
		waitingOnProHandover: boolean;
	} | null;
}

/** The plan label of a billing row at `now`. */
export function orgPlanLabel(row: ActivationBillingRow | null, now: Date): ActivationOrgPlan {
	if (!row || row.plan === "community") return "hobby";
	if (row.status !== "active" && row.status !== "trialing" && row.status !== "past_due") return "hobby";
	if (livePlanSubscription(row) === null && row.currentPeriodEnd && row.currentPeriodEnd.getTime() <= now.getTime()) {
		return "hobby";
	}
	return row.plan === ENTERPRISE_PLAN ? "enterprise" : "pro";
}

/** Reads `orgIds` as the screens show them. */
async function orgViews(db: Tx, orgIds: string[], now: Date): Promise<ActivationOrgView[]> {
	const views: ActivationOrgView[] = [];
	for (const id of orgIds) {
		const [org] = await db
			.select({ id: organization.id, name: organization.name, slug: organization.slug })
			.from(organization)
			.where(eq(organization.id, id))
			.limit(1);
		if (!org) continue;
		const ob = organizationBilling;
		const [row] = await db
			.select({
				plan: ob.plan,
				status: ob.status,
				seats: ob.seats,
				currentPeriodEnd: ob.currentPeriodEnd,
				stripeCustomerId: ob.stripeCustomerId,
				stripeSubscriptionId: ob.stripeSubscriptionId,
				paddleSubscriptionId: ob.paddleSubscriptionId,
			})
			.from(ob)
			.where(eq(ob.organizationId, id))
			.limit(1);
		const billing = row ?? null;
		const live = livePlanSubscription(billing);
		views.push({
			id: org.id,
			name: org.name,
			slug: org.slug ?? "",
			plan: orgPlanLabel(billing, now),
			paysForPro: live !== null && billing?.plan === "team",
		});
	}
	return views;
}

/** The activation a token names, if the token is its current link. Never says why not. */
async function activationForToken(db: Tx, token: string, lock: boolean): Promise<EnterpriseActivation | null> {
	const link = parseActivationLink(token);
	if (!link) return null;
	const q = db.select().from(enterpriseActivation).where(eq(enterpriseActivation.id, link.activationId));
	const [row] = lock ? await q.for("update") : await q.limit(1);
	if (!row) return null;
	return activationLinkMatches(link, row.linkGeneration, getAuthConfig().secret) ? row : null;
}

/** Whether `who` is the activation's contact. */
function isContact(row: EnterpriseActivation, who: ActivationViewer | null): boolean {
	return who !== null && who.email.trim().toLowerCase() === row.contactEmail;
}

/** The contact gate every act passes: the link usable, and `who` the verified contact. */
function contactGate(
	row: EnterpriseActivation | null,
	who: ActivationViewer | null,
	now: Date,
): { row: EnterpriseActivation; who: ActivationViewer } {
	if (!row) throw new Refused("not_found");
	const link = linkState(row, now);
	if (link !== "usable") throw new Refused(link);
	if (!who) throw new Refused("not_signed_in");
	if (!isContact(row, who)) throw new Refused("wrong_account");
	if (!who.emailVerified) throw new Refused("email_unverified");
	return { row, who };
}

/** The person's active role in an org, as the PDP reads it; null when they are not an active member. */
async function roleIn(db: Tx, orgId: string, userId: string): Promise<string | null> {
	const [m] = await db
		.select({ role: member.role, status: member.status })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
		.limit(1);
	return m && m.status === "active" ? toPdpRole(m.role) : null;
}

/**
 * Whether a person with `role` may activate for an org bound by `binder`: an org the contact chose
 * must be one they own; one staff bound, they must own or administer.
 */
export function mayActivateFor(role: string | null, binder: EnterpriseOrgBinder | null): boolean {
	if (role === "owner") return true;
	return binder === "staff" && role === "admin";
}

/** Reads what a link opens, for `who` (null when signed out). Null when the link opens nothing. */
export async function viewActivation(token: string, who: ActivationViewer | null, now: Date = new Date()): Promise<ActivationView | null> {
	return getServiceDb().transaction(async (tx) => {
	const row = await activationForToken(tx, token, false);
	if (!row) return null;
	const link = linkState(row, now);
	const viewer = who === null ? "signed_out" : isContact(row, who) ? "contact" : "someone_else";
	const showDetails = link === "usable" || viewer === "contact";
	const [org] = showDetails && row.organizationId ? await orgViews(tx, [row.organizationId], now) : [];
	const view: ActivationView = {
		link,
		viewer,
		kind: row.kind,
		contactName: row.contactName,
		contactEmail: row.contactEmail,
		salesOwnerEmail: row.salesOwnerEmail,
		details: showDetails
			? {
					state: row.state,
					seats: row.seats,
					termStart: row.termStart?.toISOString() ?? null,
					termEnd: row.termEnd?.toISOString() ?? null,
					planEndsAt: planEndOf(row)?.toISOString() ?? null,
					pilotDays: row.pilotDays,
					organization: org ?? null,
					orgBoundBy: row.orgBoundBy,
					orderForm: row.orderFormReference
						? {
								reference: row.orderFormReference,
								countersignedAt: row.orderFormCountersignedAt?.toISOString() ?? null,
								bytes: row.orderFormBytes,
							}
						: null,
					orderFormAcknowledged: row.orderFormAcknowledgedAt !== null,
					scheduled: row.state === "scheduled",
					waitingOnProHandover: row.state === "scheduled" && row.proHandover?.state === "due",
				}
			: null,
	};
	return view;
	});
}

/** The organizations `who` owns, for the "Which organization gets Enterprise?" step. */
export async function ownedOrgsForActivation(
	token: string,
	who: ActivationViewer | null,
	now: Date = new Date(),
): Promise<{ ok: true; organizations: ActivationOrgView[] } | { ok: false; reason: ActivationRefusal }> {
	return refusable(() =>
		getServiceDb().transaction(async (tx) => {
			const gate = contactGate(await activationForToken(tx, token, false), who, now);
			if (gate.row.organizationId) throw new Refused("org_already_bound");
			const memberships = await tx
				.select({ orgId: member.organizationId, role: member.role, status: member.status })
				.from(member)
				.where(eq(member.userId, gate.who.userId));
			const owned = memberships.filter((m) => m.status === "active" && toPdpRole(m.role) === "owner").map((m) => m.orgId);
			return { ok: true as const, organizations: await orgViews(tx, owned, now) };
		}),
	);
}

/** Refuses a pilot for an org that is on Enterprise already. A paid-Pro org may take one (./overlay.ts). */
function refusePilotOrg(row: ActivationBillingRow | null, now: Date): void {
	if (orgPlanLabel(row, now) === "enterprise") throw new Refused("org_on_enterprise");
}

/**
 * Binds the activation to `orgId`, which `who` owns. Final: an activation already bound is refused.
 * The caller confirmed the irreversible choice (the action takes `confirm: true`).
 */
export async function bindActivationOrg(
	token: string,
	who: ActivationViewer | null,
	orgId: string,
	now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; reason: ActivationRefusal }> {
	return refusable(() =>
		getServiceDb().transaction(async (tx) => {
			const { row, who: contact } = contactGate(await activationForToken(tx, token, true), who, now);
			if (row.organizationId) throw new Refused("org_already_bound");
			const userId = contact.userId;
			if ((await roleIn(tx, orgId, userId)) !== "owner") throw new Refused("not_org_owner");
			if (row.kind === "pilot") refusePilotOrg(await lockBillingRow(tx, orgId), now);
			await tx
				.update(enterpriseActivation)
				.set({ organizationId: orgId, orgBoundBy: "contact", orgBoundAt: now, updatedAt: now })
				.where(eq(enterpriseActivation.id, row.id));
			await tx.insert(enterpriseEvent).values({
				kind: "activation_org_bound",
				activationId: row.id,
				organizationId: orgId,
				payload: { kind: "activation_org_bound", organizationId: orgId, boundBy: "contact", userId },
				createdAt: now,
			});
			return { ok: true as const };
		}),
	);
}

/** Step 1 of a contract: the contact confirms the stored order form matches what they signed. */
export async function acknowledgeOrderForm(
	token: string,
	who: ActivationViewer | null,
	now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; reason: ActivationRefusal }> {
	return refusable(() =>
		getServiceDb().transaction(async (tx) => {
			const { row, who: contact } = contactGate(await activationForToken(tx, token, true), who, now);
			if (row.kind !== "contract") throw new Refused("wrong_kind");
			if (!row.organizationId) throw new Refused("org_not_bound");
			if (row.orderFormAcknowledgedAt) return { ok: true as const };
			await tx
				.update(enterpriseActivation)
				.set({ orderFormAcknowledgedAt: now, updatedAt: now })
				.where(eq(enterpriseActivation.id, row.id));
			await tx.insert(enterpriseEvent).values({
				kind: "activation_order_form_acknowledged",
				activationId: row.id,
				organizationId: row.organizationId,
				payload: {
					kind: "activation_order_form_acknowledged",
					userId: contact.userId,
					orderFormSha256: row.orderFormSha256 ?? "",
				},
				createdAt: now,
			});
			return { ok: true as const };
		}),
	);
}

/** The order form PDF, for the contact only. */
export async function orderFormForContact(
	token: string,
	who: ActivationViewer | null,
	now: Date = new Date(),
): Promise<{ ok: true; bytes: Uint8Array; reference: string } | { ok: false; reason: ActivationRefusal }> {
	return refusable(async () => {
		const row = await getServiceDb().transaction((tx) => activationForToken(tx, token, false));
		if (!row) throw new Refused("not_found");
		// The contact may open the form they activated under even after the link is used.
		if (!who || !isContact(row, who)) throw new Refused(who ? "wrong_account" : "not_signed_in");
		if (!who.emailVerified) throw new Refused("email_unverified");
		if (row.state === "revoked") throw new Refused("revoked");
		if (row.state === "sent" && linkState(row, now) === "expired") throw new Refused("expired");
		if (!row.orderFormKey || !row.orderFormReference) throw new Refused("wrong_kind");
		const bytes = await orderFormBytes(row.orderFormKey);
		if (!bytes) throw new Refused("not_found");
		return { ok: true as const, bytes, reference: row.orderFormReference };
	});
}

/** A one-line billing field. */
const billingLine = (label: string, max: number) =>
	z
		.string()
		.trim()
		.min(1, `${label} is required.`)
		.max(max, `${label} is at most ${max} characters.`)
		.refine((v) => !hasControlCharacter(v), `${label} has a character that cannot be used.`);

/** Step 2 of a contract: where invoices go and who they are addressed to. */
export const billingDetailsInput = z.object({
	contactName: billingLine("Billing contact", 200),
	email: z.email("Enter a billing email.").max(320),
	legalEntity: billingLine("Legal entity", 200),
	country: z
		.string()
		.trim()
		.toUpperCase()
		.regex(/^[A-Z]{2}$/, "Choose a country."),
	vatNumber: z.string().trim().max(32).nullable().optional(),
	poNumber: z.string().trim().max(64).nullable().optional(),
});

/** What activating a contract answers. */
export type ActivateResult =
	| { ok: true; state: "active" | "scheduled"; startsAt: string; termEnd: string; planEndsAt: string; waitingOnProHandover: boolean }
	| { ok: false; reason: ActivationRefusal };

/** Checks the VAT number for `country`. Never throws; `vat_invalid` is the only refusal. */
export async function vatOutcome(
	country: string,
	raw: string | null | undefined,
	check: (country: string, raw: string) => Promise<ViesResult> = checkVatNumber,
): Promise<{ ok: true; vatNumber: string | null; vat: EnterpriseBillingDetails["vat"] } | { ok: false }> {
	const given = raw?.trim() ? raw.trim() : null;
	if (!given) return { ok: true, vatNumber: null, vat: { status: "not_applicable" } };
	if (!EU_MEMBER_STATES.includes(country)) return { ok: true, vatNumber: given, vat: { status: "not_applicable" } };
	const normalised = normaliseEuVatNumber(country, given);
	if (!normalised) return { ok: false };
	const vies = await check(country, normalised.full);
	if (vies.status === "invalid") return { ok: false };
	if (vies.status === "unavailable") {
		return { ok: true, vatNumber: normalised.full, vat: { status: "unavailable", checkedAt: new Date().toISOString() } };
	}
	return {
		ok: true,
		vatNumber: normalised.full,
		vat: { status: "valid", requestIdentifier: vies.requestIdentifier, checkedAt: vies.checkedAt.toISOString() },
	};
}

/** Converts the running pilot on `orgId`, if any, into `contract`, keeping Enterprise up to its start. */
async function convertRunningPilot(tx: Tx, orgId: string, contract: EnterpriseActivation, now: Date): Promise<void> {
	const [pilot] = await tx
		.select()
		.from(enterpriseActivation)
		.where(
			and(
				eq(enterpriseActivation.organizationId, orgId),
				eq(enterpriseActivation.kind, "pilot"),
				eq(enterpriseActivation.state, "active"),
			),
		)
		.for("update");
	if (!pilot) return;
	const pilotPlanEnd = planEndOf(pilot);
	if (pilotPlanEnd && contract.termStart && contract.termStart.getTime() > pilotPlanEnd.getTime()) {
		await moveActivationPlanEnd(tx, orgId, pilotPlanEnd, contract.termStart);
	}
	await tx
		.update(enterpriseActivation)
		.set({ state: "converted", endedAt: now, updatedAt: now })
		.where(eq(enterpriseActivation.id, pilot.id));
	// The contract names the pilot it converted, which is what keeps a pilot on a paid-Pro org running
	// beside Pro up to the contract's start (./overlay.ts).
	if (!contract.pilotId) {
		await tx.update(enterpriseActivation).set({ pilotId: pilot.id, updatedAt: now }).where(eq(enterpriseActivation.id, contract.id));
	}
	await tx.insert(enterpriseEvent).values({
		kind: "pilot_converted",
		activationId: pilot.id,
		organizationId: orgId,
		payload: { kind: "pilot_converted", contractActivationId: contract.id },
		createdAt: now,
	});
}

/**
 * Step 2 and the activation of a contract: records the billing details and the contract, and starts
 * Enterprise when its start date has come (else the sweep starts it on that date).
 */
export async function activateContract(
	token: string,
	who: ActivationViewer | null,
	billing: z.output<typeof billingDetailsInput>,
	now: Date = new Date(),
): Promise<ActivateResult> {
	// The gate is checked before VIES is asked, and again under the lock.
	const pre = await refusable(async () => {
		const row = await getServiceDb().transaction((tx) => activationForToken(tx, token, false));
		contactGate(row, who, now);
		return { ok: true as const };
	});
	if (!pre.ok) return pre;
	const vat = await vatOutcome(billing.country, billing.vatNumber);
	if (!vat.ok) return { ok: false, reason: "vat_invalid" };
	const seen: { activationId: string | null } = { activationId: null };
	const result = await refusable(() =>
		getServiceDb().transaction(async (tx) => {
			const { row, who: contact } = contactGate(await activationForToken(tx, token, true), who, now);
			if (row.kind !== "contract" || !row.termStart || !row.termEnd) throw new Refused("wrong_kind");
			seen.activationId = row.id;
			const orgId = row.organizationId;
			if (!orgId) throw new Refused("org_not_bound");
			if (!row.orderFormAcknowledgedAt) throw new Refused("order_form_not_acknowledged");
			const userId = contact.userId;
			if (!mayActivateFor(await roleIn(tx, orgId, userId), row.orgBoundBy)) throw new Refused("not_org_owner");

			const details: EnterpriseBillingDetails = {
				contactName: billing.contactName,
				email: billing.email.toLowerCase(),
				legalEntity: billing.legalEntity,
				country: billing.country,
				vatNumber: vat.vatNumber,
				vat: vat.vat,
				poNumber: billing.poNumber?.trim() ? billing.poNumber.trim() : null,
			};
			const [contract] = await tx
				.insert(enterpriseContract)
				.values(
					enterpriseContractRow({
						organizationId: orgId,
						seats: row.seats,
						termStart: row.termStart,
						termEnd: row.termEnd,
						collectionMethod: "external",
						contractRef: row.orderFormReference,
						invoiceRef: details.poNumber,
						notes: `Activated by ${row.contactEmail} (activation ${row.id}).`,
						createdByEmail: row.createdByEmail,
					}),
				)
				.returning({ id: enterpriseContract.id });
			if (!contract) throw new Error("the contract could not be recorded");

			const billingRow = await lockBillingRow(tx, orgId);
			const live = livePlanSubscription(billingRow);
			const handover = live ? { ...live, state: "waiting" as const, credit: null } : null;
			const [activated] = await tx
				.update(enterpriseActivation)
				.set({
					state: "scheduled",
					billing: details,
					contractId: contract.id,
					activatedAt: now,
					activatedByUserId: userId,
					updatedAt: now,
					...(handover ? { proHandover: handover } : {}),
				})
				.where(eq(enterpriseActivation.id, row.id))
				.returning();
			if (!activated) throw new Error("the activation could not be updated");
			await convertRunningPilot(tx, orgId, activated, now);
			const scheduled = row.termStart.getTime() > now.getTime();
			await tx.insert(enterpriseEvent).values({
				kind: "activation_activated",
				activationId: row.id,
				organizationId: orgId,
				payload: {
					kind: "activation_activated",
					userId,
					startsAt: row.termStart.toISOString(),
					scheduled,
					contractId: contract.id,
				},
				createdAt: now,
			});
			await recordEnterpriseAudit(tx, {
				actor: contact.email.trim().toLowerCase(),
				action: "enterprise_contract_activate",
				orgId,
				input: {
					activationId: row.id,
					activationKind: "contract",
					plan: "enterprise",
					seats: row.seats,
					termStart: row.termStart.toISOString(),
					termEnd: row.termEnd.toISOString(),
				},
			});
			const start = await startContractOnTx(tx, activated, now);
			const planEndsAt = planEndOf(activated) ?? row.termEnd;
			return {
				ok: true as const,
				state: start.started ? ("active" as const) : ("scheduled" as const),
				startsAt: row.termStart.toISOString(),
				termEnd: row.termEnd.toISOString(),
				planEndsAt: planEndsAt.toISOString(),
				waitingOnProHandover: !start.started && start.reason === "waiting_on_pro_handover",
			};
		}),
	);
	if (!result.ok || !seen.activationId) return result;
	return afterActivation(seen.activationId, result, who?.email.trim().toLowerCase() ?? "", now);
}

/**
 * After a contract's activation commits: ends the org's Pro at its provider when the start has come
 * (./pro-handover.ts — a failure leaves the activation in place, in the staff queue), then sends the
 * welcome when Enterprise is on. Neither can undo the activation; both are retried by the sweep.
 */
async function afterActivation(
	activationId: string,
	result: Extract<ActivateResult, { ok: true }>,
	actor: string,
	now: Date,
): Promise<ActivateResult> {
	let answer = result;
	if (result.waitingOnProHandover) {
		const settled = await settleProHandover(activationId, actor, now);
		if (settled.outcome === "ended" && settled.start.started) {
			answer = { ...result, state: "active", waitingOnProHandover: false };
		}
	}
	if (answer.state === "active") await sendActivationWelcome(activationId);
	return answer;
}

/** What starting a pilot answers. */
export type StartPilotResult =
	| { ok: true; termStart: string; termEnd: string; planEndsAt: string }
	| { ok: false; reason: ActivationRefusal };

/**
 * Starts a pilot on its bound org, now, for its length; the org's previous plan is kept to return to.
 * On an org that pays a Pro subscription, the billing row is left as it is: the pilot's Enterprise is
 * read beside it while the pilot runs (./overlay.ts), and Pro is what remains when it ends.
 */
export async function startPilot(token: string, who: ActivationViewer | null, now: Date = new Date()): Promise<StartPilotResult> {
	const seen: { activationId: string | null } = { activationId: null };
	const result = await refusable(() =>
		getServiceDb().transaction(async (tx) => {
			const { row, who: contact } = contactGate(await activationForToken(tx, token, true), who, now);
			if (row.kind !== "pilot" || !row.pilotDays) throw new Refused("wrong_kind");
			seen.activationId = row.id;
			const orgId = row.organizationId;
			if (!orgId) throw new Refused("org_not_bound");
			const userId = contact.userId;
			if (!mayActivateFor(await roleIn(tx, orgId, userId), row.orgBoundBy)) throw new Refused("not_org_owner");
			const billingRow = await lockBillingRow(tx, orgId);
			refusePilotOrg(billingRow, now);
			if (await pilotOverlayRunning(tx, orgId, now)) throw new Refused("org_on_enterprise");

			const termEnd = plusDays(now, row.pilotDays);
			const planEndsAt = planEndOf({ kind: "pilot", termEnd });
			if (!planEndsAt) throw new Error("a pilot's plan end could not be computed");
			const besidePro = livePlanSubscription(billingRow) !== null;
			if (!besidePro) await writeEnterprisePlan(tx, orgId, billingRow, row.seats, planEndsAt);
			const [started] = await tx
				.update(enterpriseActivation)
				.set({
					state: "active",
					termStart: now,
					termEnd,
					previousPlan: previousPlanOf(billingRow),
					activatedAt: now,
					activatedByUserId: userId,
					startedAt: now,
					updatedAt: now,
				})
				.where(eq(enterpriseActivation.id, row.id))
				.returning();
			if (!started) throw new Error("the pilot could not be started");
			const snapshot = activationSnapshot(started);
			await recordEnterpriseAudit(tx, {
				actor: contact.email.trim().toLowerCase(),
				action: "enterprise_pilot_start",
				orgId,
				input: {
					activationId: row.id,
					activationKind: "pilot",
					plan: "enterprise",
					seats: row.seats,
					termStart: now.toISOString(),
					termEnd: termEnd.toISOString(),
				},
			});
			await tx.insert(enterpriseEvent).values([
				welcomeNoticeRow(started, planEndsAt, now),
				{
					kind: "activation_activated",
					activationId: row.id,
					organizationId: orgId,
					payload: { kind: "activation_activated", userId, startsAt: now.toISOString(), scheduled: false, contractId: null },
					createdAt: now,
				},
				{
					kind: "activation_started",
					activationId: row.id,
					organizationId: orgId,
					payload: {
						kind: "activation_started",
						startsAt: now.toISOString(),
						endsAt: termEnd.toISOString(),
						planEndsAt: planEndsAt.toISOString(),
					},
					createdAt: now,
				},
				{
					kind: "activation_started_notice",
					activationId: row.id,
					organizationId: orgId,
					payload: { kind: "activation_started_notice", audience: "admin_contact", planEndsAt: planEndsAt.toISOString(), ...snapshot },
					dedupeKey: `activation:${row.id}:started`,
					createdAt: now,
				},
			]);
			return { ok: true as const, termStart: now.toISOString(), termEnd: termEnd.toISOString(), planEndsAt: planEndsAt.toISOString() };
		}),
	);
	if (result.ok && seen.activationId) await sendActivationWelcome(seen.activationId);
	return result;
}
