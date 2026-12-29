// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `/checkout/return` only forwards since the first-run redraw (2026-12-29): the outcome is a notice
// on Settings › Billing. It carries Stripe's three PaymentIntent parameters and nothing else.

import { describe, expect, it } from "vitest";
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

describe("/checkout/return", () => {
	it("forwards a 3-D Secure return to billing with the PaymentIntent's parameters", async () => {
		const to = await visit({
			payment_intent: "pi_1",
			payment_intent_client_secret: "pi_1_secret_x",
			redirect_status: "succeeded",
			next: "https://evil.example/",
		});
		expect(to).toBe(
			"/dashboard/settings/billing?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded",
		);
	});

	it("forwards a bare visit to billing", async () => {
		expect(await visit({})).toBe("/dashboard/settings/billing");
	});
});
