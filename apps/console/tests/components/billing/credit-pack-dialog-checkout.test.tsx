// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The credit-pack dialog's Stripe path: picking a pack raises its invoice, and the confirm step is
// our order summary (the invoice's net, VAT and total) above the Payment Element — card only, no
// wallets — confirmed inline with a /checkout/return fallback for a forced 3-D Secure redirect.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { StripePaymentElementOptions } from "@stripe/stripe-js";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	createCreditPackIntent: vi.fn(),
	confirmPayment: vi.fn(),
	elementOptions: null as StripePaymentElementOptions | null,
}));

vi.mock("@/app/server/actions/billing", () => ({
	createCreditPackIntent: (...args: unknown[]) => h.createCreditPackIntent(...args),
	getAiUsageSummary: async () => ({ tier: "ai_plus", paidTiersEnabled: true, purchasedBalance: 0 }),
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

import { CreditPackDialog } from "@/components/billing/credit-pack-dialog";

beforeEach(() => {
	h.createCreditPackIntent.mockReset();
	h.confirmPayment.mockReset();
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
