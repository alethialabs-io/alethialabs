// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// mapStatus / planFromSubscription are pure, but sync.ts pulls in the DB/Stripe write path
// at import time — stub those so the unit test stays I/O-free (their behavior is covered by
// integration tests). `isBillingActive` and `effectiveAiTier` are left REAL: they are pure, and
// stubbing the predicate a test is about would let the wrong answer pass.
vi.mock("@/lib/billing/queries", () => ({
	writeSubscriptionToBilling: vi.fn(async () => ({ applied: true, before: null })),
	applyAiSubscriptionToBilling: vi.fn(async () => true),
	// Not the sync's write path any more (#5514): it is the unconditional OFF-Stripe write. Stubbed
	// so a regression back onto it is caught by an assertion rather than a missing-export crash.
	upsertOrgBilling: vi.fn(),
	claimPlanWelcome: vi.fn(async () => false),
}));
vi.mock("@/lib/email/billing-email", () => ({ sendPlanWelcomeEmail: vi.fn() }));
// The two-live detector's alert (ADR 0004 D6b), observed rather than sent.
vi.mock("@/lib/billing/operator-alert", () => ({ alertOperator: vi.fn(async () => true) }));
vi.mock("@/lib/billing/config", () => ({
	planForPriceId: vi.fn(),
	aiTierForPriceId: vi.fn(),
}));

import {
	aiTierForPrice,
	isOrgPlanSubscription,
	unplacedAlertKey,
	mapStatus,
	planForPrice,
	planFromSubscription,
	planItem,
	syncSubscriptionToBilling,
} from "@/lib/billing/sync";
import { aiTierForPriceId, planForPriceId } from "@/lib/billing/config";
import {
	applyAiSubscriptionToBilling,
	claimPlanWelcome,
	type PlanSlotBefore,
	upsertOrgBilling,
	writeSubscriptionToBilling,
} from "@/lib/billing/queries";
import { alertOperator } from "@/lib/billing/operator-alert";
import { sendPlanWelcomeEmail } from "@/lib/email/billing-email";
import { log } from "@/lib/observability/log";

/** A subscription carrying only the fields planFromSubscription reads. */
function subWithPlan(plan?: string): Stripe.Subscription {
	return { metadata: plan ? { plan } : {} } as unknown as Stripe.Subscription;
}

/** One subscription item, carrying only the fields `planItem` reads. */
function item(
	id: string,
	priceId: string,
	usageType: "licensed" | "metered" | null,
): Stripe.SubscriptionItem {
	return {
		id,
		price: { id: priceId, recurring: usageType ? { usage_type: usageType } : null },
	} as unknown as Stripe.SubscriptionItem;
}

/** A subscription over the given items, in the given order. */
function subWithItems(...items: Stripe.SubscriptionItem[]): Stripe.Subscription {
	return { items: { data: items } } as unknown as Stripe.Subscription;
}

describe("mapStatus", () => {
	it("maps live statuses through unchanged", () => {
		expect(mapStatus("active")).toBe("active");
		expect(mapStatus("trialing")).toBe("trialing");
	});

	it("collapses dunning statuses to past_due", () => {
		expect(mapStatus("past_due")).toBe("past_due");
		expect(mapStatus("unpaid")).toBe("past_due");
	});

	it("collapses terminal statuses to canceled", () => {
		expect(mapStatus("canceled")).toBe("canceled");
		expect(mapStatus("incomplete_expired")).toBe("canceled");
	});

	it("treats any other status as none", () => {
		expect(mapStatus("incomplete")).toBe("none");
		expect(mapStatus("paused")).toBe("none");
	});
});

