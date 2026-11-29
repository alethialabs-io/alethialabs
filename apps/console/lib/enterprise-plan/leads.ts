// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Enterprise requests (#8079): the contact-sales form's lead, and the staff queue over it.
//
// TWO CALLERS, TWO AUTHORITIES.
//   · `createLead` is reached from the console's server action (app/server/actions/enterprise.ts),
//     which has established a signed-in person in a browser session. The reply address is their
//     account's VERIFIED address, read here from the account — never a value the form sends — so the
//     copy of the request cannot be aimed at a stranger's inbox. Sends are rate-limited per person.
//   · `listLeads`, `readLead` and `updateLead` are reached only from the platform API
//     (app/api/internal/platform/enterprise/**), which has already checked the staff app's bearer and
//     verified the acting staff member's Access token; `staffEmail` here is that verified address.
//
// Every act writes an `enterprise_event` row in the same transaction as the act, so the trail cannot
// miss one. A new lead also writes its two emails as outbox rows (to the sales inbox, and the copy to
// the person) with a dedupe key each; the templates and their sender are designed separately.

import { and, eq, isNull, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getServiceDb, type Tx } from "@/lib/db";
import { enterpriseEvent, enterpriseLead, user } from "@/lib/db/schema";
import {
	ENTERPRISE_COMPANY_SIZES,
	ENTERPRISE_LEAD_STATUSES,
	ENTERPRISE_NEED_MAX,
	type EnterpriseLead,
	type EnterpriseLeadStatus,
} from "@/lib/db/schema/enterprise";
import {
	keysetAfter,
	keysetFetchLimit,
	keysetOrderBy,
	keysetPage,
	keysetPageInput,
	keysetSortKey,
} from "@/lib/queries/keyset";
import { checkRateLimit } from "@/lib/rate-limit";
import type { EnterpriseEventPayload, EnterpriseLeadSnapshot } from "@/types/jsonb.types";

/** How many contact-sales forms one person may send in `LEAD_WINDOW_MS`. */
export const LEADS_PER_PERSON_PER_DAY = 5;

/** The window `LEADS_PER_PERSON_PER_DAY` counts over. */
const LEAD_WINDOW_MS = 24 * 60 * 60_000;

/** Whether `value` holds a C0 control character or DEL (a line break among them). */
export function hasControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** A one-line text answer: trimmed, non-empty, at most 200 characters. */
const line = (label: string) =>
	z
		.string()
		.trim()
		.min(1, `${label} is required.`)
		.max(200, `${label} is at most 200 characters.`)
		// No control characters: the value is shown in staff's table and in an email's subject line.
		.refine((v) => !hasControlCharacter(v), `${label} has a character that cannot be used.`);

/** What the contact-sales form sends. The reply address is not part of it: it is the account's. */
export const contactSalesInput = z.object({
	name: line("Name"),
	company: line("Company"),
	companySize: z.enum(ENTERPRISE_COMPANY_SIZES),
	need: z
		.string()
		.trim()
		.min(1, "Tell us what you need.")
		.max(ENTERPRISE_NEED_MAX, `At most ${ENTERPRISE_NEED_MAX} characters.`),
});

/** The person sending the form, as the server action established them. */
export interface LeadRequester {
	userId: string;
	/** The organization they are in, or null in their personal scope. */
	orgId: string | null;
}

/** Why a form was not recorded. A closed set, so the UI branches without parsing prose. */
export type CreateLeadRefusal = "rate_limited" | "no_account" | "email_unverified";

/** What sending the form answers: the address the reply will go to, for the "Sent" screen. */
export type CreateLeadResult = { ok: true; leadId: string; replyTo: string } | { ok: false; reason: CreateLeadRefusal };

/** The staff list filter. `owner: "unassigned"` is the rows with no owner. */
export const listLeadsInput = z.object({
	status: z.enum(ENTERPRISE_LEAD_STATUSES).optional(),
	owner: z.union([z.literal("unassigned"), z.email()]).optional(),
	...keysetPageInput(),
});

