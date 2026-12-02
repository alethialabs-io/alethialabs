// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// /checkout/return — where a card payment lands after a full-page 3-D Secure redirect. It asks Stripe
// what the PaymentIntent says (never trusting `redirect_status`) and offers the way back to the page
// the purchase started on, on this origin only.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	search: "",
	retrievePaymentIntent: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(h.search) }));
vi.mock("@/lib/billing/stripe-client", () => ({
	getStripePromise: async () => ({ retrievePaymentIntent: h.retrievePaymentIntent }),
}));

import CheckoutReturnPage from "@/app/(private)/checkout/return/page";

beforeEach(() => {
	h.retrievePaymentIntent.mockReset();
});

describe("/checkout/return", () => {
	it("a payment Stripe reports succeeded is confirmed, with the way back to where it started", async () => {
		h.search = "next=%2Facme%2F~%2Fusage&payment_intent=pi_1&payment_intent_client_secret=pi_1_secret&redirect_status=succeeded";
		h.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { status: "succeeded" } });
		render(<CheckoutReturnPage />);

		expect(await screen.findByText(/Payment confirmed/)).toBeInTheDocument();
		expect(h.retrievePaymentIntent).toHaveBeenCalledWith("pi_1_secret");
		expect(screen.getByRole("link", { name: "Continue" })).toHaveAttribute("href", "/acme/~/usage");
	});

	it("believes the PaymentIntent, not the redirect: a `succeeded` redirect over an unpaid intent is a failure", async () => {
		h.search = "next=%2F&payment_intent=pi_1&payment_intent_client_secret=pi_1_secret&redirect_status=succeeded";
		h.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { status: "requires_payment_method" } });
		render(<CheckoutReturnPage />);

		expect(await screen.findByText(/you have not been charged/)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Go back" })).toHaveAttribute("href", "/");
	});

	it("a payment still settling says so", async () => {
		h.search = "next=%2F&payment_intent_client_secret=pi_1_secret";
		h.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { status: "processing" } });
		render(<CheckoutReturnPage />);

		expect(await screen.findByText(/still confirming the payment/)).toBeInTheDocument();
	});

	it("never links off-origin, whatever `next` says", async () => {
		h.search = "next=https%3A%2F%2Fevil.test&payment_intent_client_secret=pi_1_secret";
		h.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { status: "succeeded" } });
		render(<CheckoutReturnPage />);

		expect(await screen.findByRole("link", { name: "Continue" })).toHaveAttribute("href", "/");
	});

	it("with nothing to look up, says nothing was charged rather than guess", async () => {
		h.search = "redirect_status=succeeded";
		render(<CheckoutReturnPage />);

		expect(await screen.findByText(/you have not been charged/)).toBeInTheDocument();
		expect(h.retrievePaymentIntent).not.toHaveBeenCalled();
	});
});
