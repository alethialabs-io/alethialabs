// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The two Enterprise emails this module sends itself (#8227), out of the `enterprise_event` outbox:
//
//   activation_welcome_notice   the welcome when Enterprise starts, to the org's active owners: what is
//                               unlocked, when the contract (or pilot) ends, and who to contact.
//   lead_confirmation_notice    the confirmation link for a request from the public contact-sales form,
//                               to the address the form gave (./lead-confirm.ts).
//
// The other outbox kinds (the activation link, the contract-end notices, the lead copies) wait for
// their own sender and are not touched here.
//
// ONCE EACH. Each row is written once (its dedupe key names the activation or the lead) and delivered
// in its own short transaction that re-reads it `FOR UPDATE SKIP LOCKED` where `delivered_at IS NULL`,
// stamping `delivered_at` in the same transaction after the send. So two instances never both send it,
// and a row once stamped is never sent again — the welcome is sent exactly once per activation. A send
// that throws rolls back: the row stays undelivered and the sweep (./sweep.ts) tries it again.
//
// RIGHT AWAY, THEN RETRIED. The caller sends its row as soon as the act commits
// ({@link sendActivationWelcome}, {@link sendLeadConfirmation}); the sweep drains whatever is left.
// Neither ever fails the act that wrote the row.
//
// A row that can never be delivered (the org is gone, it has no owner, the payload is not one of
// these) is stamped and logged with its id and the reason. Never an address.

import { formatDate } from "@repo/format";
import { getEmailConfig } from "@repo/email/config";
import {
	EnterpriseLeadConfirmEmail,
	enterpriseLeadConfirmSubject,
} from "@repo/email/templates/enterprise-lead-confirm";
import { EnterpriseWelcomeEmail, enterpriseWelcomeSubject } from "@repo/email/templates/enterprise-welcome";
import { planMeta } from "@repo/plan-catalog";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { ReactElement } from "react";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { enterpriseEvent, member, organization, user } from "@/lib/db/schema";
import { sendGuardedEmail } from "@/lib/email/guard";
import { log } from "@/lib/observability/log";
import type { EnterpriseEventPayload } from "@/types/jsonb.types";
import { LEAD_CONFIRM_DAYS, leadConfirmDedupeKey, leadConfirmPage, leadConfirmToken, leadConfirmUrl } from "./lead-confirm";
import { welcomeDedupeKey } from "./records";

/** The outbox kinds this sender delivers. */
export const SENT_HERE = ["activation_welcome_notice", "lead_confirmation_notice"] as const;

/** At most this many rows per sweep pass; a backlog drains over passes. */
const SEND_BATCH = 50;

/** A rendered email. */
export interface RenderedEnterpriseEmail {
	subject: string;
	react: ReactElement;
}

/** One outbox row, as the sender reads it. */
export interface EnterpriseNoticeRow {
	id: string;
	organizationId: string | null;
	payload: EnterpriseEventPayload;
}

/** What delivering one row came to. Every outcome but a thrown send is final: the row is stamped. */
export type EnterpriseNoticeOutcome = "sent" | "no_org" | "no_recipients" | "malformed";

/** What the sender needs from the world, so the decision is tested without a database or a mailer. */
export interface EnterpriseNoticeDeps {
	/** The organization's name and slug, or null when it is gone. */
	org(orgId: string): Promise<{ name: string; slug: string | null } | null>;
	/** The addresses of the organization's active owners. */
	owners(orgId: string): Promise<string[]>;
	/** Sends one email to one address; throws when the send failed. */
	send(to: string, email: RenderedEnterpriseEmail): Promise<void>;
	/** The console's public origin. */
	baseUrl: string;
	/** The deployment's auth secret, which the confirmation link is keyed under. */
	secret: string;
}

/** What Enterprise unlocks, as the welcome lists it: the plan catalog's own highlights. */
export function enterpriseUnlocks(): readonly string[] {
	return planMeta("enterprise").highlights;
}

