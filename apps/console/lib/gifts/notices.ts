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
// QUEUED CREDITS. A gift or pass of a different plan redeemed while another runs waits for it
// (lib/gifts/decide.ts); the row's end already covers it, and this sweep switches the plan when it
// starts — so the switch lands within an hour of the boundary, the org keeping the earlier plan
// until then rather than falling to Hobby between the two.
//
// No card is charged by any of this: an organization with no subscription has nothing to charge.
//
// Booted from the reconcile loop (lib/reconcile/loop.ts) every hour.

import { and, eq, gt, gte, isNull, lte, ne, or, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { organizationBilling, planCredit, planCreditEvent } from "@/lib/db/schema";
import type { PlanCredit, PlanCreditEventKind } from "@/lib/db/schema/plan-gifts";
import type { PlanCreditEventPayload, PlanCreditFallback, PlanCreditNoticeAudience } from "@/types/jsonb.types";
import { CREDIT_ENDED_WINDOW_DAYS, DAY_MS } from "./constants";

/** Who every due notice is for (see `PlanCreditNoticeAudience`). */
const NOTICE_AUDIENCE: PlanCreditNoticeAudience = "owners_and_billing_admins";

/** The three notices. */
export type CreditNotice = "ending_7d" | "ending_1d" | "ended";

/** At most this many credits per notice per pass; a backlog drains over passes. */
const NOTICE_BATCH = 200;

/** What a pass did — flat counts, for the reconcile heartbeat. */
export type CreditNoticeSweepResult = {
	ending7dWritten: number;
	ending1dWritten: number;
	endedWritten: number;
	droppedToHobby: number;
	overlaysCleared: number;
	queuedStarted: number;
};

/** The result counter each notice adds to. */
const WRITTEN_KEY = {
	ending_7d: "ending7dWritten",
	ending_1d: "ending1dWritten",
	ended: "endedWritten",
} as const satisfies Record<CreditNotice, keyof CreditNoticeSweepResult>;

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
	return mode === "granted" || mode === "extended" || mode === "queued" ? "hobby" : "own_plan";
}

/** The payload of a notice for `credit`. */
export function noticePayload(notice: CreditNotice, credit: PlanCredit): PlanCreditEventPayload {
	const common = {
		audience: NOTICE_AUDIENCE,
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
		and ((${planCredit.mode} in ('granted', 'extended', 'queued') and n.mode in ('granted', 'extended', 'queued'))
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
	if (credit.mode === "granted" || credit.mode === "extended" || credit.mode === "queued") {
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

/**
 * Switches the plan for every queued credit whose start has come (a gift or pass of a different plan
 * that waited for the running one to end). Guarded like the drop: no plan subscription, and the row's
 * end still covers this credit. Idempotent — a row already on the credit's plan from its start is not
 * written again. Returns how many rows it switched.
 */
async function startQueuedCredits(now: Date): Promise<number> {
	const ob = organizationBilling;
	const due = await getServiceDb()
		.select()
		.from(planCredit)
		.where(and(eq(planCredit.mode, "queued"), lte(planCredit.startsAt, now), gt(planCredit.endsAt, now)))
		.limit(NOTICE_BATCH);
	let started = 0;
	for (const credit of due) {
		const rows = await getServiceDb()
			.update(ob)
			.set({
				plan: credit.plan,
				status: "active",
				seats: credit.seats,
				currentPeriodStart: credit.startsAt,
				updatedAt: now,
			})
			.where(
				and(
					eq(ob.organizationId, credit.organizationId),
					isNull(ob.stripeSubscriptionId),
					isNull(ob.paddleSubscriptionId),
					gte(ob.currentPeriodEnd, credit.endsAt),
					or(ne(ob.plan, credit.plan), sql`${ob.currentPeriodStart} is distinct from ${credit.startsAt.toISOString()}::timestamptz`),
				),
			)
			.returning({ id: ob.id });
		started += rows.length;
	}
	return started;
}

/** One pass: every queued credit that has started, every owed notice, and the end of every credit that ended. */
export async function runCreditNoticeSweep(now: Date = new Date()): Promise<CreditNoticeSweepResult> {
	const result: CreditNoticeSweepResult = {
		ending7dWritten: 0,
		ending1dWritten: 0,
		endedWritten: 0,
		droppedToHobby: 0,
		overlaysCleared: 0,
		queuedStarted: 0,
	};
	result.queuedStarted = await startQueuedCredits(now);
	for (const notice of ["ending_7d", "ending_1d", "ended"] as const) {
		for (const credit of await dueCredits(notice, now)) {
			if (notice === "ended") {
				const ended = await endCredit(credit, now);
				if (ended === "dropped") result.droppedToHobby += 1;
				if (ended === "cleared") result.overlaysCleared += 1;
			}
			if (await writeNotice(notice, credit)) result[WRITTEN_KEY[notice]] += 1;
		}
	}
	return result;
}
