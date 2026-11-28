// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Which email each gift notice renders (lib/email/gift-email.ts, #8005), and the signed-off words
// it carries (gift design SPEC §5, with the 2026-11-28 rulings: gifts are told 7 days and 1 day
// before, guest passes 3 days and 1 day before, and both once they ended).

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/email/guard", () => ({ sendGuardedEmail: vi.fn(async () => undefined) }));
vi.mock("@repo/email/config", () => ({
	getEmailConfig: () => ({ from: { general: "hello@example.test" }, configSet: { general: "general" } }),
}));

import { render } from "@react-email/components";
import {
	type CreditNoticeOrg,
	type CreditNoticePayload,
	creditNoticeEmail,
	giftReceivedEmail,
	keepProUrl,
} from "@/lib/email/gift-email";

const BASE = "https://console.example.test/";
const ORG: CreditNoticeOrg = { name: "Acme Cloud", slug: "acme", seats: 4, billingCountry: "DE" };

/** An ending payload for `source`, `leadDays` before 28 Feb 2027. */
function ending(source: "gift" | "guest_pass", leadDays: 7 | 3 | 1): CreditNoticePayload {
	return {
		kind: "credit_ending",
		audience: "owners_and_billing_admins",
		leadDays,
		creditId: "c1",
		source,
		plan: "team",
		applied: "granted",
		endsAt: "2027-02-28T12:00:00.000Z",
		fallsTo: "hobby",
	};
}

/** An ended payload for `source`. */
function ended(source: "gift" | "guest_pass"): CreditNoticePayload {
	return {
		kind: "credit_ended",
		audience: "owners_and_billing_admins",
		creditId: "c1",
		source,
		plan: "team",
		applied: "granted",
		endsAt: "2027-02-28T12:00:00.000Z",
		fallsTo: "hobby",
	};
}

/**
 * Asserts the plain-text rendering contains `phrase`. Case-insensitive: the plain-text renderer
 * upper-cases headings, which the HTML does not.
 */
function expectText(body: string, phrase: string): void {
	expect(body.toLowerCase()).toContain(phrase.toLowerCase());
}

/** Asserts the plain-text rendering does not contain `phrase`, ignoring case. */
function expectAbsent(body: string, phrase: string): void {
	expect(body.toLowerCase()).not.toContain(phrase.toLowerCase());
}

/** The rendered email's visible text, whitespace collapsed. */
async function textOf(payload: CreditNoticePayload, org: CreditNoticeOrg = ORG): Promise<{ subject: string; body: string }> {
	const email = creditNoticeEmail(payload, org, BASE);
	if (!email) throw new Error("expected an email");
	const html = await render(email.react, { plainText: true });
	return { subject: email.subject, body: html.replace(/\s+/g, " ") };
}

describe("the ending reminders", () => {
	it("a gift, 7 days out", async () => {
		const { subject, body } = await textOf(ending("gift", 7));
		expect(subject).toBe("Your Alethia Pro gift ends in 7 days");
		expectText(body, "Gift ending");
		expectText(body, "7 days of Pro left.");
		expectText(body, "The Pro gift for Acme Cloud ends on 28 Feb 2027.");
		expectText(body, "Keep Pro by adding a payment method — you won't be charged until then.");
		expectText(body, "Alethia Pro (gift)");
		expectText(body, "€72.00 a month, if you keep it");
		expectText(body, "If you do nothing");
		expectText(body, "other members' access, alert policies and your own runners");
		expectText(body, "Keep Pro →");
		expectText(body, "https://console.example.test/acme/~/settings/billing?keep=pro");
	});

	it("a guest pass, 3 days out", async () => {
		const { subject, body } = await textOf(ending("guest_pass", 3));
		expect(subject).toBe("Your Alethia Pro guest pass ends in 3 days");
		expectText(body, "Guest pass ending");
		expectText(body, "3 days of Pro left.");
		expectText(body, "The guest pass for Acme Cloud ends on 28 Feb 2027.");
		expectText(body, "Alethia Pro (guest pass)");
		expectText(body, "Anything over Hobby's limits becomes view-only until you restore Pro.");
		expectAbsent(body, "alert policies");
	});

	it("either, the day before", async () => {
		const gift = await textOf(ending("gift", 1));
		expect(gift.subject).toBe("Your Alethia Pro gift ends tomorrow");
		expectText(gift.body, "Pro ends tomorrow.");
		expectText(gift.body, "One click keeps it; you add a payment method and the first charge is on that date.");
		expectText(gift.body, "Tomorrow, if you do nothing");
		const pass = await textOf(ending("guest_pass", 1));
		expect(pass.subject).toBe("Your Alethia Pro guest pass ends tomorrow");
		expectText(pass.body, "Guest pass ending");
	});

	it("prices per seat when the seat count is unknown, and drops the row when the currency is", async () => {
		const perSeat = await textOf(ending("guest_pass", 3), { ...ORG, seats: null });
		expectText(perSeat.body, "€18.00 per seat a month, if you keep it");
		const unknown = await textOf(ending("gift", 7), { ...ORG, billingCountry: null });
		expectAbsent(unknown.body, "if you keep it");
		expect(unknown.subject).toBe("Your Alethia Pro gift ends in 7 days");
	});
});