describe("planItem", () => {
	const flat = item("si_flat", "price_team", "licensed");
	const meter = item("si_meter", "price_meter_team", "metered");

	// THE ORDER IS THE TEST. Stripe does not promise `items.data` in creation order, and reading
	// position 0 was correct only for as long as it happened to come back flat-first: with the
	// meter at position 0, `planForPriceId` returns null and syncSubscriptionToBilling stamps
	// `community` over a live Pro subscription. Both orders must give the same answer, so a
	// re-introduced `items.data[0]` fails one of these two cases rather than neither.
	it("picks the licensed line when the meter is listed FIRST", () => {
		expect(planItem(subWithItems(meter, flat))?.id).toBe("si_flat");
	});

	it("picks the licensed line when the meter is listed SECOND", () => {
		expect(planItem(subWithItems(flat, meter))?.id).toBe("si_flat");
	});

	it("returns the only item of a single-item (no meter configured) subscription", () => {
		expect(planItem(subWithItems(flat))?.id).toBe("si_flat");
	});

	it("treats a price with no recurring component as the plan line", () => {
		// `usage_type` lives on `price.recurring`; an absent one must not read as metered, which is
		// the same reading getBillingSummary and syncOrgSeats take.
		expect(planItem(subWithItems(item("si_odd", "price_odd", null)))?.id).toBe("si_odd");
	});

	it("returns undefined rather than a meter when every line is metered", () => {
		// Fail closed: the caller then resolves the plan from metadata.plan alone. Answering with
		// the meter is the defect this function exists to prevent.
		expect(planItem(subWithItems(meter))).toBeUndefined();
	});

	it("returns undefined for a subscription with no items", () => {
		expect(planItem(subWithItems())).toBeUndefined();
	});
});

describe("planFromSubscription", () => {
	it("trusts a valid metadata.plan even when the price id maps to nothing", () => {
		// Enterprise is sold on a custom negotiated price, so planForPriceId can't recover it.
		// Without metadata.plan the org would be silently written back to community.
		vi.mocked(planForPriceId).mockReturnValue(null);
		expect(planFromSubscription(subWithPlan("enterprise"), { id: "price_custom" })).toBe(
			"enterprise",
		);
		expect(planForPriceId).not.toHaveBeenCalled();
	});

	it("no longer reads the pre-#7989 Pro id `team` in metadata.plan; it falls back to the price id (#8323)", () => {
		vi.mocked(planForPriceId).mockReturnValue(null);
		expect(planFromSubscription(subWithPlan("team"), { id: "price_custom" })).toBeNull();
		expect(planForPriceId).toHaveBeenCalledWith("price_custom");
	});

	it("ignores a malformed metadata.plan and falls back to the price id", () => {
		vi.mocked(planForPriceId).mockReturnValue("pro");
		expect(planFromSubscription(subWithPlan("owner"), { id: "price_team" })).toBe("pro");
		expect(planForPriceId).toHaveBeenCalledWith("price_team");
	});

	it("falls back to the price id when there is no metadata.plan (self-serve Pro)", () => {
		vi.mocked(planForPriceId).mockReturnValue("pro");
		expect(planFromSubscription(subWithPlan(), { id: "price_team" })).toBe("pro");
	});

	it("returns null when neither metadata nor a resolvable price id is present", () => {
		vi.mocked(planForPriceId).mockReturnValue(null);
		expect(planFromSubscription(subWithPlan(), undefined)).toBeNull();
	});
});