/** A staff change to a lead: its owner (null unassigns), its status, or both. */
export const updateLeadInput = z
	.object({
		ownerEmail: z.email().max(320).nullable().optional(),
		status: z.enum(ENTERPRISE_LEAD_STATUSES).optional(),
	})
	.strict()
	.refine((v) => v.ownerEmail !== undefined || v.status !== undefined, "Give an owner, a status, or both.");

/** A lead as staff read it. */
export interface StaffLeadView {
	id: string;
	name: string;
	company: string;
	companySize: EnterpriseLead["companySize"];
	need: string;
	requesterEmail: string;
	requesterUserId: string | null;
	sourceOrgId: string | null;
	status: EnterpriseLeadStatus;
	ownerEmail: string | null;
	createdAt: string;
	updatedAt: string;
}

/** A row as staff read it. */
export function toStaffLeadView(row: EnterpriseLead): StaffLeadView {
	return {
		id: row.id,
		name: row.name,
		company: row.company,
		companySize: row.companySize,
		need: row.need,
		requesterEmail: row.requesterEmail,
		requesterUserId: row.requesterUserId,
		sourceOrgId: row.sourceOrgId,
		status: row.status,
		ownerEmail: row.ownerEmail,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** What an outbox row carries about a lead, so the sender reads no other table. */
export function leadSnapshot(row: EnterpriseLead): EnterpriseLeadSnapshot {
	return {
		leadId: row.id,
		name: row.name,
		company: row.company,
		companySize: row.companySize,
		need: row.need,
		requesterEmail: row.requesterEmail,
	};
}

/**
 * Records a contact-sales form for `who`, and writes its two emails to the outbox. Refuses past
 * {@link LEADS_PER_PERSON_PER_DAY}, and for an account whose address is not verified (the copy goes
 * there).
 */
export async function createLead(
	who: LeadRequester,
	input: z.output<typeof contactSalesInput>,
	now: Date = new Date(),
): Promise<CreateLeadResult> {
	const db = getServiceDb();
	const [person] = await db
		.select({ email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, who.userId))
		.limit(1);
	if (!person) return { ok: false, reason: "no_account" };
	if (!person.emailVerified) return { ok: false, reason: "email_unverified" };
	// Counted after the account checks, so a refused unverified account does not spend its budget.
	const limit = await checkRateLimit(`enterprise-lead:${who.userId}`, LEADS_PER_PERSON_PER_DAY, LEAD_WINDOW_MS);
	if (!limit.ok) return { ok: false, reason: "rate_limited" };

	const lead = await db.transaction(async (tx) => {
		const [row] = await tx
			.insert(enterpriseLead)
			.values({
				requesterUserId: who.userId,
				requesterEmail: person.email,
				sourceOrgId: who.orgId,
				name: input.name,
				company: input.company,
				companySize: input.companySize,
				need: input.need,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("the lead could not be recorded");
		const snapshot = leadSnapshot(row);
		await tx.insert(enterpriseEvent).values([
			{
				kind: "lead_created",
				leadId: row.id,
				organizationId: who.orgId,
				payload: { kind: "lead_created", requesterUserId: who.userId, companySize: row.companySize },
				createdAt: now,
			},
			{
				kind: "lead_received_notice",
				leadId: row.id,
				payload: { kind: "lead_received_notice", audience: "sales_inbox", ...snapshot },
				dedupeKey: `lead:${row.id}:received`,
				createdAt: now,
			},
			{
				kind: "lead_copy_notice",
				leadId: row.id,
				payload: { kind: "lead_copy_notice", audience: "requester", ...snapshot },
				dedupeKey: `lead:${row.id}:copy`,
				createdAt: now,
			},
		]);
		return row;
	});
	return { ok: true, leadId: lead.id, replyTo: lead.requesterEmail };
}

/** One lead as staff read it, or null. */
export async function readLead(leadId: string): Promise<StaffLeadView | null> {
	const [row] = await getServiceDb().select().from(enterpriseLead).where(eq(enterpriseLead.id, leadId)).limit(1);
	return row ? toStaffLeadView(row) : null;
}

/** A page of leads, newest first, keyset-paged on `(createdAt, id)`. */
export async function listLeads(
	input: z.output<typeof listLeadsInput>,
): Promise<{ leads: StaffLeadView[]; nextCursor: string | null }> {
	const sortKey = keysetSortKey(enterpriseLead.createdAt);
	const filters: (SQL | undefined)[] = [keysetAfter(sortKey, enterpriseLead.id, input.cursor)];
	if (input.status) filters.push(eq(enterpriseLead.status, input.status));
	if (input.owner === "unassigned") filters.push(isNull(enterpriseLead.ownerEmail));
	else if (input.owner) filters.push(eq(enterpriseLead.ownerEmail, input.owner.toLowerCase()));
	const rows = await getServiceDb()
		.select()
		.from(enterpriseLead)
		.where(and(...filters))
		.orderBy(...keysetOrderBy(sortKey, enterpriseLead.id))
		.limit(keysetFetchLimit(input.limit));
	const page = keysetPage(rows, input.limit, (r) => ({ at: r.createdAt, id: r.id }));
	return { leads: page.rows.map(toStaffLeadView), nextCursor: page.nextCursor };
}

/** What a staff update answers. */
export type UpdateLeadResult = { ok: true; lead: StaffLeadView } | { ok: false; reason: "not_found" };

/**
 * What an update changes, given the lead as it stands: only the fields that differ, so a no-op
 * update writes no trail row. Owner addresses are compared lower-cased.
 */
export function leadChanges(
	current: Pick<EnterpriseLead, "status" | "ownerEmail">,
	input: z.output<typeof updateLeadInput>,
): Extract<EnterpriseEventPayload, { kind: "lead_updated" }> | null {
	const change: Extract<EnterpriseEventPayload, { kind: "lead_updated" }> = { kind: "lead_updated" };
	if (input.status !== undefined && input.status !== current.status) {
		change.status = { from: current.status, to: input.status };
	}
	if (input.ownerEmail !== undefined) {
		const to = input.ownerEmail === null ? null : input.ownerEmail.toLowerCase();
		if (to !== current.ownerEmail) change.ownerEmail = { from: current.ownerEmail, to };
	}
	return change.status || change.ownerEmail ? change : null;
}

/**
 * Sets a lead's owner and/or status on `tx`, as `staffEmail`, recording what changed. The lead is read
 * `FOR UPDATE`. Used by {@link updateLead} and, in the same transaction as the activation it creates,
 * by the activation flow (lib/enterprise-plan/activations.ts).
 */
export async function applyLeadUpdateOnTx(
	tx: Tx,
	staffEmail: string,
	leadId: string,
	input: z.output<typeof updateLeadInput>,
	now: Date,
): Promise<UpdateLeadResult> {
	const [current] = await tx.select().from(enterpriseLead).where(eq(enterpriseLead.id, leadId)).for("update");
	if (!current) return { ok: false, reason: "not_found" };
	const change = leadChanges(current, input);
	if (!change) return { ok: true, lead: toStaffLeadView(current) };
	const [row] = await tx
		.update(enterpriseLead)
		.set({
			...(change.status ? { status: change.status.to } : {}),
			...(change.ownerEmail ? { ownerEmail: change.ownerEmail.to } : {}),
			updatedAt: now,
		})
		.where(eq(enterpriseLead.id, leadId))
		.returning();
	if (!row) return { ok: false, reason: "not_found" };
	await tx.insert(enterpriseEvent).values({
		kind: "lead_updated",
		leadId,
		organizationId: row.sourceOrgId,
		actorEmail: staffEmail,
		payload: change,
		createdAt: now,
	});
	return { ok: true, lead: toStaffLeadView(row) };
}

/** Sets a lead's owner and/or status, as `staffEmail`, recording what changed. */
export async function updateLead(
	staffEmail: string,
	leadId: string,
	input: z.output<typeof updateLeadInput>,
	now: Date = new Date(),
): Promise<UpdateLeadResult> {
	return getServiceDb().transaction((tx) => applyLeadUpdateOnTx(tx, staffEmail, leadId, input, now));
}
