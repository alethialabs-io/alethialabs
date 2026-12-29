// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The purchase outcome on Settings › Billing (components/billing/checkout-outcome-notice.tsx). Pinned:
// a Checkout arrival never claims the plan is on before Stripe confirms it; a 3-D Secure return is
// read from Stripe, never from `redirect_status`, and names no product; the way back is offered.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const state: { search: string; status: string | null } = { search: "", status: null };
	return state;
});

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(h.search),
	useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
	usePathname: () => "/acme/~/settings/billing",
}));
vi.mock("@/lib/stores/use-workspace-store", () => ({ useActiveWorkspaceOrg: () => ({ name: "Acme" }) }));
vi.mock("@/lib/billing/stripe-client", () => ({
	getStripePromise: async () => ({
		retrievePaymentIntent: async () => ({ paymentIntent: h.status ? { status: h.status } : undefined }),
	}),
}));

import { CheckoutOutcomeNotice } from "@/components/billing/checkout-outcome-notice";

beforeEach(() => {
	h.search = "";
	h.status = null;
});

describe("CheckoutOutcomeNotice", () => {
	it("shows nothing without an outcome in the address", () => {
		const { container } = render(<CheckoutOutcomeNotice />);
		expect(container).toBeEmptyDOMElement();
	});

	it("says a finished Checkout starts once Stripe confirms, never that Pro is on", () => {
		h.search = "checkout=success";
		render(<CheckoutOutcomeNotice />);
		expect(screen.getByText(/Pro starts on Acme as soon as Stripe confirms/)).toBeInTheDocument();
		expect(screen.queryByText(/Pro is on/)).toBeNull();
	});

	it("says a started trial is on", () => {
		h.search = "checkout=trial";
		render(<CheckoutOutcomeNotice />);
		expect(screen.getByText("Your Pro trial is on for Acme.")).toBeInTheDocument();
	});

	it("reads a 3-D Secure return from Stripe, not from redirect_status, and names no product", async () => {
		h.search = "payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded";
		h.status = "requires_payment_method";
		render(<CheckoutOutcomeNotice />);
		expect(await screen.findByText("Your bank didn't confirm the payment. Nothing was charged.")).toBeInTheDocument();
		expect(screen.queryByText(/Hobby|Pro/)).toBeNull();
	});

	it("says a confirmed payment is being applied, and offers the way back", async () => {
		h.search = "payment_intent_client_secret=pi_1_secret_x&back=%2Facme%2F~%2Fusage%3Fsheet%3Dcredits";
		h.status = "succeeded";
		render(<CheckoutOutcomeNotice />);
		expect(await screen.findByText(/It is being applied to Acme/)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Back to where you were" }).getAttribute("href")).toBe(
			"/acme/~/usage?sheet=credits",
		);
	});
});
