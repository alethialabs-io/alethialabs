// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `/start`, the plan hand-off (first-run design 2026-12-29, option 1). It is no longer a page: it
// goes straight to Checkout when one organization can buy and nothing is left to ask, to the terms
// when they are pending, and otherwise into the console with the "Start Pro" modal open, where the
// purchase gate's refusal is shown in place (#5412: shown, never swallowed).
//
// These tests call the page itself. Next's real `redirect()` runs, and each answer is read off the
// thrown value's `digest`, which is how Next tells a redirect from a render.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StartProOrg, StartProView } from "@/app/server/actions/start-pro";

vi.mock("@/app/server/actions/start-pro", () => ({ readStartPro: vi.fn(), startProFor: vi.fn() }));
vi.mock("@/app/server/actions/resolve", () => ({ getActiveOrgSlug: vi.fn(async () => "acme") }));
vi.mock("@/lib/billing/config", () => ({ isStripeConfigured: vi.fn(() => true) }));
vi.mock("@/lib/billing/provider/select", () => ({ salesProvider: vi.fn(() => "stripe") }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn(async () => "user-1") }));
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));

import StartPage from "@/app/start/page";
import { readStartPro, startProFor } from "@/app/server/actions/start-pro";
import { getOwner } from "@/lib/auth/owner";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";

/** An organization the person can buy for. */
function org(slug: string, blocked: StartProOrg["blocked"] = null): StartProOrg {
	return { id: `id-${slug}`, slug, name: slug, blocked, currency: "eur", priceCents: 1800, consumerPrice: false, priceQuote: null, seats: 1, payer: null };
}

/** The modal's view, with no trial left on the account unless asked. */
function view(orgs: StartProOrg[], trialDays: number | null = null): StartProView {
	return { orgs, includedMinutes: 500, trialDays, cardCheckoutRefusal: null };
}

/** Visits /start; returns the redirect target it threw. */
async function visit(currency?: string): Promise<string> {
	try {
		await StartPage({ searchParams: Promise.resolve({ plan: "pro", trial: "1", ...(currency ? { currency } : {}) }) });
		throw new Error("rendered instead of redirecting");
	} catch (e) {
		const digest = typeof e === "object" && e !== null && "digest" in e && typeof e.digest === "string" ? e.digest : "";
		if (!digest.startsWith("NEXT_REDIRECT;")) throw e;
		return digest.split(";")[2] ?? "";
	}
}

beforeEach(() => {
	requestHeaders.current = new Headers({ "sec-fetch-site": "same-site" });
	vi.mocked(readStartPro).mockReset();
	vi.mocked(startProFor).mockReset();
});

describe("/start — no page when nothing is left to ask", () => {
	it("goes straight to Checkout for one organization with everything on file", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme")]));
		vi.mocked(startProFor).mockResolvedValue({ ok: true, data: { kind: "checkout", url: "https://checkout.stripe.com/c/cs_test_1" } });

		expect(await visit()).toBe("https://checkout.stripe.com/c/cs_test_1");
		expect(startProFor).toHaveBeenCalledWith({ orgId: "id-acme", via: "checkout", priceQuote: SERVER_STARTED_SALE });
	});

	it("hands the pricing page's currency to Checkout, and ignores one the product does not sell", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme")]));
		vi.mocked(startProFor).mockResolvedValue({ ok: true, data: { kind: "checkout", url: "https://checkout.stripe.com/x" } });

		await visit("USD");
		expect(startProFor).toHaveBeenLastCalledWith({ orgId: "id-acme", via: "checkout", priceQuote: SERVER_STARTED_SALE, shownCurrency: "usd" });
		await visit("gbp");
		expect(startProFor).toHaveBeenLastCalledWith({ orgId: "id-acme", via: "checkout", priceQuote: SERVER_STARTED_SALE });
	});

	it("sends a visitor who has not accepted the Terms to accept them, returning to /start with its currency", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme")]));
		vi.mocked(startProFor).mockResolvedValue({ ok: true, data: { kind: "terms" } });

		const to = await visit("eur");
		expect(to.startsWith("/accept-terms?next=")).toBe(true);
		expect(decodeURIComponent(to.slice("/accept-terms?next=".length))).toMatch(/^\/start\?.*currency=eur/);
	});

	it("sends a signed-out visitor through sign-in", async () => {
		vi.mocked(getOwner).mockResolvedValueOnce(null);
		expect(await visit()).toMatch(/^\/login\?next=/);
	});
});

