// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The public contact-sales intake (#8227). What must hold: a request is recorded UNCONFIRMED, with a
// confirmation email and nothing to the sales inbox; it is not a lead in the staff queue until the
// emailed link's token confirms it; confirming writes the sales-inbox notice once; a token with a wrong
// MAC names nothing, and a link past its 7 days is refused.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, inserted } from "./fake-db";

const h = vi.hoisted(() => {
	const state: { db: unknown } = { db: null };
	return state;
});

vi.mock("@/lib/db", () => ({ getServiceDb: () => h.db }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ ok: true, remaining: 1 })) }));

import { enterpriseEvent, enterpriseLead } from "@/lib/db/schema";
import {
	confirmLinkUsable,
	leadConfirmPage,
	leadConfirmToken,
	leadConfirmUrl,
	leadIdFromConfirmToken,
} from "@/lib/enterprise-plan/lead-confirm";
import { confirmMarketingLead, createMarketingLead, leadCounts, marketingLeadInput } from "@/lib/enterprise-plan/leads";
import { checkRateLimit } from "@/lib/rate-limit";

const SECRET = "test-secret-at-least-32-characters-long";
const LEAD = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-01T00:00:00.000Z");

beforeEach(() => vi.clearAllMocks());

describe("a request from the public form", () => {
	it("is recorded unconfirmed, with only the confirmation email written", async () => {
		const fake = createFakeDb();
		h.db = fake.handle();
		const input = marketingLeadInput.parse({ email: " Jordan@Halden.EU ", company: "Halden", message: "SSO for 200 engineers" });
		const result = await createMarketingLead(input, NOW);

		expect(result.ok).toBe(true);
		const [lead] = inserted(fake, enterpriseLead);
		expect(lead).toMatchObject({ source: "marketing", requesterEmail: "jordan@halden.eu", requesterUserId: null });
		expect(lead?.confirmedAt).toBeUndefined();
		expect(leadCounts({ source: "marketing", confirmedAt: null })).toBe(false);
		const events = inserted(fake, enterpriseEvent);
		expect(events.map((e) => e.kind)).toEqual(["lead_created", "lead_confirmation_notice"]);
		expect(checkRateLimit).toHaveBeenCalledWith("enterprise-lead:address:jordan@halden.eu", 3, expect.any(Number));
	});

	it("refuses an address over its limit before anything is written", async () => {
		const fake = createFakeDb();
		h.db = fake.handle();
		vi.mocked(checkRateLimit).mockResolvedValueOnce({ ok: false, remaining: 0 });
		const input = marketingLeadInput.parse({ email: "a@b.eu", company: "B", message: "x" });
		expect(await createMarketingLead(input, NOW)).toEqual({ ok: false, reason: "rate_limited" });
		expect(fake.writes).toEqual([]);
	});

	it("enters the queue only once confirmed, and tells the sales inbox once", async () => {
		const fake = createFakeDb();
		h.db = fake.handle();
		fake.rows.set(enterpriseLead, [
			{
				id: LEAD,
				source: "marketing",
				confirmedAt: null,
				createdAt: new Date("2026-11-30T00:00:00.000Z"),
				name: null,
				company: "Halden",
				companySize: null,
				need: "SSO",
				requesterEmail: "jordan@halden.eu",
			},
		]);
		const request = { email: "jordan@halden.eu", company: "Halden", message: "SSO" };
		expect(await confirmMarketingLead(LEAD, confirmLinkUsable, NOW)).toEqual({ ok: true, alreadyConfirmed: false, request });
		const [lead] = fake.rows.get(enterpriseLead) ?? [];
		expect(lead?.confirmedAt).toEqual(NOW);
		expect(leadCounts({ source: "marketing", confirmedAt: NOW })).toBe(true);
		expect(inserted(fake, enterpriseEvent).map((e) => e.kind)).toEqual(["lead_confirmed", "lead_received_notice"]);

		expect(await confirmMarketingLead(LEAD, confirmLinkUsable, NOW)).toEqual({ ok: true, alreadyConfirmed: true, request });
		expect(inserted(fake, enterpriseEvent)).toHaveLength(2);
	});

	it("refuses a link past its 7 days", async () => {
		const fake = createFakeDb();
		h.db = fake.handle();
		fake.rows.set(enterpriseLead, [{ id: LEAD, source: "marketing", confirmedAt: null, createdAt: new Date("2026-11-20T00:00:00.000Z") }]);
		expect(await confirmMarketingLead(LEAD, confirmLinkUsable, NOW)).toEqual({ ok: false, reason: "expired" });
		expect(fake.writes).toEqual([]);
	});
});

describe("the confirmation token", () => {
	it("names its lead only with the right MAC, and rides in the link's fragment", () => {
		const token = leadConfirmToken(LEAD, SECRET);
		expect(leadIdFromConfirmToken(token, SECRET)).toBe(LEAD);
		expect(leadIdFromConfirmToken(token, `${SECRET}x`)).toBeNull();
		expect(leadIdFromConfirmToken(`${LEAD}.${"A".repeat(43)}`, SECRET)).toBeNull();
		expect(leadIdFromConfirmToken("nonsense", SECRET)).toBeNull();
		const page = leadConfirmPage("https://web.example/contact/confirm#old");
		expect(page).toBe("https://web.example/contact/confirm");
		expect(page && leadConfirmUrl(token, page)).toBe(`https://web.example/contact/confirm#token=${encodeURIComponent(token)}`);
		expect(leadConfirmPage(undefined)).toBeNull();
		expect(leadConfirmPage("http://insecure.example/c")).toBeNull();
	});
});
