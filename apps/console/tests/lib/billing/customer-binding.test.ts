// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/billing/customer-binding.ts: which org a Stripe event may act on, decided from the org's own stored
// customer, and how an event that is not acted on is recorded. The reads are an injected fake; the alert
// is observed at `emitAlertEvent`, through the real operator-alert module.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEvent: vi.fn(async () => 1) }));
vi.mock("@/lib/observability/metrics", async (importActual) => ({
	...(await importActual<typeof import("@/lib/observability/metrics")>()),
	recordBillingEventNotApplied: vi.fn(),
}));

import { emitAlertEvent } from "@/lib/alerts/emit";
import {
	bindEventToOrg,
	type CustomerBindingPort,
	isBound,
	notAppliedAlertKey,
	recordNotApplied,
} from "@/lib/billing/customer-binding";
import { log } from "@/lib/observability/log";
import { recordBillingEventNotApplied } from "@/lib/observability/metrics";

/** A create-a-team setup record: the server's own record of a purchase it minted. */
interface SetupRecord {
	subscriptionId: string;
	customerId: string;
	orgId: string | null;
}

/** A fake port over each org's stored customer and the server's setup records. */
function port(stored: Record<string, string | null>, setups: SetupRecord[] = []): CustomerBindingPort {
	return {
		storedCustomer: vi.fn(async (orgId: string) => stored[orgId] ?? null),
		setupNames: vi.fn(
			async (input: { orgId: string; subscriptionId: string; customerId: string }) =>
				setups.some(
					(s) =>
						s.subscriptionId === input.subscriptionId &&
						s.customerId === input.customerId &&
						(s.orgId === null || s.orgId === input.orgId),
				),
		),
	};
}

describe("bindEventToOrg", () => {
	it("applies an event for the organisation's own customer", async () => {
		const p = port({ org_1: "cus_1" });
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_1", subscriptionId: "sub_1" })).toBe("own");
		expect(p.setupNames).not.toHaveBeenCalled();
	});

	it("ignores an event for another customer", async () => {
		const p = port({ org_1: "cus_1" });
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_2", subscriptionId: "sub_1" })).toBe(
			"other_customer",
		);
	});

	it("refuses to re-link an organisation to a different customer, even with a purchase record for that customer", async () => {
		const p = port({ org_1: "cus_1" }, [{ subscriptionId: "sub_2", customerId: "cus_2", orgId: "org_1" }]);
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_2", subscriptionId: "sub_2" })).toBe(
			"other_customer",
		);
		expect(p.setupNames).not.toHaveBeenCalled();
	});

	it("links an organisation with no customer through the server's own purchase record for it", async () => {
		const p = port({}, [{ subscriptionId: "sub_1", customerId: "cus_1", orgId: "org_1" }]);
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_1", subscriptionId: "sub_1" })).toBe(
			"first_link",
		);
	});

	it("links through a purchase record that names no organisation yet", async () => {
		const p = port({ org_1: null }, [{ subscriptionId: "sub_1", customerId: "cus_1", orgId: null }]);
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_1", subscriptionId: "sub_1" })).toBe(
			"first_link",
		);
	});

	it("ignores an event for an organisation with no customer and no purchase record of ours", async () => {
		const p = port({}, [
			// A record for another org, one for another customer, and one for another subscription.
			{ subscriptionId: "sub_1", customerId: "cus_1", orgId: "org_2" },
			{ subscriptionId: "sub_1", customerId: "cus_9", orgId: "org_1" },
			{ subscriptionId: "sub_9", customerId: "cus_1", orgId: "org_1" },
		]);
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_1", subscriptionId: "sub_1" })).toBe("no_link");
	});

	it("ignores an event with no subscription for an organisation with no customer", async () => {
		const p = port({});
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: "cus_1", subscriptionId: null })).toBe("no_link");
		expect(p.setupNames).not.toHaveBeenCalled();
	});

	it("ignores an event that names no customer", async () => {
		const p = port({ org_1: "cus_1" });
		expect(await bindEventToOrg(p, { orgId: "org_1", customerId: null, subscriptionId: "sub_1" })).toBe("no_link");
		expect(p.storedCustomer).not.toHaveBeenCalled();
	});

	it("a read that fails throws, so the event fails and is redelivered", async () => {
		const p = port({});
		vi.mocked(p.storedCustomer).mockRejectedValueOnce(new Error("db down"));
		await expect(bindEventToOrg(p, { orgId: "org_1", customerId: "cus_1", subscriptionId: "sub_1" })).rejects.toThrow(
			"db down",
		);
	});

	it("only own and first_link act", () => {
		expect(isBound("own")).toBe(true);
		expect(isBound("first_link")).toBe(true);
		expect(isBound("other_customer")).toBe(false);
		expect(isBound("no_link")).toBe(false);
	});
});

describe("recordNotApplied", () => {
	const base = {
		eventId: "evt_1",
		eventType: "customer.subscription.updated",
		orgId: "org_1",
		customerId: "cus_2",
		objectId: "sub_1",
		binding: "other_customer" as const,
	};

	beforeEach(() => {
		vi.mocked(emitAlertEvent).mockClear();
		vi.mocked(recordBillingEventNotApplied).mockClear();
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = "org_platform";
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
		vi.restoreAllMocks();
	});

	it("a test-mode event is logged and counted, and pages nobody", async () => {
		const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
		await recordNotApplied({ ...base, livemode: false });
		expect(warned).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ event: "billing.webhook.not_own_customer", org_id: "org_1", binding: "other_customer" }),
		);
		expect(recordBillingEventNotApplied).toHaveBeenCalledWith({
			provider: "stripe",
			reason: "other_customer",
			livemode: false,
		});
		expect(emitAlertEvent).not.toHaveBeenCalled();
	});

	it("a live-mode event is also raised to the operator, once per object and organisation", async () => {
		vi.spyOn(log, "warn").mockImplementation(() => {});
		await recordNotApplied({ ...base, livemode: true });
		expect(recordBillingEventNotApplied).toHaveBeenCalledWith({
			provider: "stripe",
			reason: "other_customer",
			livemode: true,
		});
		expect(emitAlertEvent).toHaveBeenCalledTimes(1);
		expect(emitAlertEvent).toHaveBeenCalledWith(
			"org_platform",
			"system.platform.payment_needs_support",
			expect.objectContaining({ resource_type: "stripe_customer", resource_id: "cus_2" }),
			{ once: notAppliedAlertKey("sub_1", "org_1") },
		);
	});

	it("a failing counter never fails the event", async () => {
		vi.spyOn(log, "warn").mockImplementation(() => {});
		vi.mocked(recordBillingEventNotApplied).mockImplementationOnce(() => {
			throw new Error("meter down");
		});
		await expect(recordNotApplied({ ...base, livemode: false })).resolves.toBeUndefined();
	});
});