// ── syncSubscriptionToBilling ─────────────────────────────────────────────────────────────
//
// THE POINT OF DRIVING THE WHOLE FUNCTION, rather than only `planItem`: the regression this
// guards is not "the wrong item was selected", it is "the wrong PLAN was written". Three fields
// come off that one item — the price the plan is derived from, `seats`, and `currentPeriodEnd` —
// so an assertion on the selector alone would still pass if a later edit read position 0 for the
// other two. What is asserted here is the row.
describe("syncSubscriptionToBilling", () => {
	const flat = {
		id: "si_flat",
		price: { id: "price_team", recurring: { usage_type: "licensed" } },
		quantity: 4,
		current_period_end: 1_800_000_000,
	} as unknown as Stripe.SubscriptionItem;
	const meter = {
		id: "si_meter",
		price: { id: "price_meter_team", recurring: { usage_type: "metered" } },
		current_period_end: 1_800_000_000,
	} as unknown as Stripe.SubscriptionItem;

	/** A live subscription for `org_1`, over the items given IN THE ORDER GIVEN. */
	function sub(
		items: Stripe.SubscriptionItem[],
		over: Partial<Stripe.Subscription> = {},
	): Stripe.Subscription {
		return {
			id: "sub_1",
			status: "trialing",
			customer: "cus_1",
			metadata: { organization_id: "org_1" },
			items: { data: items },
			...over,
		} as unknown as Stripe.Subscription;
	}

	beforeEach(() => {
		vi.mocked(planForPriceId).mockImplementation((id) => (id === "price_team" ? "pro" : null));
		vi.mocked(aiTierForPriceId).mockReturnValue(null);
	});
	afterEach(() => {
		vi.mocked(writeSubscriptionToBilling).mockClear();
		vi.mocked(applyAiSubscriptionToBilling).mockClear();
	});

	// THE REGRESSION, stated as the row it would have written. With the meter first, the old
	// `items.data[0]` handed `planForPriceId` the METER price, which resolves to null, and
	// `plan: live && plan ? plan : "community"` wrote `community` over a live Pro subscription.
	it("writes the plan off the licensed item even when the meter is listed FIRST", async () => {
		await syncSubscriptionToBilling(sub([meter, flat]));
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org_1",
				plan: "pro",
				status: "trialing",
				seats: 4,
				currentPeriodEnd: new Date(1_800_000_000 * 1000),
			}),
		);
	});

	it("writes the same row when the meter is listed SECOND", async () => {
		await syncSubscriptionToBilling(sub([flat, meter]));
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ plan: "pro", seats: 4 }),
		);
	});

	it("keeps a non-live subscription on community, with no renewal date", async () => {
		// An `incomplete` upgrade must not light up Pro in the billing panel; the subscription id
		// is still retained so the panel can clean it up.
		await syncSubscriptionToBilling(sub([flat], { status: "incomplete" }));
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({
				plan: "community",
				status: "none",
				stripeSubscriptionId: "sub_1",
				currentPeriodEnd: null,
			}),
		);
	});

	it("falls back to metadata.plan, and warns, when every line is metered", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await syncSubscriptionToBilling(
			sub([meter], { metadata: { organization_id: "org_1", plan: "enterprise" } }),
		);
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			// No plan line, so no seats and no period either — every one of them came off that item.
			expect.objectContaining({ plan: "enterprise", seats: null, currentPeriodEnd: null }),
		);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("none is a licensed plan line"));
		warn.mockRestore();
	});

	it("routes a standalone AI subscription to the AI columns and leaves the plan alone", async () => {
		vi.mocked(aiTierForPriceId).mockReturnValue("ai_plus");
		await syncSubscriptionToBilling(
			sub([
				{
					id: "si_ai",
					price: { id: "price_ai_plus", recurring: { usage_type: "licensed" } },
				} as unknown as Stripe.SubscriptionItem,
			]),
		);
		expect(applyAiSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org_1",
				aiTier: "ai_plus",
				aiSubscriptionStatus: "trialing",
				aiStripeSubscriptionId: "sub_1",
			}),
		);
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
	});

	it("ignores a subscription with no organization_id rather than guessing a tenant", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await syncSubscriptionToBilling(sub([flat], { metadata: {} }));
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("no organization_id"));
		warn.mockRestore();
	});

	it("resolves an expanded customer object to its id", async () => {
		await syncSubscriptionToBilling(
			sub([flat], { customer: { id: "cus_expanded" } as Stripe.Customer }),
		);
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ stripeCustomerId: "cus_expanded" }),
		);
	});

	// ── #5514: the sync's write is conditional, and a refused write has no side effects ──────────

	it("hands the event time to the guarded write, so a stale event can be refused", async () => {
		const eventAt = new Date("2026-10-01T12:00:05Z");
		await syncSubscriptionToBilling(sub([flat], { status: "active" }), { eventAt });
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ stripeSubscriptionId: "sub_1", status: "active", eventAt }),
		);
		// The unconditional off-Stripe write is never the subscription path.
		expect(upsertOrgBilling).not.toHaveBeenCalled();
	});

	it("hands the event time to the guarded AI write too", async () => {
		vi.mocked(aiTierForPriceId).mockReturnValue("ai_plus");
		const eventAt = new Date("2026-10-01T12:00:07Z");
		await syncSubscriptionToBilling(sub([flat], { status: "active" }), { eventAt });
		expect(applyAiSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ aiStripeSubscriptionId: "sub_1", eventAt }),
		);
	});

	it("a refused write sends no welcome — the org is not on this subscription", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.mocked(writeSubscriptionToBilling).mockResolvedValueOnce({
			applied: false,
			before: { subscriptionId: "sub_y", status: "active", currentPeriodEnd: null },
		});
		vi.mocked(claimPlanWelcome).mockClear();

		const outcome = await syncSubscriptionToBilling(sub([flat], { status: "active" }), {
			eventAt: new Date("2026-10-01T12:00:09Z"),
		});

		expect(outcome).toBe("ignored");
		expect(claimPlanWelcome).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("not applied to org org_1"));
		warn.mockRestore();
	});
	it("a failed welcome email never fails the sync, and is logged with the org under `err`", async () => {
		const boom = new Error("smtp down");
		vi.mocked(writeSubscriptionToBilling).mockResolvedValueOnce({
			applied: true,
			before: { subscriptionId: "sub_1", status: "active", currentPeriodEnd: null },
		});
		vi.mocked(claimPlanWelcome).mockResolvedValueOnce(true);
		vi.mocked(sendPlanWelcomeEmail).mockRejectedValueOnce(boom);
		const logged = vi.spyOn(log, "error").mockImplementation(() => {});

		const outcome = await syncSubscriptionToBilling(sub([flat], { status: "active" }), {
			eventAt: new Date("2026-10-01T12:00:10Z"),
		});

		expect(outcome).toBe("applied");
		expect(logged).toHaveBeenCalledWith("[stripe] plan-welcome email failed for org_1", { org_id: "org_1", err: boom });
		logged.mockRestore();
	});
	// ── ADR 0004 D6b: a write that REPLACED a live slot is reported, for every caller of the sync ─────

	/** Makes the next guarded write apply over `before`. */
	function appliesOver(before: PlanSlotBefore): void {
		vi.mocked(writeSubscriptionToBilling).mockResolvedValueOnce({ applied: true, before });
	}

	it("D6b: a paid subscription that replaced a past_due one raises one two-live alert, the new one its subject", async () => {
		vi.mocked(alertOperator).mockClear();
		appliesOver({ subscriptionId: "sub_y", status: "past_due", currentPeriodEnd: null });
		await syncSubscriptionToBilling(sub([flat], { status: "active" }));
		expect(alertOperator).toHaveBeenCalledTimes(1);
		const [alert] = vi.mocked(alertOperator).mock.calls[0] ?? [];
		expect(alert?.subject).toEqual({ type: "stripe_subscription", id: "sub_1" });
		expect(alert?.summary).toContain("sub_y");
		expect(alert?.summary).not.toMatch(/purchase flow cancelled/);
	});

	it("D6b: replacing a live, unexpired off-Stripe grant alerts; a lapsed grant, a canceled row or the same subscription does not", async () => {
		vi.mocked(alertOperator).mockClear();
		appliesOver({ subscriptionId: null, status: "active", currentPeriodEnd: new Date(Date.now() + 86_400_000) });
		await syncSubscriptionToBilling(sub([flat], { status: "active" }));
		expect(alertOperator).toHaveBeenCalledTimes(1);
		expect(vi.mocked(alertOperator).mock.calls[0]?.[0].summary).toContain("off-Stripe grant");

		appliesOver({ subscriptionId: null, status: "active", currentPeriodEnd: new Date(Date.now() - 86_400_000) });
		await syncSubscriptionToBilling(sub([flat], { status: "active" }));
		appliesOver({ subscriptionId: "sub_y", status: "canceled", currentPeriodEnd: null });
		await syncSubscriptionToBilling(sub([flat], { status: "active" }));
		appliesOver({ subscriptionId: "sub_1", status: "past_due", currentPeriodEnd: null });
		await syncSubscriptionToBilling(sub([flat], { status: "active" }));
		expect(alertOperator).toHaveBeenCalledTimes(1);
	});

	it("D6b: a REFUSED write beside a live subscription raises nothing here (R2 is the webhook's)", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.mocked(alertOperator).mockClear();
		vi.mocked(writeSubscriptionToBilling).mockResolvedValueOnce({
			applied: false,
			before: { subscriptionId: "sub_y", status: "past_due", currentPeriodEnd: null },
		});
		await syncSubscriptionToBilling(sub([flat], { status: "past_due" }));
		expect(alertOperator).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("tells `onPlanWrite` what the guarded org-plan write reported, and only for an org-plan write", async () => {
		const before: PlanSlotBefore = { subscriptionId: "sub_y", status: "active", currentPeriodEnd: null };
		vi.mocked(writeSubscriptionToBilling).mockResolvedValueOnce({ applied: false, before });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const onPlanWrite = vi.fn();
		await syncSubscriptionToBilling(sub([flat], { status: "active" }), { onPlanWrite });
		expect(onPlanWrite).toHaveBeenCalledWith({ applied: false, before });

		onPlanWrite.mockClear();
		vi.mocked(aiTierForPriceId).mockReturnValue("ai_plus");
		await syncSubscriptionToBilling(sub([flat], { status: "active" }), { onPlanWrite });
		await syncSubscriptionToBilling(sub([flat], { metadata: {} }), { onPlanWrite });
		expect(onPlanWrite).not.toHaveBeenCalled();
		warn.mockRestore();
	});
});

