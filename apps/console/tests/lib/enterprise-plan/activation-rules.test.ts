// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The pure rules of Enterprise activation (#8081): the link, its states and windows, who may activate
// for which organization, the plan label, the Pro credit, a pilot's extension, the order form's shape,
// and the VAT outcome.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));

import { billingDetailsInput, mayActivateFor, orgPlanLabel, vatOutcome } from "@/lib/enterprise-plan/activate";
import { createActivationInput, extendedPilotEnd, extendPilotInput } from "@/lib/enterprise-plan/activations";
import { DAY_MS } from "@/lib/enterprise-plan/constants";
import {
	activationLinkMatches,
	activationLinkPath,
	activationLinkToken,
	parseActivationLink,
} from "@/lib/enterprise-plan/link";
import { looksLikePdf, ORDER_FORM_KEY, orderFormUploadRefusal } from "@/lib/enterprise-plan/order-forms";
import {
	type ActivationBillingRow,
	livePlanSubscription,
	previousPlanOf,
	proCredit,
	rowHoldsActivationPlan,
} from "@/lib/enterprise-plan/plan";
import { linkState, planEndOf } from "@/lib/enterprise-plan/records";
import { pilotGraceOver } from "@/lib/enterprise-plan/sweep";

const ID = "33333333-3333-4333-8333-333333333333";
const SECRET = "test-secret-at-least-32-characters-long";
const NOW = new Date("2026-11-28T12:00:00.000Z");

/** A billing row, overridden by `over`. */
function row(over: Partial<ActivationBillingRow> = {}): ActivationBillingRow {
	return {
		plan: "team",
		status: "active",
		seats: 4,
		currentPeriodEnd: new Date("2026-12-15T00:00:00.000Z"),
		stripeCustomerId: null,
		stripeSubscriptionId: null,
		paddleSubscriptionId: null,
		...over,
	};
}

