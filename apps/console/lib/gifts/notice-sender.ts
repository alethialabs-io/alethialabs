// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The sender that drains the gift notice outbox (#8005). lib/gifts/notices.ts writes a typed
// `plan_credit_event` row for each due notice — `credit_ending_7d` / `_3d` / `_1d` and
// `credit_ended` — addressed to the organization's owners and billing admins; this delivers each one
// as an email (lib/email/gift-email.ts) and stamps `delivered_at`.
//
// ONCE EACH, ACROSS INSTANCES. Every row is handled in its own short transaction that re-reads it
// `FOR UPDATE SKIP LOCKED` where `delivered_at IS NULL`: a second instance draining at the same
// moment skips a row the first holds, and a row another pass already stamped reads as gone. The stamp
// is written in the same transaction, after the sends.
//
// A FAILED SEND RETRIES. A send that throws rolls the transaction back, so the row stays undelivered
// and the next pass tries it again. The cost is at-least-once, not exactly-once: a notice to three
// people whose third send failed is sent to the first two again on the retry. A duplicate reminder is
// the honest failure; a reminder silently lost before a plan drops to Hobby is not.
//
// NOTHING LOOPS FOREVER. A row that can never be delivered — its organization is gone, it has nobody
// to tell, its payload is not a notice, or it is owed no email (a credit that deferred a paid renewal
// ends by the subscription renewing) — is stamped too, and logged with its id and the reason. Never
// an address.

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { getActiveScope } from "@/lib/auth/scope";
import { getPdp } from "@/lib/authz";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { member, organization, organizationBilling, planCreditEvent, user } from "@/lib/db/schema";
import type { PlanCreditEventKind } from "@/lib/db/schema/plan-gifts";
import {
	type CreditNoticeOrg,
	creditNoticeEmail,
	isCreditNoticePayload,
	type RenderedEmail,
	sendCreditNoticeEmail,
} from "@/lib/email/gift-email";
import { log } from "@/lib/observability/log";
import type { PlanCreditEventPayload } from "@/types/jsonb.types";

/** The outbox kinds this sender delivers. */
export const NOTICE_EVENT_KINDS = [
	"credit_ending_7d",
	"credit_ending_3d",
	"credit_ending_1d",
	"credit_ended",
] as const satisfies readonly PlanCreditEventKind[];

/** At most this many rows per pass; a backlog drains over passes. */
const SEND_BATCH = 50;

/** One outbox row, as the sender reads it. */
export interface NoticeRow {
	id: string;
	organizationId: string | null;
	payload: PlanCreditEventPayload;
}

/** What delivering one row came to. Every outcome but a thrown send is final: the row is stamped. */
export type NoticeOutcome = "sent" | "no_org" | "no_recipients" | "not_owed" | "malformed";

/** What the sender needs from the world, so the decision is tested without a database or mailer. */
export interface NoticeSenderDeps {
	/** The organization's name, slug, seats and billing country, or null when it is gone. */
	org(orgId: string): Promise<CreditNoticeOrg | null>;
	/** The addresses of the organization's active owners and members holding the billing permission. */
	recipients(orgId: string): Promise<string[]>;
	/** Sends one rendered email to one address; throws when the send failed. */
	send(to: string, email: RenderedEmail): Promise<void>;
	/** The console's public origin, for the buttons. */
	baseUrl: string;
}

/** Counts for the reconcile heartbeat. */
export type CreditNoticeSendResult = {
	sent: number;
	noOrg: number;
	noRecipients: number;
	notOwed: number;
	malformed: number;
	/** Rows another instance held, or had already stamped, by the time this pass reached them. */
	heldElsewhere: number;
	/** Rows whose send threw; left undelivered for the next pass. */
	sendErrors: number;
};

/** The result counter each outcome adds to. */
const OUTCOME_KEY = {
	sent: "sent",
	no_org: "noOrg",
	no_recipients: "noRecipients",
	not_owed: "notOwed",
	malformed: "malformed",
} as const satisfies Record<NoticeOutcome, keyof CreditNoticeSendResult>;

/**
 * Delivers one row: renders its email and sends it to every recipient. Returns the outcome, or
 * throws when a send fails (the caller then leaves the row undelivered).
 */
