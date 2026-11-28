// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// When gifted plan time ends (#7984): the due notices, and the drop to Hobby.
//
// NOTICES ARE OUTBOX ROWS, not emails: the templates are designed separately, so this writes a typed
// `plan_credit_event` (`credit_ending_7d`, `credit_ending_1d`, `credit_ended`) carrying everything a
// template will need, and a later sender delivers it and stamps `delivered_at`. Each row has a
// `dedupe_key` naming the credit, the notice and the credit's end, inserted ON CONFLICT DO NOTHING —
// so overlapping passes on several instances write each notice once, and a credit whose end moves
// is owed fresh notices for its new end.
//
// THE WINDOWS. `ending_7d` while the end is between 1 and 7 days out; `ending_1d` within the last
// day; `ended` for up to `CREDIT_ENDED_WINDOW_DAYS` after the end (a first deploy does not announce
// credits that ended weeks ago). A credit that another credit of the same LAYER continues — a second
// gift redeemed on top, whose window reaches past this one's end — is owed no notice: its time does
// not end there. The layers are the org's own plan (granted, extended), an upgrade overlay, and a
// provider deferral; an overlay ending while the org's own plan runs on is still announced.
// A deferral still pending at the provider is owed none either: its time was never applied.
//
// THE DROP TO HOBBY. A granted or extended credit lives on the org's own plan columns, which
// `isManualGrantExpired` already reads as Hobby once the end has passed. The sweep also WRITES the row
// down (`community`, `canceled`), because the checkout reads the stored status and would otherwise
// refuse a lapsed gift as a live contract. Guarded: only while the row has no plan subscription and
// its end is still this credit's end, so a later grant, a renewal or a subscription is never undone.
// An upgrade's overlay is cleared the same way. Nothing else is touched: no organization, member,
// project or setting is deleted. What is over Hobby's limits becomes read-only (lib/gifts/read-only.ts).
//
// No card is charged by any of this: an organization with no subscription has nothing to charge.
//
// Booted from the reconcile loop (lib/reconcile/loop.ts) every hour.