describe("the activation link", () => {
	it("round-trips and matches only its own generation", () => {
		const token = activationLinkToken(ID, 1, SECRET);
		const parsed = parseActivationLink(token);
		expect(parsed?.activationId).toBe(ID);
		if (!parsed) throw new Error("did not parse");
		expect(activationLinkMatches(parsed, 1, SECRET)).toBe(true);
		expect(activationLinkMatches(parsed, 2, SECRET)).toBe(false);
		expect(activationLinkMatches(parsed, 1, `${SECRET}x`)).toBe(false);
	});

	it("refuses anything not shaped like a link", () => {
		for (const bad of ["", ID, `${ID}.`, `not-a-uuid.${"a".repeat(43)}`, `${ID}.${"a".repeat(42)}`, `${ID}.${"*".repeat(43)}`]) {
			expect(parseActivationLink(bad)).toBeNull();
		}
	});

	it("does not match a MAC made for another activation", () => {
		const other = "44444444-4444-4444-8444-444444444444";
		const mac = activationLinkToken(other, 1, SECRET).split(".")[1];
		const forged = parseActivationLink(`${ID}.${mac}`);
		if (!forged) throw new Error("did not parse");
		expect(activationLinkMatches(forged, 1, SECRET)).toBe(false);
	});

	it("opens /enterprise/activate with the token in the fragment, never the path", () => {
		expect(activationLinkPath(activationLinkToken(ID, 1, SECRET))).toMatch(/^\/enterprise\/activate#token=[0-9a-f-]+\.[A-Za-z0-9_-]+$/);
	});
});

describe("linkState and planEndOf", () => {
	const later = new Date(NOW.getTime() + DAY_MS);
	it("reads expiry from the time, and use from the state", () => {
		expect(linkState({ state: "sent", linkExpiresAt: later }, NOW)).toBe("usable");
		expect(linkState({ state: "sent", linkExpiresAt: NOW }, NOW)).toBe("expired");
		expect(linkState({ state: "scheduled", linkExpiresAt: later }, NOW)).toBe("used");
		expect(linkState({ state: "active", linkExpiresAt: NOW }, NOW)).toBe("used");
		expect(linkState({ state: "revoked", linkExpiresAt: later }, NOW)).toBe("revoked");
	});

	it("adds 30 days of grace to a contract and 7 to a pilot", () => {
		const end = new Date("2027-11-27T00:00:00.000Z");
		expect(planEndOf({ kind: "contract", termEnd: end })?.toISOString()).toBe("2027-12-27T00:00:00.000Z");
		expect(planEndOf({ kind: "pilot", termEnd: end })?.toISOString()).toBe("2027-12-04T00:00:00.000Z");
		expect(planEndOf({ kind: "pilot", termEnd: null })).toBeNull();
	});

	it("ends a pilot's grace seven days after its end", () => {
		const end = new Date(NOW.getTime() - 7 * DAY_MS);
		expect(pilotGraceOver({ kind: "pilot", termEnd: end }, NOW)).toBe(true);
		expect(pilotGraceOver({ kind: "pilot", termEnd: new Date(end.getTime() + 1) }, NOW)).toBe(false);
	});
});

describe("who may activate for an organization", () => {
	it("needs the owner of an org the contact chose", () => {
		expect(mayActivateFor("owner", "contact")).toBe(true);
		expect(mayActivateFor("admin", "contact")).toBe(false);
	});

	it("admits an owner or admin of an org staff bound", () => {
		expect(mayActivateFor("owner", "staff")).toBe(true);
		expect(mayActivateFor("admin", "staff")).toBe(true);
		expect(mayActivateFor("operator", "staff")).toBe(false);
		expect(mayActivateFor(null, "staff")).toBe(false);
	});
});

describe("livePlanSubscription and orgPlanLabel", () => {
	it("names a live Paddle or Stripe subscription, never a dead one", () => {
		expect(livePlanSubscription(row({ paddleSubscriptionId: "sub_1" }))).toEqual({ provider: "paddle", subscriptionId: "sub_1" });
		expect(livePlanSubscription(row({ stripeSubscriptionId: "sub_s", status: "past_due" }))).toEqual({
			provider: "stripe",
			subscriptionId: "sub_s",
		});
		expect(livePlanSubscription(row({ paddleSubscriptionId: "sub_1", status: "canceled" }))).toBeNull();
		expect(livePlanSubscription(row())).toBeNull();
		expect(livePlanSubscription(null)).toBeNull();
	});

	it("labels the plan as the screens name it", () => {
		expect(orgPlanLabel(null, NOW)).toBe("hobby");
		expect(orgPlanLabel(row(), NOW)).toBe("pro");
		expect(orgPlanLabel(row({ plan: "enterprise" }), NOW)).toBe("enterprise");
		expect(orgPlanLabel(row({ currentPeriodEnd: new Date(NOW.getTime() - 1) }), NOW)).toBe("hobby");
		expect(orgPlanLabel(row({ status: "canceled" }), NOW)).toBe("hobby");
		// A subscription's renewal date is the provider's, so a stale end does not read as lapsed.
		expect(orgPlanLabel(row({ paddleSubscriptionId: "s", currentPeriodEnd: new Date(NOW.getTime() - 1) }), NOW)).toBe("pro");
	});
});

describe("rowHoldsActivationPlan and previousPlanOf", () => {
	const end = new Date("2027-01-01T00:00:00.000Z");
	it("holds only the activation's own Enterprise, by its end", () => {
		expect(rowHoldsActivationPlan(row({ plan: "enterprise", currentPeriodEnd: end }), end)).toBe(true);
		expect(rowHoldsActivationPlan(row({ plan: "enterprise", currentPeriodEnd: new Date(end.getTime() + 1) }), end)).toBe(false);
		expect(rowHoldsActivationPlan(row({ currentPeriodEnd: end }), end)).toBe(false);
		expect(rowHoldsActivationPlan(row({ plan: "enterprise", currentPeriodEnd: end, paddleSubscriptionId: "s" }), end)).toBe(false);
		expect(rowHoldsActivationPlan(null, end)).toBe(false);
	});

	it("remembers the plan a pilot returns to, or that there was none", () => {
		expect(previousPlanOf(null)).toEqual({ hadRow: false, plan: "community", status: "none", seats: null, currentPeriodEnd: null });
		expect(previousPlanOf(row())).toEqual({
			hadRow: true,
			plan: "team",
			status: "active",
			seats: 4,
			currentPeriodEnd: "2026-12-15T00:00:00.000Z",
		});
	});
});

describe("proCredit", () => {
	const period = {
		start: new Date("2026-11-15T00:00:00.000Z"),
		end: new Date("2026-12-15T00:00:00.000Z"),
		subtotalMinor: 7200,
		currency: "EUR",
	};

	it("credits the unused share of the paid period, rounded down", () => {
		const credit = proCredit(new Date("2026-11-30T00:00:00.000Z"), period, null);
		expect(credit).toEqual({
			days: 15,
			periodStart: "2026-11-15T00:00:00.000Z",
			periodEnd: "2026-12-15T00:00:00.000Z",
			amountMinor: 3600,
			currency: "EUR",
		});
	});

	it("records the days without an amount when no paid period is mirrored", () => {
		expect(proCredit(new Date("2026-12-01T00:00:00.000Z"), null, period.end)).toEqual({
			days: 14,
			periodStart: null,
			periodEnd: "2026-12-15T00:00:00.000Z",
			amountMinor: null,
			currency: null,
		});
	});

	it("is nothing when the period ends at or before the start", () => {
		expect(proCredit(period.end, period, null)).toBeNull();
		expect(proCredit(NOW, null, null)).toBeNull();
	});
});

describe("extendedPilotEnd", () => {
	const start = new Date("2026-11-01T00:00:00.000Z");
	it("extends from the end, or from now during grace", () => {
		const end = new Date("2026-12-01T00:00:00.000Z");
		expect(extendedPilotEnd(start, end, 14, NOW)?.termEnd.toISOString()).toBe("2026-12-15T00:00:00.000Z");
		const graceEnd = new Date("2026-11-25T00:00:00.000Z");
		expect(extendedPilotEnd(start, graceEnd, 7, NOW)?.termEnd.toISOString()).toBe("2026-12-05T12:00:00.000Z");
	});

	it("refuses a pilot longer than 90 days in all", () => {
		const end = new Date("2027-01-20T00:00:00.000Z");
		expect(extendedPilotEnd(start, end, 30, NOW)).toBeNull();
	});
});

describe("the create and extend inputs", () => {
	const contract = {
		kind: "contract",
		contactEmail: "Jordan@Halden.eu",
		seats: 25,
		termStart: "2026-11-28T00:00:00.000Z",
		termEnd: "2027-11-27T00:00:00.000Z",
		orderForm: { key: `order-forms/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.pdf`, reference: "AL-2026-0142", countersignedAt: "2026-11-26T00:00:00.000Z" },
	};

	it("lower-cases the contact", () => {
		expect(createActivationInput.parse(contract).contactEmail).toBe("jordan@halden.eu");
	});

	it("keeps pilots to 14–30 days and needs an order form of our own for a contract", () => {
		const pilot = { kind: "pilot", contactEmail: "jordan@halden.eu", seats: 25 };
		expect(createActivationInput.safeParse({ ...pilot, pilotDays: 14 }).success).toBe(true);
		expect(createActivationInput.safeParse({ ...pilot, pilotDays: 13 }).success).toBe(false);
		expect(createActivationInput.safeParse({ ...pilot, pilotDays: 31 }).success).toBe(false);
		expect(createActivationInput.safeParse({ ...contract, orderForm: { ...contract.orderForm, key: "support/x.pdf" } }).success).toBe(false);
		expect(createActivationInput.safeParse({ ...contract, orderForm: undefined }).success).toBe(false);
	});

	it("extends by 1–30 days and nothing else", () => {
		expect(extendPilotInput.safeParse({ days: 7 }).success).toBe(true);
		expect(extendPilotInput.safeParse({ days: 0 }).success).toBe(false);
		expect(extendPilotInput.safeParse({ days: 7, termEnd: "x" }).success).toBe(false);
	});
});

describe("the order form", () => {
	const pdf = new TextEncoder().encode("%PDF-1.7\n...");
	it("accepts a PDF and refuses anything else", () => {
		expect(looksLikePdf(pdf)).toBe(true);
		expect(orderFormUploadRefusal(pdf)).toBeNull();
		expect(orderFormUploadRefusal(new Uint8Array())).toBe("empty");
		expect(orderFormUploadRefusal(new TextEncoder().encode("<html>"))).toBe("not_pdf");
		expect(orderFormUploadRefusal(new Uint8Array(10 * 1024 * 1024 + 1))).toBe("too_large");
	});

	it("names only keys it minted", () => {
		expect(ORDER_FORM_KEY.test(`order-forms/${ID}.pdf`)).toBe(true);
		expect(ORDER_FORM_KEY.test(`order-forms/../${ID}.pdf`)).toBe(false);
		expect(ORDER_FORM_KEY.test(`support/${ID}.pdf`)).toBe(false);
	});
});

describe("billing details and VAT", () => {
	const billing = { contactName: "Jordan Ellis", email: "ap@halden.eu", legalEntity: "Halden Logistics BV", country: "nl" };

	it("upper-cases the country and refuses a broken line", () => {
		expect(billingDetailsInput.parse(billing).country).toBe("NL");
		expect(billingDetailsInput.safeParse({ ...billing, legalEntity: "Halden\nBV" }).success).toBe(false);
		expect(billingDetailsInput.safeParse({ ...billing, country: "Netherlands" }).success).toBe(false);
	});

	it("needs no VAT number, and keeps a non-EU one unchecked", async () => {
		const check = vi.fn();
		expect(await vatOutcome("NL", null, check)).toEqual({ ok: true, vatNumber: null, vat: { status: "not_applicable" } });
		expect(await vatOutcome("GB", "GB123456789", check)).toEqual({ ok: true, vatNumber: "GB123456789", vat: { status: "not_applicable" } });
		expect(check).not.toHaveBeenCalled();
	});

	it("refuses an EU number VIES does not list, or one not formatted for the country", async () => {
		const invalid = vi.fn(async () => ({ status: "invalid" as const, checkedAt: NOW }));
		expect(await vatOutcome("NL", "NL123456789B01", invalid)).toEqual({ ok: false });
		expect(await vatOutcome("NL", "DE123456789", invalid)).toEqual({ ok: false });
	});

	it("records a VIES answer, and admits an unavailable register", async () => {
		const valid = vi.fn(async () => ({ status: "valid" as const, name: null, address: null, requestIdentifier: "WAPIAAAA", checkedAt: NOW }));
		expect(await vatOutcome("NL", "nl 1234.567.89B01", valid)).toEqual({
			ok: true,
			vatNumber: "NL123456789B01",
			vat: { status: "valid", requestIdentifier: "WAPIAAAA", checkedAt: NOW.toISOString() },
		});
		const down = vi.fn(async () => ({ status: "unavailable" as const, reason: "MS_UNAVAILABLE" }));
		const result = await vatOutcome("NL", "NL123456789B01", down);
		expect(result).toMatchObject({ ok: true, vatNumber: "NL123456789B01", vat: { status: "unavailable" } });
	});
});

describe("enterpriseContractRow (@repo/platform/contract)", () => {
	it("builds the Enterprise row both writers record", async () => {
		const { enterpriseContractRow } = await import("@repo/platform/contract");
		const row = enterpriseContractRow({
			organizationId: ID,
			seats: 25,
			termStart: new Date("2026-11-28T00:00:00.000Z"),
			termEnd: new Date("2027-11-27T00:00:00.000Z"),
			collectionMethod: "external",
			contractRef: "AL-2026-0142",
			createdByEmail: "dana@alethialabs.io",
		});
		expect(row).toMatchObject({ plan: "enterprise", seats: 25, currency: "usd", contractRef: "AL-2026-0142", invoiceRef: null });
	});

	it("refuses a term out of order and seats that are not a positive whole number", async () => {
		const { enterpriseContractRow, EnterpriseContractError } = await import("@repo/platform/contract");
		const base = { organizationId: ID, termStart: NOW, collectionMethod: "external" as const, createdByEmail: "d@a.io" };
		expect(() => enterpriseContractRow({ ...base, seats: 5, termEnd: NOW })).toThrow(EnterpriseContractError);
		expect(() => enterpriseContractRow({ ...base, seats: 0, termEnd: null })).toThrow(EnterpriseContractError);
		expect(() => enterpriseContractRow({ ...base, seats: 2.5, termEnd: null })).toThrow(EnterpriseContractError);
		expect(enterpriseContractRow({ ...base, seats: null, termEnd: null }).termEnd).toBeNull();
	});
});