export async function deliverNotice(row: NoticeRow, deps: NoticeSenderDeps): Promise<NoticeOutcome> {
	if (!isCreditNoticePayload(row.payload)) return "malformed";
	if (!row.organizationId) return "no_org";
	const org = await deps.org(row.organizationId);
	if (!org) return "no_org";
	const email = creditNoticeEmail(row.payload, org, deps.baseUrl);
	if (!email) return "not_owed";
	const to = await deps.recipients(row.organizationId);
	if (to.length === 0) return "no_recipients";
	for (const address of to) await deps.send(address, email);
	return "sent";
}

/** Reads the organization a notice is about. */
async function readNoticeOrg(orgId: string): Promise<CreditNoticeOrg | null> {
	const [row] = await getServiceDb()
		.select({
			name: organization.name,
			slug: organization.slug,
			seats: organizationBilling.seats,
			billingCountry: organizationBilling.billingCountry,
		})
		.from(organization)
		.leftJoin(organizationBilling, eq(organizationBilling.organizationId, organization.id))
		.where(eq(organization.id, orgId))
		.limit(1);
	return row ?? null;
}

/**
 * Whether `userId` holds `manage_billing` in `orgId`, asked with no session — the same question
 * lib/billing/payment-holds/sweeper.ts `holdsManageBilling` asks: the scope must land on `orgId`, and
 * the PDP must allow it there.
 */
async function holdsBillingPermission(userId: string, orgId: string): Promise<boolean> {
	const actor = await getActiveScope(userId, orgId);
	if (actor.orgId !== orgId) return false;
	return (await getPdp().can(actor, "manage_billing", { type: "billing" })).allowed;
}

/** The notice's audience, `owners_and_billing_admins`: active owners, and active members who may manage billing. */
async function readNoticeRecipients(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ userId: member.userId, role: member.role, email: user.email })
		.from(member)
		.innerJoin(user, eq(member.userId, user.id))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")))
		.orderBy(asc(member.createdAt));
	const seen = new Set<string>();
	const out: string[] = [];
	for (const row of rows) {
		const key = row.email.trim().toLowerCase();
		if (!key || seen.has(key)) continue;
		const owner = toPdpRole(row.role) === "owner";
		if (!owner && !(await holdsBillingPermission(row.userId, orgId))) continue;
		seen.add(key);
		out.push(row.email);
	}
	return out;
}

/** The production dependencies. */
function defaultDeps(): NoticeSenderDeps {
	return {
		org: readNoticeOrg,
		recipients: readNoticeRecipients,
		send: sendCreditNoticeEmail,
		baseUrl: getAuthConfig().baseURL,
	};
}

/** One pass: delivers every undelivered notice row, oldest first, up to `SEND_BATCH`. */
export async function runCreditNoticeSend(
	now: Date = new Date(),
	deps: NoticeSenderDeps = defaultDeps(),
): Promise<CreditNoticeSendResult> {
	const result: CreditNoticeSendResult = {
		sent: 0,
		noOrg: 0,
		noRecipients: 0,
		notOwed: 0,
		malformed: 0,
		heldElsewhere: 0,
		sendErrors: 0,
	};
	const db = getServiceDb();
	const due = await db
		.select({ id: planCreditEvent.id })
		.from(planCreditEvent)
		.where(and(inArray(planCreditEvent.kind, [...NOTICE_EVENT_KINDS]), isNull(planCreditEvent.deliveredAt)))
		.orderBy(asc(planCreditEvent.createdAt))
		.limit(SEND_BATCH);

	for (const { id } of due) {
		try {
			const outcome = await db.transaction(async (tx): Promise<NoticeOutcome | null> => {
				const [row] = await tx
					.select({
						id: planCreditEvent.id,
						organizationId: planCreditEvent.organizationId,
						payload: planCreditEvent.payload,
					})
					.from(planCreditEvent)
					.where(and(eq(planCreditEvent.id, id), isNull(planCreditEvent.deliveredAt)))
					.for("update", { skipLocked: true });
				if (!row) return null;
				const delivered = await deliverNotice(row, deps);
				await tx.update(planCreditEvent).set({ deliveredAt: now }).where(eq(planCreditEvent.id, id));
				return delivered;
			});
			if (outcome === null) {
				result.heldElsewhere += 1;
				continue;
			}
			result[OUTCOME_KEY[outcome]] += 1;
			if (outcome !== "sent") log.info("[gifts] notice stamped without an email", { event_id: id, outcome });
		} catch (err) {
			result.sendErrors += 1;
			log.error("[gifts] notice send failed; it is retried next pass", { event_id: id, err });
		}
	}
	return result;
}