describe("the ended notice", () => {
	it("says the org is on Hobby and nothing was deleted", async () => {
		const { subject, body } = await textOf(ended("gift"));
		expect(subject).toBe("Your Alethia Pro gift has ended");
		expectText(body, "Gift ended");
		expectText(body, "Acme Cloud is on Hobby now.");
		expectText(body, "The Pro gift for Acme Cloud ended on 28 Feb 2027.");
		expectText(body, "Nothing was deleted and nobody was removed");
		expectText(body, "Alethia Hobby");
		expectText(body, "Restore Pro →");
		expectText(body, "Thanks for trying Pro.");
		const pass = await textOf(ended("guest_pass"));
		expect(pass.subject).toBe("Your Alethia Pro guest pass has ended");
		expectText(pass.body, "Guest pass ended");
	});
});

describe("what is not owed an email", () => {
	it("a credit that deferred a paid renewal ends by renewing, so it is told nothing", () => {
		expect(creditNoticeEmail({ ...ending("gift", 7), fallsTo: "own_plan" }, ORG, BASE)).toBeNull();
		expect(creditNoticeEmail({ ...ended("gift"), fallsTo: "own_plan" }, ORG, BASE)).toBeNull();
	});
});

describe("the Keep Pro link", () => {
	it("opens billing with the sheet, by slug, or through /dashboard without one", () => {
		expect(keepProUrl(BASE, "acme")).toBe("https://console.example.test/acme/~/settings/billing?keep=pro");
		expect(keepProUrl(BASE, null)).toBe("https://console.example.test/dashboard/settings/billing?keep=pro");
	});
});

describe("the gift-received email", () => {
	it("carries the term, the redeem-by date, the link and the typed code", async () => {
		const email = giftReceivedEmail(
			{ termMonths: 3, expiresAt: new Date("2026-12-28T12:00:00Z"), code: "GIFT-7K3QD-M9XDA-P2WNR-8HTNV", note: { from: "Boris", body: "Pro for the quarter." } },
			BASE,
		);
		expect(email.subject).toBe("You've been given 3 months of Alethia Pro");
		const body = (await render(email.react, { plainText: true })).replace(/\s+/g, " ");
		expectText(body, "3 months of Pro, on us.");
		expectText(body, "Redeem by");
		expectText(body, "28 Dec 2026");
		expectText(body, "A note from Boris");
		expectText(body, "Already paying?");
		expectText(body, "Redeem your gift →");
		expectText(body, "https://console.example.test/gift/GIFT-7K3QD-M9XDA-P2WNR-8HTNV");
		expectText(body, "Or enter the code GIFT-7K3QD-M9XDA-P2WNR-8HTNV at https://console.example.test/redeem.");
	});

	it("says one month in the singular", () => {
		const email = giftReceivedEmail({ termMonths: 1, expiresAt: new Date(), code: "GIFT-X" }, BASE);
		expect(email.subject).toBe("You've been given 1 month of Alethia Pro");
	});
});
