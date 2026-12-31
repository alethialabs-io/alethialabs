// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// When gifted Pro time ends (#7984): the due notices, and the drop to Hobby.
//
// NOTICES ARE OUTBOX ROWS, not emails: the templates are designed separately, so this writes a typed
// `plan_credit_event` (`credit_ending_7d` / `credit_ending_3d`, `credit_ending_1d`, `credit_ended`)
// carrying everything a template will need, addressed to the org's owners and billing admins, and a
// later sender delivers it and stamps `delivered_at`. Each row has a `dedupe_key` naming the credit,
// the notice and the credit's end, inserted ON CONFLICT DO NOTHING — so overlapping passes on several
// instances write each notice once, and a credit whose end moves is owed fresh notices for its new end.
//
// THE WINDOWS (ruling of 2026-11-28). A gift is told 7 days and 1 day before its end, a guest pass
// 3 days and 1 day before (`ENDING_NOTICE_DAYS`): the first notice while the end is between 1 day and
// its lead out, the 1-day notice within the last day, and `ended` for up to `CREDIT_ENDED_WINDOW_DAYS`
// after the end (a first deploy does not announce credits that ended weeks ago). A credit that another
// credit of the same layer continues — a second gift queued behind it, whose window reaches past this
// one's end — is owed no notice: the org's Pro does not end there. A deferral still pending at the
// provider is owed none either: its time was never applied. And a granted or extended credit of an
// org that has since KEPT PRO (#8019) is owed none: a Pro subscription now holds the org's plan, first
// charged when the gift ends, so "Pro ends" would be false — the subscription supersedes the credit.
// That is read from the billing row (a plan subscription in a live state), so a kept-Pro org whose
// subscription is cancelled before the gift ends is owed its notices again. An org that has moved to
// Enterprise over its gift (an activation, #8081) is owed none either: "Pro ends" would be false there.
//
// THE DROP TO HOBBY. A granted or extended credit lives on the org's own plan columns, which
// `isManualGrantExpired` already reads as Hobby once the end has passed. The sweep also WRITES the row
// down (`community`, `canceled`), because the checkout reads the stored status and would otherwise
// refuse a lapsed gift as a live contract. Guarded: only while the row has no plan subscription and
// its end is still this credit's end, so a later grant, a renewal or a subscription is never undone.
// Nothing else is touched: no organization, member, project or setting is deleted. Over Hobby's limits
// the org is view-only for everyone but the owner (lib/gifts/read-only.ts). Its jobs follow
// programmables.sql `lapsed_claim_verdict`: teardown and read-only jobs always run, and other jobs run
// within Hobby's concurrency, on its own runners only for a wind-down window after the end. The one
// exception: while staff have switched the org's own runners off in an incident, those runners take
// nothing, teardown included (the ledger rule, same function).
//
// No card is charged by any of this: an organization with no subscription has nothing to charge.
//
// Booted from the reconcile loop (lib/reconcile/loop.ts) every hour.

