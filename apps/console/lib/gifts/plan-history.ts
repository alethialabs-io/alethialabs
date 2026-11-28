// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The gift and guest-pass rows of the Billing page's Plan history (#8095, gift-design SPEC §2.4).
//
// There is no billing event log, so, like the rest of the timeline (lib/rpc/procedures/billing.ts
// `getPlanHistory`), these rows are DERIVED from what is stored: one `plan_credit` row per redemption
// says how it was applied and from when to when, and the billing row says whether a paid plan came
// after it. `giftHistoryEntries` is pure, so every row it can produce is tested without a database.
//
//   granted / extended, starting at once  → "Gift applied — Pro for 3 months"
//   extended, starting later (queued)     → "Gift queued — starts 15 Jan 2027"
//   renewal_deferred                      → "Gift applied — 3 months of credit"
//   the last credit ended, nothing after  → "Gift ended — moved to Hobby"
//   a subscription bought while it ran    → "Kept Pro — payment added"
//
// A guest pass reads the same with "Guest pass" and its length in days.

import { formatDate } from "@repo/format";
import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { planCredit } from "@/lib/db/schema";
import type { PlanCreditMode, PlanCreditSource } from "@/lib/db/schema/plan-gifts";

/** A Plan history row, before the timeline decides which one is current. Dates are ISO strings. */
export interface GiftHistoryEntry {
	when: string;
	title: string;
	detail: string;
}

/** One redemption, as the timeline reads it. */
export interface CreditFact {
	source: PlanCreditSource;
	mode: PlanCreditMode;
	termDays: number;
	startsAt: Date;
	endsAt: Date;
	createdAt: Date;
}

/** What the billing row says about a paid plan after the gifts. */
export interface BillingFact {
	/** Whether a provider subscription backs the row. */
	subscribed: boolean;
	/** When the org first reached a paid plan (the welcome claim); null when it never has. */
	welcomedAt: Date | null;
}

/** How long after the redemption a start counts as "later" (a queued gift), not "now". */
const QUEUED_AFTER_MS = 60_000;

/** A day on the timeline, pinned to UTC so the server's render is the browser's. */
function day(d: Date): string {
	return formatDate(d, "date", "UTC");
}

/** "Gift" or "Guest pass". */
function noun(source: PlanCreditSource): string {
	return source === "gift" ? "Gift" : "Guest pass";
}

/** "3 months" for a gift (a month is 30 days, as the credit stores it), "14 days" for a pass. */
function length(c: CreditFact): string {
	if (c.source === "guest_pass") return c.termDays === 1 ? "1 day" : `${c.termDays} days`;
	const months = Math.max(1, Math.round(c.termDays / 30));
	return months === 1 ? "1 month" : `${months} months`;
}

/** The row one redemption gives the timeline. */
function appliedEntry(c: CreditFact): GiftHistoryEntry {
	const when = c.createdAt.toISOString();
	if (c.mode === "renewal_deferred") {
		return {
			when,
			title: `${noun(c.source)} applied — ${length(c)} of credit`,
			detail: `Renewal moved from ${day(c.startsAt)} to ${day(c.endsAt)}.`,
		};
	}
	if (c.startsAt.getTime() - c.createdAt.getTime() > QUEUED_AFTER_MS) {
		return {
			when,
			title: `${noun(c.source)} queued — starts ${day(c.startsAt)}`,
			detail: `Pro for ${length(c)}, until ${day(c.endsAt)}.`,
		};
	}
	return {
		when,
		title: `${noun(c.source)} applied — Pro for ${length(c)}`,
		detail: c.source === "gift" ? `From Alethia Labs, until ${day(c.endsAt)}.` : `Until ${day(c.endsAt)}.`,
	};
}

/**
 * The gift and guest-pass rows for an organization's timeline, in no particular order (the caller
 * sorts the whole timeline). `credits` are every `plan_credit` row of the org; `billing` is its
 * billing row's subscription facts, or null when it has none.
 */
export function giftHistoryEntries(credits: CreditFact[], billing: BillingFact | null, now: Date): GiftHistoryEntry[] {
	const entries = credits.map(appliedEntry);
	// The own layer is the plan time that held the org's plan; a deferral is owed by a provider.
	const own = credits.filter((c) => c.mode !== "renewal_deferred");
	if (own.length === 0) return entries;
	const last = own.reduce((a, b) => (b.endsAt.getTime() > a.endsAt.getTime() ? b : a));
	const firstStart = Math.min(...own.map((c) => c.startsAt.getTime()));
	const subscribed = billing?.subscribed === true;
	const welcomedAt = billing?.welcomedAt ?? null;

	// A subscription bought while gifted time held the plan is Keep Pro (#8019): it bills from the end.
	if (subscribed && welcomedAt && welcomedAt.getTime() >= firstStart && welcomedAt.getTime() <= last.endsAt.getTime()) {
		entries.push({
			when: welcomedAt.toISOString(),
			title: "Kept Pro — payment added",
			detail: `Billed from ${day(last.endsAt)}, when the gifted time ends.`,
		});
	} else if (!subscribed && last.endsAt.getTime() <= now.getTime()) {
		entries.push({
			when: last.endsAt.toISOString(),
			title: `${noun(last.source)} ended — moved to Hobby`,
			detail: "Nothing was deleted and nobody was removed.",
		});
	}
	return entries;
}

/**
 * Whether gifted time holds the org's plan right now: a gift or pass credit has not ended (running,
 * or queued behind one that is) and no subscription backs the row. The timeline then shows the
 * gift's row, not a second "On the Pro plan".
 */
export function giftHoldsPlan(credits: CreditFact[], billing: BillingFact | null, now: Date): boolean {
	if (billing?.subscribed === true) return false;
	return credits.some((c) => c.mode !== "renewal_deferred" && c.endsAt.getTime() > now.getTime());
}

/** Every `plan_credit` row of `orgId`, as the timeline reads it. */
export async function readCreditFacts(orgId: string): Promise<CreditFact[]> {
	return getServiceDb()
		.select({
			source: planCredit.source,
			mode: planCredit.mode,
			termDays: planCredit.termDays,
			startsAt: planCredit.startsAt,
			endsAt: planCredit.endsAt,
			createdAt: planCredit.createdAt,
		})
		.from(planCredit)
		.where(eq(planCredit.organizationId, orgId));
}
