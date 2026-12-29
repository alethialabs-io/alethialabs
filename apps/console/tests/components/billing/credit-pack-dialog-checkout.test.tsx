// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The credit-pack dialog's Stripe path: picking a pack raises its invoice, and the confirm step is
// our order summary (the invoice's net, VAT and total) above the Payment Element — card only, no
// wallets — confirmed inline with a /checkout/return fallback for a forced 3-D Secure redirect.
// A CONSUMER first ticks the immediate-start box (CRD art. 14(3)); the invoice is raised only after.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { StripePaymentElementOptions } from "@stripe/stripe-js";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	createCreditPackIntent: vi.fn(),
	getDeclaredPayer: vi.fn(),
	salesOpen: vi.fn(),
	confirmPayment: vi.fn(),
	elementOptions: null as StripePaymentElementOptions | null,
}));

vi.mock("@/app/server/actions/billing", () => ({
	createCreditPackIntent: (...args: unknown[]) => h.createCreditPackIntent(...args),
	getAiUsageSummary: async () => ({ tier: "ai_plus", paidTiersEnabled: true, purchasedBalance: 0 }),
}));
// The organization's billing currency, which the server decides (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere).
vi.mock("@/lib/rpc/client", () => ({
	rpcClient: { billing: { salesOpen: () => h.salesOpen() } },
}));
vi.mock("@/app/server/actions/legal", () => ({
	getDeclaredPayer: () => h.getDeclaredPayer(),
}));
vi.mock("@/app/server/actions/checkout", () => ({
	startCheckout: async () => ({ ok: true, data: { provider: "stripe" } }),
}));
vi.mock("@/components/billing/stripe-elements", () => ({
	StripeElementsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@stripe/react-stripe-js", () => ({
	PaymentElement: ({ options, onReady }: { options: StripePaymentElementOptions; onReady?: () => void }) => {
		h.elementOptions = options;
		useEffect(() => onReady?.(), [onReady]);
		return <div data-testid="payment-element" />;
	},
	useStripe: () => ({ confirmPayment: h.confirmPayment }),
	useElements: () => ({}),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CONSUMER_PAYMENT_OBLIGATION_LABEL, immediateStartRequest } from "@repo/legal/commerce";
import { CreditPackDialog } from "@/components/billing/credit-pack-dialog";
import { IMMEDIATE_START_CONSENT } from "@/lib/billing/immediate-start";

/** The declared payer `getDeclaredPayer` answers with. */
function payer(capacity: "consumer" | "organization", billingCountry = "DE") {
	return { capacity, billingCountry, authorityAttestation: null, vatIdStatus: null, vatId: null, billingState: null };
}

beforeEach(() => {
	h.createCreditPackIntent.mockReset();
	h.confirmPayment.mockReset();
	h.getDeclaredPayer.mockReset();
	h.getDeclaredPayer.mockResolvedValue(payer("organization"));
	h.salesOpen.mockReset();
	h.salesOpen.mockResolvedValue({ open: true, currency: "usd", currencyLocked: true });
	h.elementOptions = null;
	h.createCreditPackIntent.mockResolvedValue({
		clientSecret: "pi_pack_secret",
		invoiceId: "in_1",
		quote: {
			net: { minor: 1900, currency: "usd" },
			tax: { minor: 380, currency: "usd" },
			total: { minor: 2280, currency: "usd" },
			renews: null,
		},
	});
});

describe("CreditPackDialog — the card checkout", () => {
	it("shows the invoice's net, VAT and total above a card-only Payment Element", async () => {
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: /5,000 credits/ }));

		expect(await screen.findByTestId("payment-element")).toBeInTheDocument();
		const summary = screen.getByTestId("checkout-order-summary");
		expect(summary).toHaveTextContent("Subtotal (excl. VAT)");
		expect(summary).toHaveTextContent("VAT (20%)");
		expect(screen.getByTestId("checkout-total")).toHaveTextContent("22.80");
		// A one-time pack has no renewal line.
		expect(summary).not.toHaveTextContent(/per month/);
		expect(h.elementOptions?.wallets).toEqual({ applePay: "never", googlePay: "never", link: "never" });
		// Submit is enabled only once the Payment Element reports `ready`.
		await waitFor(() => expect(screen.getByRole("button", { name: /Pay .*22\.80/ })).toBeEnabled());
	});

	it("confirms inline with a /checkout/return fallback, and says a decline on the form", async () => {
		h.confirmPayment.mockResolvedValue({ error: { message: "Your card was declined." } });
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: /5,000 credits/ }));
		// Submit is enabled only once the Payment Element reports `ready`.
		const pay = await screen.findByRole("button", { name: /Pay .*22\.80/ });
		await waitFor(() => expect(pay).toBeEnabled());
		fireEvent.click(pay);

		await waitFor(() => expect(h.confirmPayment).toHaveBeenCalledTimes(1));
		const [args] = h.confirmPayment.mock.calls[0] ?? [];
		expect(args.redirect).toBe("if_required");
		expect(args.confirmParams.return_url).toMatch(/\/checkout\/return\?next=/);
		expect(await screen.findByText("Your card was declined.")).toBeInTheDocument();
	});
});