describe("/start — otherwise the Start Pro modal, in the console", () => {
	it("opens the modal for payer facts still missing, or a refusal, never swallowing it", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme")]));
		for (const data of [
			{ kind: "needs-payer", message: "Tell us who is buying." },
			{ kind: "needs-address", message: "Add a billing address." },
			{ kind: "refused", reason: "market_closed", message: "Not on sale here yet." },
		] as const) {
			vi.mocked(startProFor).mockResolvedValueOnce({ ok: true, data });
			expect(await visit("eur")).toBe("/acme?start=pro&currency=eur");
		}
		vi.mocked(startProFor).mockResolvedValueOnce({ ok: false, error: { kind: "unexpected", ref: "ab12" } });
		expect(await visit()).toBe("/acme?start=pro");
	});

	it("opens the modal without trying Checkout when several organizations can buy", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme"), org("blue")]));
		expect(await visit()).toBe("/acme?start=pro");
		expect(startProFor).not.toHaveBeenCalled();
	});

	it("opens it on the first organization that can buy, past one already on a plan", async () => {
		vi.mocked(readStartPro).mockResolvedValue(
			view([org("paid", { kind: "plan", plan: "Enterprise" }), org("free")]),
		);
		vi.mocked(startProFor).mockResolvedValue({ ok: true, data: { kind: "checkout", url: "https://checkout.stripe.com/y" } });
		expect(await visit()).toBe("https://checkout.stripe.com/y");
		expect(startProFor).toHaveBeenCalledWith({ orgId: "id-free", via: "checkout", priceQuote: SERVER_STARTED_SALE });
	});

	it("still goes to Checkout while the account holds its card-less trial, when nothing is left to ask", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme")], 30));
		vi.mocked(startProFor).mockResolvedValue({ ok: true, data: { kind: "checkout", url: "https://checkout.stripe.com/z" } });
		expect(await visit()).toBe("https://checkout.stripe.com/z");
	});

	it("opens the modal on an organization already on a plan, which says so, when it is the only one", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([org("team", { kind: "plan", plan: "Pro" })]));
		expect(await visit()).toBe("/team?start=pro");
		expect(startProFor).not.toHaveBeenCalled();
	});

	it("falls back to billing when there is no organization to open it on", async () => {
		vi.mocked(readStartPro).mockResolvedValue(view([]));
		expect(await visit()).toBe("/acme/~/settings/billing");
	});
});

describe("/start changes nothing on a request the person did not make", () => {
	it.each([
		["a link from another site", { "sec-fetch-site": "cross-site" }],
		["a router prefetch", { "next-router-prefetch": "1" }],
		["a browser prefetch", { "sec-purpose": "prefetch" }],
	])("sends %s to the modal instead of Checkout", async (_what, sent) => {
		requestHeaders.current = new Headers(sent);
		vi.mocked(readStartPro).mockResolvedValue(view([org("acme")]));
		expect(await visit()).toBe("/acme?start=pro");
		expect(startProFor).not.toHaveBeenCalled();
	});

	it("sends a deployment whose card checkout is off to the modal, which says so", async () => {
		vi.mocked(readStartPro).mockResolvedValue({ ...view([org("acme")]), cardCheckoutRefusal: "Not yet." });
		expect(await visit()).toBe("/acme?start=pro");
		expect(startProFor).not.toHaveBeenCalled();
	});
});