import { and, eq, gt, isNull, lte, ne, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { organizationBilling, planCredit, planCreditEvent } from "@/lib/db/schema";
import type { PlanCredit, PlanCreditEventKind, PlanCreditSource } from "@/lib/db/schema/plan-gifts";
import type { PlanCreditEventPayload, PlanCreditFallback, PlanCreditNoticeAudience } from "@/types/jsonb.types";
import { CREDIT_ENDED_WINDOW_DAYS, DAY_MS, ENDING_NOTICE_DAYS } from "./constants";

/** Who every due notice is for (see `PlanCreditNoticeAudience`). */
const NOTICE_AUDIENCE: PlanCreditNoticeAudience = "owners_and_billing_admins";

/** The three notices a credit is owed: the first lead (7 days for a gift, 3 for a pass), 1 day, ended. */
export type CreditNotice = "ending_first" | "ending_1d" | "ended";

/** At most this many credits per notice per pass; a backlog drains over passes. */
const NOTICE_BATCH = 200;

/** What a pass did — flat counts, for the reconcile heartbeat. */
export type CreditNoticeSweepResult = {
	endingFirstWritten: number;
	ending1dWritten: number;
	endedWritten: number;
	droppedToHobby: number;
};

/** The result counter each notice adds to. */
const WRITTEN_KEY = {
	ending_first: "endingFirstWritten",
	ending_1d: "ending1dWritten",
	ended: "endedWritten",
} as const satisfies Record<CreditNotice, keyof CreditNoticeSweepResult>;

/** The first notice's lead, in days, for a credit from `source`. */
export function firstLeadDays(source: PlanCreditSource): 7 | 3 {
	return ENDING_NOTICE_DAYS[source][0];
}

/** The window of credit ends (`after` exclusive, `upTo` inclusive) a notice is owed for at `now`. */
export function noticeWindow(notice: CreditNotice, source: PlanCreditSource, now: Date): { after: Date; upTo: Date } {
	const t = now.getTime();
	switch (notice) {
		case "ending_first":
			return { after: new Date(t + DAY_MS), upTo: new Date(t + firstLeadDays(source) * DAY_MS) };
		case "ending_1d":
			return { after: now, upTo: new Date(t + DAY_MS) };
		case "ended":
			return { after: new Date(t - CREDIT_ENDED_WINDOW_DAYS * DAY_MS), upTo: now };
	}
}

/** The event kind a notice for `credit` is written as. */
function eventKind(notice: CreditNotice, credit: Pick<PlanCredit, "source">): PlanCreditEventKind {
	if (notice === "ended") return "credit_ended";
	if (notice === "ending_1d") return "credit_ending_1d";
	return firstLeadDays(credit.source) === 7 ? "credit_ending_7d" : "credit_ending_3d";
}

/** What the org falls back to when this credit ends. */
export function fallbackOf(mode: PlanCredit["mode"]): PlanCreditFallback {
	return mode === "renewal_deferred" ? "own_plan" : "hobby";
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
	return { kind: "credit_ending", leadDays: notice === "ending_1d" ? 1 : firstLeadDays(credit.source), ...common };
}

/** The once-per-end key of a notice. */
export function noticeKey(notice: CreditNotice, credit: Pick<PlanCredit, "id" | "endsAt">): string {
	return `credit:${credit.id}:${notice}:${credit.endsAt.getTime()}`;
}

/** Credits from `source` owed `notice` at `now` (see the header for which). */
async function dueCredits(notice: CreditNotice, source: PlanCreditSource, now: Date): Promise<PlanCredit[]> {
	const { after, upTo } = noticeWindow(notice, source, now);
	const continued = sql`exists (select 1 from plan_credit n where n.organization_id = ${planCredit.organizationId}
		and n.id <> ${planCredit.id} and n.starts_at <= ${planCredit.endsAt} and n.ends_at > ${planCredit.endsAt}
		and n.provider_deferral <> 'pending'
		and ((${planCredit.mode} in ('granted', 'extended') and n.mode in ('granted', 'extended'))
			or (${planCredit.mode} = 'renewal_deferred' and n.mode = 'renewal_deferred')))`;
	// Kept Pro (#8019): a live plan subscription on the org's row supersedes its own-layer credits. So
	// does Enterprise written over them (an activation, #8081): the row's plan is no longer the gift's.
	const superseded = sql`${planCredit.mode} in ('granted', 'extended') and exists (select 1 from organization_billing b
		where b.organization_id = ${planCredit.organizationId}
		and ((b.stripe_subscription_id is not null or b.paddle_subscription_id is not null) or b.plan = 'enterprise')
		and b.status in ('active', 'trialing', 'past_due'))`;
	return getServiceDb()
		.select()
		.from(planCredit)
		.where(
			and(
				eq(planCredit.source, source),
				gt(planCredit.endsAt, after),
				lte(planCredit.endsAt, upTo),
				ne(planCredit.providerDeferral, "pending"),
				sql`not ${continued}`,
				sql`not (${superseded})`,
			),
		)
		.limit(NOTICE_BATCH);
}

/** Writes `notice` for `credit` once. True when this pass wrote it. */
async function writeNotice(notice: CreditNotice, credit: PlanCredit): Promise<boolean> {
	const rows = await getServiceDb()
		.insert(planCreditEvent)
		.values({
			kind: eventKind(notice, credit),
			organizationId: credit.organizationId,
			creditId: credit.id,
			payload: noticePayload(notice, credit),
			dedupeKey: noticeKey(notice, credit),
		})
		.onConflictDoNothing()
		.returning({ id: planCreditEvent.id });
	return rows.length > 0;
}

/** Drops an ended granted/extended credit's org to Hobby. True when this pass wrote the row down. */
async function dropToHobby(credit: PlanCredit, now: Date): Promise<boolean> {
	if (credit.mode === "renewal_deferred") return false;
	const ob = organizationBilling;
	const rows = await getServiceDb()
		.update(ob)
		.set({ plan: "community", status: "canceled", seats: null, updatedAt: now })
		.where(
			and(
				eq(ob.organizationId, credit.organizationId),
				isNull(ob.stripeSubscriptionId),
				isNull(ob.paddleSubscriptionId),
				lte(ob.currentPeriodEnd, now),
				sql`date_trunc('milliseconds', ${ob.currentPeriodEnd}) = ${credit.endsAt.toISOString()}::timestamptz`,
			),
		)
		.returning({ id: ob.id });
	return rows.length > 0;
}

/** One pass: every owed notice, for gifts and passes, and the drop of every credit that ended. */
export async function runCreditNoticeSweep(now: Date = new Date()): Promise<CreditNoticeSweepResult> {
	const result: CreditNoticeSweepResult = { endingFirstWritten: 0, ending1dWritten: 0, endedWritten: 0, droppedToHobby: 0 };
	for (const source of ["gift", "guest_pass"] as const) {
		for (const notice of ["ending_first", "ending_1d", "ended"] as const) {
			for (const credit of await dueCredits(notice, source, now)) {
				if (notice === "ended" && (await dropToHobby(credit, now))) result.droppedToHobby += 1;
				if (await writeNotice(notice, credit)) result[WRITTEN_KEY[notice]] += 1;
			}
		}
	}
	return result;
}
