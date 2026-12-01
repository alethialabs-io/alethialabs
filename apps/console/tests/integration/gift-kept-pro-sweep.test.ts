// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#8013): once an organization KEEPS PRO before its gift ends, the gift's sweep
// (lib/gifts/notices.ts `runCreditNoticeSweep`) stands down, against REAL Postgres. The guards are SQL
// (the `superseded` predicate on the notices and the null-subscription guard on the drop to Hobby), so a
// mocked database could only repeat them back. Each case is paired with a control that differs ONLY in
// the subscription, so a guard that stopped everything would fail the control.
//
// Isolation: every case uses fresh organizations, and the sweep runs at a `now` decades ahead, so the
// only credits inside its windows are the ones this file wrote.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import { describeIfDb } from "./db";

import { getServiceDb } from "@/lib/db";
import { organization, organizationBilling, planCredit, planCreditEvent } from "@/lib/db/schema";
import { runCreditNoticeSweep } from "@/lib/gifts/notices";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** The sweep's clock: far enough ahead that no other test's credit falls in a window. */
const NOW = new Date(Date.UTC(2091, 0, 15, 12, 0, 0));

const orgs: string[] = [];

/** What holds the org's plan beside its gift: nothing, or a kept-Pro subscription at a provider. */
type Holder = "gift_only" | "paddle_subscription" | "stripe_subscription";

/**
 * A fresh organization on Pro whose gift (granted, 30 days) ends at `endsAt`, with its billing row as
 * `holder` leaves it: the gift alone (its end on the row), or a kept-Pro subscription written by the
 * webhook — Paddle's still in its trial until the gift's end, Stripe's active.
 */
async function giftedOrg(endsAt: Date, holder: Holder): Promise<{ org: string; creditId: string }> {
	const org = randomUUID();
	orgs.push(org);
	const db = getServiceDb();
	await db.insert(organization).values({ id: org, name: `it-keep-pro-${org.slice(0, 8)}` });
	const [credit] = await db
		.insert(planCredit)
		.values({
			organizationId: org,
			source: "gift",
			plan: "team",
			mode: "granted",
			termDays: 30,
			startsAt: new Date(endsAt.getTime() - 30 * DAY_MS),
			endsAt,
		})
		.returning({ id: planCredit.id });
	switch (holder) {
		case "gift_only":
			await db.insert(organizationBilling).values({ organizationId: org, plan: "team", currentPeriodEnd: endsAt, status: "active" });
			break;
		case "paddle_subscription":
			await db.insert(organizationBilling).values({
				organizationId: org,
				plan: "team",
				currentPeriodEnd: endsAt,
				status: "trialing",
				billingProvider: "paddle",
				paddleSubscriptionId: `sub_it_${randomUUID()}`,
			});
			break;
		case "stripe_subscription":
			await db.insert(organizationBilling).values({
				organizationId: org,
				plan: "team",
				currentPeriodEnd: endsAt,
				status: "active",
				billingProvider: "stripe",
				stripeSubscriptionId: `sub_it_${randomUUID()}`,
			});
			break;
	}
	return { org, creditId: credit.id };
}

/** The notice kinds the sweep wrote for `creditId`. */
async function noticesFor(creditId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ kind: planCreditEvent.kind })
		.from(planCreditEvent)
		.where(eq(planCreditEvent.creditId, creditId));
	return rows.map((r) => r.kind).sort();
}

/** The org's stored plan and status. */
async function planOf(org: string): Promise<{ plan: string; status: string }> {
	const [row] = await getServiceDb()
		.select({ plan: organizationBilling.plan, status: organizationBilling.status })
		.from(organizationBilling)
		.where(eq(organizationBilling.organizationId, org));
	return { plan: row.plan, status: row.status };
}

describeIfDb("the gift sweep once an organization keeps Pro (#8013)", () => {
	afterEach(async () => {
		const db = getServiceDb();
		if (orgs.length) {
			await db.delete(planCreditEvent).where(inArray(planCreditEvent.organizationId, orgs));
			await db.delete(planCredit).where(inArray(planCredit.organizationId, orgs));
			await db.delete(organizationBilling).where(inArray(organizationBilling.organizationId, orgs));
			await db.delete(organization).where(inArray(organization.id, orgs));
		}
		orgs.length = 0;
	});

	it("writes no ending notice for a gift whose org kept Pro, on either provider, and still tells the control", async () => {
		const endsAt = new Date(NOW.getTime() + 3 * DAY_MS);
		const control = await giftedOrg(endsAt, "gift_only");
		const paddle = await giftedOrg(endsAt, "paddle_subscription");
		const stripe = await giftedOrg(endsAt, "stripe_subscription");

		await runCreditNoticeSweep(NOW);

		expect(await noticesFor(control.creditId)).toEqual(["credit_ending_7d"]);
		expect(await noticesFor(paddle.creditId)).toEqual([]);
		expect(await noticesFor(stripe.creditId)).toEqual([]);
	});

	it("writes no 1-day notice for a kept-Pro org either", async () => {
		const endsAt = new Date(NOW.getTime() + 6 * HOUR_MS);
		const control = await giftedOrg(endsAt, "gift_only");
		const kept = await giftedOrg(endsAt, "paddle_subscription");

		await runCreditNoticeSweep(NOW);

		expect(await noticesFor(control.creditId)).toEqual(["credit_ending_1d"]);
		expect(await noticesFor(kept.creditId)).toEqual([]);
	});

	it("does not drop a kept-Pro org to Hobby when the gift ends, nor tell it the gift ended; the control drops", async () => {
		const endsAt = new Date(NOW.getTime() - HOUR_MS);
		const control = await giftedOrg(endsAt, "gift_only");
		const paddle = await giftedOrg(endsAt, "paddle_subscription");
		const stripe = await giftedOrg(endsAt, "stripe_subscription");

		await runCreditNoticeSweep(NOW);

		expect(await planOf(control.org)).toEqual({ plan: "community", status: "canceled" });
		expect(await noticesFor(control.creditId)).toEqual(["credit_ended"]);

		expect(await planOf(paddle.org)).toEqual({ plan: "team", status: "trialing" });
		expect(await planOf(stripe.org)).toEqual({ plan: "team", status: "active" });
		expect(await noticesFor(paddle.creditId)).toEqual([]);
		expect(await noticesFor(stripe.creditId)).toEqual([]);
	});
});