/** The welcome for `payload` to an org named `orgName`. */
export function welcomeEmail(
	payload: Extract<EnterpriseEventPayload, { kind: "activation_welcome_notice" }>,
	org: { name: string; slug: string | null },
	baseUrl: string,
): RenderedEnterpriseEmail {
	const root = baseUrl.replace(/\/+$/, "");
	const ends = payload.termEnd ?? payload.planEndsAt;
	return {
		subject: enterpriseWelcomeSubject(payload.activationKind, org.name),
		react: EnterpriseWelcomeEmail({
			kind: payload.activationKind,
			orgName: org.name,
			unlocked: enterpriseUnlocks(),
			seats: payload.seats,
			// The welcome is written when the plan starts, so a missing term start is "today".
			startsLabel: formatDate(payload.termStart ?? new Date().toISOString()),
			endsLabel: formatDate(ends),
			orderFormReference: payload.orderFormReference,
			contactEmail: payload.salesOwnerEmail,
			billingUrl: org.slug ? `${root}/${org.slug}/~/settings/billing` : `${root}/dashboard`,
		}),
	};
}

/**
 * The confirmation email for `payload`. Throws while `ENTERPRISE_LEAD_CONFIRM_URL` is unset, so the row
 * stays undelivered (the intake refuses new requests in that state anyway).
 */
export function leadConfirmEmail(
	payload: Extract<EnterpriseEventPayload, { kind: "lead_confirmation_notice" }>,
	secret: string,
	page: string | null = leadConfirmPage(),
): RenderedEnterpriseEmail {
	if (!page) throw new Error("ENTERPRISE_LEAD_CONFIRM_URL is not set");
	return {
		subject: enterpriseLeadConfirmSubject,
		react: EnterpriseLeadConfirmEmail({
			company: payload.company,
			confirmUrl: leadConfirmUrl(leadConfirmToken(payload.leadId, secret), page),
			validFor: `${LEAD_CONFIRM_DAYS} days`,
		}),
	};
}

/** Delivers one row. Returns the outcome, or throws when a send fails (the row then stays undelivered). */
export async function deliverEnterpriseNotice(row: EnterpriseNoticeRow, deps: EnterpriseNoticeDeps): Promise<EnterpriseNoticeOutcome> {
	const payload = row.payload;
	if (payload.kind === "lead_confirmation_notice") {
		await deps.send(payload.requesterEmail, leadConfirmEmail(payload, deps.secret));
		return "sent";
	}
	if (payload.kind !== "activation_welcome_notice") return "malformed";
	if (!row.organizationId) return "no_org";
	const org = await deps.org(row.organizationId);
	if (!org) return "no_org";
	const to = await deps.owners(row.organizationId);
	if (to.length === 0) return "no_recipients";
	const email = welcomeEmail(payload, org, deps.baseUrl);
	for (const address of to) await deps.send(address, email);
	return "sent";
}

/** Reads the organization a welcome is about. */
async function readOrg(orgId: string): Promise<{ name: string; slug: string | null } | null> {
	const [row] = await getServiceDb()
		.select({ name: organization.name, slug: organization.slug })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	return row ?? null;
}

/** The addresses of the org's active owners, oldest membership first, each once. */
async function readOwners(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ role: member.role, email: user.email })
		.from(member)
		.innerJoin(user, eq(member.userId, user.id))
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")))
		.orderBy(asc(member.createdAt));
	const seen = new Set<string>();
	const out: string[] = [];
	for (const row of rows) {
		const key = row.email.trim().toLowerCase();
		if (!key || seen.has(key) || toPdpRole(row.role) !== "owner") continue;
		seen.add(key);
		out.push(row.email);
	}
	return out;
}

/** Sends one rendered email through the suppression-aware guard, on the general stream. */
async function sendEnterpriseEmail(to: string, email: RenderedEnterpriseEmail): Promise<void> {
	const config = getEmailConfig();
	await sendGuardedEmail({
		from: config.from.general,
		configurationSetName: config.configSet.general,
		to,
		subject: email.subject,
		react: email.react,
		devLog: email.subject,
	});
}