import { and, eq, gt, isNull, lte, ne, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { organizationBilling, planCredit, planCreditEvent } from "@/lib/db/schema";
import type { PlanCredit, PlanCreditEventKind } from "@/lib/db/schema/plan-gifts";
import type { PlanCreditEventPayload, PlanCreditFallback } from "@/types/jsonb.types";
import { CREDIT_ENDED_WINDOW_DAYS, DAY_MS } from "./constants";

/** The three notices. */
export type CreditNotice = "ending_7d" | "ending_1d" | "ended";

/** At most this many credits per notice per pass; a backlog drains over passes. */
const NOTICE_BATCH = 200;

/** What a pass did. */
export interface CreditNoticeSweepResult {
	written: Record<CreditNotice, number>;
	droppedToHobby: number;
	overlaysCleared: number;
}

/** The `[from, to)` window of credit ends a notice is owed for at `now` (from exclusive, to inclusive). */
export function noticeWindow(notice: CreditNotice, now: Date): { after: Date; upTo: Date } {
	const t = now.getTime();
	switch (notice) {
		case "ending_7d":
			return { after: new Date(t + DAY_MS), upTo: new Date(t + 7 * DAY_MS) };
		case "ending_1d":
			return { after: now, upTo: new Date(t + DAY_MS) };
		case "ended":
			return { after: new Date(t - CREDIT_ENDED_WINDOW_DAYS * DAY_MS), upTo: now };
	}
}

/** The event kind a notice is written as. */
function eventKind(notice: CreditNotice): PlanCreditEventKind {
	return notice === "ending_7d" ? "credit_ending_7d" : notice === "ending_1d" ? "credit_ending_1d" : "credit_ended";
}

/** What the org falls back to when this credit ends. */
export function fallbackOf(mode: PlanCredit["mode"]): PlanCreditFallback {
	return mode === "granted" || mode === "extended" ? "hobby" : "own_plan";
}

/** The payload of a notice for `credit`. */
export function noticePayload(notice: CreditNotice, credit: PlanCredit): PlanCreditEventPayload {
	const common = {
		creditId: credit.id,
		source: credit.source,
		plan: credit.plan,
		applied: credit.mode,
		endsAt: credit.endsAt.toISOString(),
		fallsTo: fallbackOf(credit.mode),
	};
	if (notice === "ended") return { kind: "credit_ended", ...common };
	return { kind: "credit_ending", leadDays: notice === "ending_7d" ? 7 : 1, ...common };
}

/** The once-per-end key of a notice. */
export function noticeKey(notice: CreditNotice, credit: Pick<PlanCredit, "id" | "endsAt">): string {
	return `credit:${credit.id}:${notice}:${credit.endsAt.getTime()}`;
}

/** Credits owed `notice` at `now` (see the header for which). */
async function dueCredits(notice: CreditNotice, now: Date): Promise<PlanCredit[]> {
	const { after, upTo } = noticeWindow(notice, now);
	const next = sql`exists (select 1 from plan_credit n where n.organization_id = ${planCredit.organizationId}
		and n.id <> ${planCredit.id} and n.starts_at <= ${planCredit.endsAt} and n.ends_at > ${planCredit.endsAt}
		and n.provider_deferral <> 'pending'
		and ((${planCredit.mode} in ('granted', 'extended') and n.mode in ('granted', 'extended'))
			or (${planCredit.mode} in ('upgraded', 'renewal_deferred') and n.mode = ${planCredit.mode})))`;
	return getServiceDb()
		.select()
		.from(planCredit)
		.where(
			and(
				gt(planCredit.endsAt, after),
				lte(planCredit.endsAt, upTo),
				ne(planCredit.providerDeferral, "pending"),
				sql`not ${next}`,
			),
		)
		.limit(NOTICE_BATCH);
}

/** Writes `notice` for `credit` once. True when this pass wrote it. */
async function writeNotice(notice: CreditNotice, credit: PlanCredit): Promise<boolean> {
	const rows = await getServiceDb()
		.insert(planCreditEvent)
		.values({
			kind: eventKind(notice),
			organizationId: credit.organizationId,
			creditId: credit.id,
			payload: noticePayload(notice, credit),
			dedupeKey: noticeKey(notice, credit),
		})
		.onConflictDoNothing()
		.returning({ id: planCreditEvent.id });
	return rows.length > 0;
}

/** Drops an ended granted/extended credit's org to Hobby, or clears an ended upgrade's overlay. */
async function endCredit(credit: PlanCredit, now: Date): Promise<"dropped" | "cleared" | "none"> {
	const ob = organizationBilling;
	const endMatches = (col: typeof ob.currentPeriodEnd | typeof ob.giftPlanEndsAt) =>
		sql`date_trunc('milliseconds', ${col}) = ${credit.endsAt.toISOString()}::timestamptz`;
	if (credit.mode === "granted" || credit.mode === "extended") {
		const rows = await getServiceDb()
			.update(ob)
			.set({ plan: "community", status: "canceled", seats: null, updatedAt: now })
			.where(
				and(
					eq(ob.organizationId, credit.organizationId),
					isNull(ob.stripeSubscriptionId),
					isNull(ob.paddleSubscriptionId),
					lte(ob.currentPeriodEnd, now),
					endMatches(ob.currentPeriodEnd),
				),
			)
			.returning({ id: ob.id });
		return rows.length > 0 ? "dropped" : "none";
	}
	if (credit.mode === "upgraded") {
		const rows = await getServiceDb()
			.update(ob)
			.set({ giftPlan: null, giftPlanEndsAt: null, updatedAt: now })
			.where(and(eq(ob.organizationId, credit.organizationId), lte(ob.giftPlanEndsAt, now), endMatches(ob.giftPlanEndsAt)))
			.returning({ id: ob.id });
		return rows.length > 0 ? "cleared" : "none";
	}
	return "none";
}

/** One pass: every owed notice, and the end of every credit that ended. */
export async function runCreditNoticeSweep(now: Date = new Date()): Promise<CreditNoticeSweepResult> {
	const result: CreditNoticeSweepResult = {
		written: { ending_7d: 0, ending_1d: 0, ended: 0 },
		droppedToHobby: 0,
		overlaysCleared: 0,
	};
	for (const notice of ["ending_7d", "ending_1d", "ended"] as const) {
		for (const credit of await dueCredits(notice, now)) {
			if (notice === "ended") {
				const ended = await endCredit(credit, now);
				if (ended === "dropped") result.droppedToHobby += 1;
				if (ended === "cleared") result.overlaysCleared += 1;
			}
			if (await writeNotice(notice, credit)) result.written[notice] += 1;
		}
	}
	return result;
}