// "EUR in the EU, USD everywhere else" (ruling 2026-12-29): a pack is listed in the currency the
// server will invoice it in, never in dollars for an organization billed in euros.
describe("CreditPackDialog — the pack prices in the organization's billing currency", () => {
	it("lists the packs in euros for an organization billed in EUR", async () => {
		h.salesOpen.mockResolvedValue({ open: true, currency: "eur", currencyLocked: true });
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		expect(await screen.findByText("€17.00")).toBeInTheDocument();
		expect(screen.getByText("€53.00")).toBeInTheDocument();
		expect(screen.getByText("€134.00")).toBeInTheDocument();
		expect(screen.queryByText("$19.00")).not.toBeInTheDocument();
	});

	it("lists the packs in US dollars for an organization billed in USD", async () => {
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		expect(await screen.findByText("$19.00")).toBeInTheDocument();
		expect(screen.queryByText("€17.00")).not.toBeInTheDocument();
	});
});

describe("CreditPackDialog — a refusal the server put in words", () => {
	// The server refuses rather than guess when it could not confirm a live subscription's currency:
	// the dialog shows that sentence, not the generic failure, and raises no payment form.
	it("shows the server's sentence when the billing currency could not be confirmed", async () => {
		const sentence =
			"We could not confirm your current subscription's billing currency with Stripe just now, so nothing was started and nothing was charged. Try again in a few minutes.";
		h.createCreditPackIntent.mockReset();
		h.createCreditPackIntent.mockResolvedValue({ error: sentence });
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: /5,000 credits/ }));

		expect(await screen.findByText(sentence)).toBeInTheDocument();
		expect(screen.queryByText(/Couldn't start the purchase/)).not.toBeInTheDocument();
		expect(screen.queryByTestId("payment-element")).not.toBeInTheDocument();
	});
});

describe("CreditPackDialog — a consumer's immediate-start consent", () => {
	it("asks a consumer first, raises nothing until the box is ticked, then carries the consent", async () => {
		h.getDeclaredPayer.mockResolvedValue(payer("consumer"));
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: /5,000 credits/ }));

		const box = await screen.findByRole("checkbox");
		expect(box).not.toBeChecked();
		expect(screen.getByText(immediateStartRequest("en", "oneTime"))).toBeInTheDocument();
		const next = screen.getByRole("button", { name: "Continue to payment" });
		expect(next).toBeDisabled();
		expect(h.createCreditPackIntent).not.toHaveBeenCalled();

		fireEvent.click(box);
		await waitFor(() => expect(next).toBeEnabled());
		fireEvent.click(next);

		await waitFor(() =>
			expect(h.createCreditPackIntent).toHaveBeenCalledWith("s", { immediateStart: IMMEDIATE_START_CONSENT }),
		);
		// The order button carries the CRD art. 8(2) formulation.
		const order = await screen.findByRole("button", { name: CONSUMER_PAYMENT_OBLIGATION_LABEL });
		await waitFor(() => expect(order).toBeEnabled());
	});

	it("asks a consumer billed in Bulgaria in Bulgarian", async () => {
		h.getDeclaredPayer.mockResolvedValue(payer("consumer", "BG"));
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: /5,000 credits/ }));
		expect(await screen.findByText(immediateStartRequest("bg-BG", "oneTime"))).toBeInTheDocument();
	});

	it("asks an organization nothing and sends no consent", async () => {
		render(<CreditPackDialog open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: /5,000 credits/ }));
		await waitFor(() => expect(h.createCreditPackIntent).toHaveBeenCalledWith("s", undefined));
		expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
	});
});