/** The production dependencies. */
function defaultDeps(): EnterpriseNoticeDeps {
	const auth = getAuthConfig();
	return { org: readOrg, owners: readOwners, send: sendEnterpriseEmail, baseUrl: auth.baseURL, secret: auth.secret };
}

/**
 * Delivers the row `id` if it is still undelivered and no other instance holds it, stamping it in the
 * same transaction. Answers the outcome, null when there was nothing to do; throws when a send failed.
 */
async function deliverById(id: string, deps: EnterpriseNoticeDeps, now: Date): Promise<EnterpriseNoticeOutcome | null> {
	return getServiceDb().transaction(async (tx) => {
		const [row] = await tx
			.select({ id: enterpriseEvent.id, organizationId: enterpriseEvent.organizationId, payload: enterpriseEvent.payload })
			.from(enterpriseEvent)
			.where(and(eq(enterpriseEvent.id, id), isNull(enterpriseEvent.deliveredAt)))
			.for("update", { skipLocked: true });
		if (!row) return null;
		const outcome = await deliverEnterpriseNotice(row, deps);
		await tx.update(enterpriseEvent).set({ deliveredAt: now }).where(eq(enterpriseEvent.id, row.id));
		if (outcome !== "sent") log.warn("[enterprise] outbox row stamped without a send", { event_id: row.id, outcome });
		return outcome;
	});
}

/** Delivers the row with `dedupeKey`, now. Never throws: a failure is logged and left to the sweep. */
async function deliverByKey(dedupeKey: string, deps: EnterpriseNoticeDeps, now: Date): Promise<EnterpriseNoticeOutcome | null> {
	try {
		const [row] = await getServiceDb()
			.select({ id: enterpriseEvent.id })
			.from(enterpriseEvent)
			.where(and(eq(enterpriseEvent.dedupeKey, dedupeKey), isNull(enterpriseEvent.deliveredAt)))
			.limit(1);
		return row ? await deliverById(row.id, deps, now) : null;
	} catch (err) {
		log.warn("[enterprise] email send failed; the sweep will retry it", { dedupe_key: dedupeKey, err });
		return null;
	}
}

/** Sends an activation's welcome now, if it is owed and unsent. Never throws. */
export async function sendActivationWelcome(
	activationId: string,
	deps: EnterpriseNoticeDeps = defaultDeps(),
	now: Date = new Date(),
): Promise<EnterpriseNoticeOutcome | null> {
	return deliverByKey(welcomeDedupeKey(activationId), deps, now);
}

/** Sends a lead's confirmation link now, if it is unsent. Never throws. */
export async function sendLeadConfirmation(
	leadId: string,
	deps: EnterpriseNoticeDeps = defaultDeps(),
	now: Date = new Date(),
): Promise<EnterpriseNoticeOutcome | null> {
	return deliverByKey(leadConfirmDedupeKey(leadId), deps, now);
}

/** One sweep pass: delivers every undelivered row of {@link SENT_HERE}, oldest first, up to a batch. */
export async function runEnterpriseNoticeSend(
	now: Date = new Date(),
	deps: EnterpriseNoticeDeps = defaultDeps(),
): Promise<{ sent: number; failed: number }> {
	const due = await getServiceDb()
		.select({ id: enterpriseEvent.id })
		.from(enterpriseEvent)
		.where(and(inArray(enterpriseEvent.kind, [...SENT_HERE]), isNull(enterpriseEvent.deliveredAt)))
		.orderBy(asc(enterpriseEvent.createdAt))
		.limit(SEND_BATCH);
	let sent = 0;
	let failed = 0;
	for (const { id } of due) {
		try {
			if ((await deliverById(id, deps, now)) === "sent") sent += 1;
		} catch (err) {
			failed += 1;
			log.warn("[enterprise] email send failed; the next pass retries it", { event_id: id, err });
		}
	}
	return { sent, failed };
}