// ── The Price's own tag decides, so a subscription on an EARLIER price is never misread ─────────────
//
// `stripe:setup` replaces a price whose amount changes: the new one takes the lookup key and the env id,
// and every existing subscription stays on the old one. The env map cannot place that old price. These
// cases pin what the sync does with it: a tagged old price keeps its line, an untagged one on a LIVE
// subscription leaves the row alone and tells an operator, and an AI price is never an org plan.
describe("price metadata (alethia_line)", () => {
	/** A licensed subscription item on `priceId`, tagged with `line` when one is given. */
	function lineItem(priceId: string, line?: string): Stripe.SubscriptionItem {
		return {
			id: `si_${priceId}`,
			quantity: 2,
			current_period_end: 1_800_000_000,
			price: {
				id: priceId,
				recurring: { usage_type: "licensed" },
				metadata: line ? { alethia_line: line, alethia_catalog_version: "1" } : {},
			},
		} as unknown as Stripe.SubscriptionItem;
	}

	/** A subscription for `org_1` over one item. */
	function sub(item: Stripe.SubscriptionItem, over: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
		return {
			id: "sub_old",
			status: "active",
			customer: "cus_1",
			metadata: { organization_id: "org_1" },
			items: { data: [item] },
			...over,
		} as unknown as Stripe.Subscription;
	}

	beforeEach(() => {
		// The env names only TODAY's prices: none of the old ones below.
		vi.mocked(planForPriceId).mockImplementation((id) => (id === "price_pro_now" ? "pro" : null));
		vi.mocked(aiTierForPriceId).mockImplementation((id) => (id === "price_ai_plus_now" ? "ai_plus" : null));
		vi.mocked(writeSubscriptionToBilling).mockClear();
		vi.mocked(applyAiSubscriptionToBilling).mockClear();
		vi.mocked(alertOperator).mockClear();
	});

	it("an old Pro price WITH the tag stays Pro", async () => {
		const outcome = await syncSubscriptionToBilling(sub(lineItem("price_pro_2026_01", "pro")));
		expect(outcome).toBe("applied");
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId: "org_1", plan: "pro", status: "active", seats: 2 }),
		);
		expect(alertOperator).not.toHaveBeenCalled();
	});

	it("an untagged price the env still names resolves through the env (the fallback)", async () => {
		await syncSubscriptionToBilling(sub(lineItem("price_pro_now")));
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(expect.objectContaining({ plan: "pro" }));
	});

	it("an old price WITHOUT the tag on a live subscription: `unplaced`, the row is left alone and an operator is told", async () => {
		const outcome = await syncSubscriptionToBilling(sub(lineItem("price_pro_2026_01")));
		expect(outcome).toBe("unplaced");
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
		expect(applyAiSubscriptionToBilling).not.toHaveBeenCalled();
		expect(alertOperator).toHaveBeenCalledTimes(1);
		const [alert] = vi.mocked(alertOperator).mock.calls[0] ?? [];
		expect(alert?.subject).toEqual({ type: "stripe_subscription", id: "sub_old" });
		expect(alert?.summary).toContain("price_pro_2026_01");
		expect(alert?.summary).toContain("billing:resync sub_old");
		// Once per (subscription, price): the emit latch, not the rule's throttle, holds back the repeats.
		expect(alert?.once).toBe(unplacedAlertKey("sub_old", "price_pro_2026_01"));
	});

	it("repeated events for one subscription and price carry the SAME once-only key; another price gets its own", async () => {
		await syncSubscriptionToBilling(sub(lineItem("price_pro_2026_01")));
		await syncSubscriptionToBilling(sub(lineItem("price_pro_2026_01"), { status: "trialing" }));
		await syncSubscriptionToBilling(sub(lineItem("price_pro_2025_06")));
		const keys = vi.mocked(alertOperator).mock.calls.map(([a]) => a.once);
		expect(keys).toEqual([
			"unplaced-price:sub_old:price_pro_2026_01",
			"unplaced-price:sub_old:price_pro_2026_01",
			"unplaced-price:sub_old:price_pro_2025_06",
		]);
	});

	it.each(["trialing", "active"] as const)("an unplaced price while %s writes nothing", async (status) => {
		expect(await syncSubscriptionToBilling(sub(lineItem("price_unknown"), { status }))).toBe("unplaced");
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
	});

	it.each([
		["past_due", "past_due"],
		["unpaid", "past_due"],
		["paused", "none"],
		["incomplete", "none"],
		["incomplete_expired", "canceled"],
	] as const)("an unplaced price while %s still writes community (nothing paid is held)", async (status, stored) => {
		expect(await syncSubscriptionToBilling(sub(lineItem("price_unknown"), { status }))).toBe("applied");
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(expect.objectContaining({ plan: "community", status: stored }));
		expect(alertOperator).not.toHaveBeenCalled();
	});

	it("an untagged old flat price beside a meter, the meter listed FIRST: unplaced, never placed from the meter", async () => {
		const meterFirst = sub(lineItem("price_pro_2026_01"), {
			items: {
				data: [
					{
						id: "si_meter",
						price: { id: "price_meter_old", recurring: { usage_type: "metered" }, metadata: { alethia_line: "runner_minutes" } },
					},
					lineItem("price_pro_2026_01"),
				],
			},
		} as unknown as Partial<Stripe.Subscription>);
		expect(await syncSubscriptionToBilling(meterFirst)).toBe("unplaced");
		expect(vi.mocked(alertOperator).mock.calls[0]?.[0].summary).toContain("price_pro_2026_01");
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
	});

	it("an unknown price on a subscription that has ENDED still writes community: nothing is being paid for", async () => {
		await syncSubscriptionToBilling(sub(lineItem("price_unknown"), { status: "canceled" }));
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ plan: "community", status: "canceled" }),
		);
		expect(alertOperator).not.toHaveBeenCalled();
	});

	it("metadata.plan still decides a custom-priced subscription, with no alert", async () => {
		await syncSubscriptionToBilling(
			sub(lineItem("price_custom"), { metadata: { organization_id: "org_1", plan: "enterprise" } }),
		);
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(expect.objectContaining({ plan: "enterprise" }));
		expect(alertOperator).not.toHaveBeenCalled();
	});

	it("an old AI price WITH the tag is AI: it goes to the AI columns and never touches the org plan", async () => {
		const outcome = await syncSubscriptionToBilling(sub(lineItem("price_ai_max_2026_01", "ai_max")));
		expect(outcome).toBe("applied");
		expect(applyAiSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId: "org_1", aiTier: "ai_max", aiStripeSubscriptionId: "sub_old" }),
		);
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
	});

	// ORDER: an exact configured price id decides first; the tag places only a price the env does not name.
	it("an exact env match decides over the tag: the configured Enterprise price is Enterprise even if tagged pro", () => {
		vi.mocked(planForPriceId).mockImplementation((id) => (id === "price_ent_now" ? "enterprise" : null));
		expect(planForPrice({ id: "price_ent_now", metadata: { alethia_line: "pro" } })).toBe("enterprise");
		expect(aiTierForPrice({ id: "price_ent_now", metadata: { alethia_line: "ai_plus" } })).toBeNull();
	});

	it("a tag that disagrees with an env match of the OTHER kind places nothing", () => {
		// The env sells this id as AI Plus; a `pro` tag on it is not a plan, and is still AI.
		expect(planForPrice({ id: "price_ai_plus_now", metadata: { alethia_line: "pro" } })).toBeNull();
		expect(aiTierForPrice({ id: "price_ai_plus_now", metadata: { alethia_line: "pro" } })).toBe("ai_plus");
		// The env sells this id as Pro; an `ai_max` tag on it is not AI, and it is still Pro.
		expect(aiTierForPrice({ id: "price_pro_now", metadata: { alethia_line: "ai_max" } })).toBeNull();
		expect(planForPrice({ id: "price_pro_now", metadata: { alethia_line: "ai_max" } })).toBe("pro");
	});

	it("for a price the env does not name, the tag decides, and a meter or AI tag is not a plan", () => {
		expect(planForPrice({ id: "x", metadata: { alethia_line: "pro" } })).toBe("pro");
		expect(planForPrice({ id: "x", metadata: { alethia_line: "runner_minutes" } })).toBeNull();
		expect(planForPrice({ id: "x", metadata: { alethia_line: "ai_plus" } })).toBeNull();
		expect(aiTierForPrice({ id: "x", metadata: { alethia_line: "ai_max" } })).toBe("ai_max");
		expect(aiTierForPrice({ id: "x", metadata: { alethia_line: "pro" } })).toBeNull();
	});

	it.each(["pro_v9", "", "Pro", "enterprise", "unmanaged"])("tag value %j is not a line: it reads as untagged", (tag) => {
		expect(planForPrice({ id: "price_pro_now", metadata: { alethia_line: tag } })).toBe("pro");
		expect(planForPrice({ id: "x", metadata: { alethia_line: tag } })).toBeNull();
		expect(aiTierForPrice({ id: "x", metadata: { alethia_line: tag } })).toBeNull();
	});

	it("a custom Enterprise price tagged `pro` by mistake still follows metadata.plan when the subscription carries it", async () => {
		await syncSubscriptionToBilling(
			sub(lineItem("price_custom_ent", "pro"), { metadata: { organization_id: "org_1", plan: "enterprise" } }),
		);
		expect(writeSubscriptionToBilling).toHaveBeenCalledWith(expect.objectContaining({ plan: "enterprise" }));
	});

	it("an old untagged AI price on the AI subscription: never an org-plan write; live keeps the tier and alerts", async () => {
		const ai = sub(lineItem("price_ai_plus_2026_01"), {
			metadata: { organization_id: "org_1", product_type: "ai_subscription" },
		});
		expect(await syncSubscriptionToBilling(ai)).toBe("unplaced");
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
		expect(applyAiSubscriptionToBilling).not.toHaveBeenCalled();
		expect(alertOperator).toHaveBeenCalledTimes(1);
		expect(isOrgPlanSubscription(ai)).toBe(false);
	});

	it("the same AI subscription once ended lapses to ai_free, still without touching the org plan", async () => {
		const ended = sub(lineItem("price_ai_plus_2026_01"), {
			status: "canceled",
			metadata: { organization_id: "org_1", product_type: "ai_subscription" },
		});
		expect(await syncSubscriptionToBilling(ended)).toBe("applied");
		expect(applyAiSubscriptionToBilling).toHaveBeenCalledWith(
			expect.objectContaining({ aiTier: "ai_free", aiSubscriptionStatus: "canceled" }),
		);
		expect(writeSubscriptionToBilling).not.toHaveBeenCalled();
		expect(alertOperator).not.toHaveBeenCalled();
	});

	it("isOrgPlanSubscription reads the tag: an old tagged AI price is not a plan, an old tagged Pro price is", () => {
		expect(isOrgPlanSubscription(sub(lineItem("price_ai_max_2026_01", "ai_max")))).toBe(false);
		expect(isOrgPlanSubscription(sub(lineItem("price_pro_2026_01", "pro")))).toBe(true);
	});

	// The lookup key (lib/billing/price-keys.ts) places an UNTAGGED price the env does not name.
	it("an untagged price the env does not name is placed by its lookup key, sell-now or versioned", () => {
		expect(planForPrice({ id: "x", metadata: {}, lookup_key: "alethia_pro_monthly" })).toBe("pro");
		expect(planForPrice({ id: "x", metadata: {}, lookup_key: "alethia_pro_monthly__v1" })).toBe("pro");
		expect(aiTierForPrice({ id: "x", metadata: {}, lookup_key: "alethia_ai_max_monthly__v1" })).toBe("ai_max");
		expect(planForPrice({ id: "x", metadata: {}, lookup_key: "alethia_runner_minutes_pro" })).toBeNull();
		expect(aiTierForPrice({ id: "x", metadata: {}, lookup_key: "alethia_pro_monthly" })).toBeNull();
	});

	it("the tag decides over the key, and the env over both", () => {
		expect(planForPrice({ id: "x", metadata: { alethia_line: "ai_plus" }, lookup_key: "alethia_pro_monthly" })).toBeNull();
		expect(aiTierForPrice({ id: "x", metadata: { alethia_line: "ai_plus" }, lookup_key: "alethia_pro_monthly" })).toBe(
			"ai_plus",
		);
		// `unmanaged` is a tag: a key on that price does not make it a line.
		expect(planForPrice({ id: "x", metadata: { alethia_line: "unmanaged" }, lookup_key: "alethia_pro_monthly" })).toBeNull();
		expect(planForPrice({ id: "price_ai_plus_now", metadata: {}, lookup_key: "alethia_pro_monthly" })).toBeNull();
		expect(aiTierForPrice({ id: "price_pro_now", metadata: {}, lookup_key: "alethia_ai_max_monthly" })).toBeNull();
	});

	it.each(["alethia_pro_monthly__v", "alethia_pro_monthly_v1", "alethia_pro_monthly__v1/x", "pro_special", null])(
		"lookup key %j is not a platform key: an untagged price stays unplaced",
		(key) => {
			expect(planForPrice({ id: "x", metadata: {}, lookup_key: key })).toBeNull();
			expect(aiTierForPrice({ id: "x", metadata: {}, lookup_key: key })).toBeNull();
		},
	);
});
