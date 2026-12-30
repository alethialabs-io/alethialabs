// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `/checkout/return` only forwards since the first-run redraw (2026-12-29): to Settings › Billing of
// the organization the purchase was made on, when the person is a member of it, with Stripe's three
// PaymentIntent parameters and the same-origin page the purchase started on.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { memberRows } = vi.hoisted(() => ({ memberRows: { value: [] as { id: string }[] } }));

vi.mock("@/lib/auth/owner", () => ({ getViewer: vi.fn(async () => ({ id: "u1", email: "a@b.test" })) }));
vi.mock("@/lib/db", () => {
	/** A select chain that answers the membership lookup with `memberRows`. */
	const chain = {
		select: () => chain,
		from: () => chain,
		innerJoin: () => chain,
		where: () => chain,
		limit: async () => memberRows.value,
	};
	return { getServiceDb: () => chain };
});
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));

import CheckoutReturnPage from "@/app/(private)/checkout/return/page";

/** Visits the page with `params`; returns the redirect target it threw. */
async function visit(params: Record<string, string>): Promise<string> {
	try {
		await CheckoutReturnPage({ searchParams: Promise.resolve(params) });
		throw new Error("rendered instead of redirecting");
	} catch (e) {
		const digest = typeof e === "object" && e !== null && "digest" in e && typeof e.digest === "string" ? e.digest : "";
		if (!digest.startsWith("NEXT_REDIRECT;")) throw e;
		return digest.split(";")[2] ?? "";
	}
}

const STRIPE = {
	payment_intent: "pi_1",
	payment_intent_client_secret: "pi_1_secret_x",
	redirect_status: "succeeded",
};

beforeEach(() => {
	memberRows.value = [];
});

describe("/checkout/return", () => {
	it("forwards to the billing page of the organization the purchase was made on, with the way back", async () => {
		memberRows.value = [{ id: "org-b" }];
		const to = new URL(await visit({ ...STRIPE, next: "/orgb/~/usage?sheet=ai" }), "https://app.test");
		expect(to.pathname).toBe("/orgb/~/settings/billing");
		expect(to.searchParams.get("payment_intent_client_secret")).toBe("pi_1_secret_x");
		expect(to.searchParams.get("back")).toBe("/orgb/~/usage?sheet=ai");
	});

	it("falls back to the active organization's billing when the person is not a member of the named one", async () => {
		const to = new URL(await visit({ ...STRIPE, next: "/someone-else/~/usage" }), "https://app.test");
		expect(to.pathname).toBe("/dashboard/settings/billing");
	});

	it("never carries an off-origin `next`", async () => {
		const to = await visit({ ...STRIPE, next: "https://evil.example/" });
		expect(to).toBe(
			"/dashboard/settings/billing?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded",
		);
	});

	it("adds no way back when the purchase started on the billing page itself", async () => {
		memberRows.value = [{ id: "org-b" }];
		const to = new URL(await visit({ ...STRIPE, next: "/orgb/~/settings/billing" }), "https://app.test");
		expect(to.searchParams.has("back")).toBe(false);
	});

	it("forwards a bare visit to billing", async () => {
		expect(await visit({})).toBe("/dashboard/settings/billing");
	});
});
