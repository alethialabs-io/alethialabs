// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #5445 review of 3aae22463 — the checkout form's half of "nothing typed at checkout is lost".
//
// 1. The billing details reach the server BEFORE the card is confirmed (`beforeConfirm`). They used to
//    be saved only after the charge, so a crash between the two lost them, and a recovered setup asked
//    for the tax id again.
// 2. A refusal there stops the charge and is shown under the field — the customer has not paid.
// 3. The form applies the server's caps (lib/billing/billing-field-caps.ts). It used to accept any
//    length; the server then refused the whole record after the charge, and the caller swallowed it.
//
// Against 3aae22463 every case here fails: there is no `beforeConfirm`, so the card is confirmed with
// nothing saved, and an over-cap field is charged for.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { StripePaymentElementOptions } from "@stripe/stripe-js";
import type React from "react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const confirmPayment = vi.fn();
const elementsSubmit = vi.fn();
const elementOptions = vi.hoisted(() => ({ last: null as StripePaymentElementOptions | null }));

// The Payment Element reports `ready` once mounted, as Stripe's does; the form waits for it.
vi.mock("@stripe/react-stripe-js", () => ({
	PaymentElement: ({ options, onReady }: { options: StripePaymentElementOptions; onReady?: () => void }) => {
		elementOptions.last = options;
		useEffect(() => onReady?.(), [onReady]);
		return <div data-testid="payment-element" />;
	},
	useStripe: () => ({ confirmPayment }),
	useElements: () => ({ submit: elementsSubmit }),
}));
// The real picker is a popover; a native select reports the same value through the same onChange.
vi.mock("@repo/ui/country-select", () => ({
	CountrySelect: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
		<select aria-label="Country" value={value} onChange={(e) => onChange(e.target.value)}>
			<option value="">Select</option>
			<option value="DE">Germany</option>
		</select>
	),
}));

import {
	BillingCheckoutForm,
	type CheckoutRefusal,
	type CollectedBilling,
} from "@/components/billing/billing-checkout-form";

/** Renders the form with the given hooks; returns the user driver. */
function renderForm(
	onPaid: (b: CollectedBilling) => Promise<void>,
	beforeConfirm?: (b: CollectedBilling) => Promise<CheckoutRefusal | null>,
): ReturnType<typeof userEvent.setup> {
	const user = userEvent.setup();
	const element: React.ReactElement = (
		<BillingCheckoutForm
			quote={null}
			meta={{ name: "Team" }}
			currency="eur"
			submitLabel="Create"
			onPaid={onPaid}
			beforeConfirm={beforeConfirm}
		/>
	);
	render(element);
	return user;
}

/** Fills the required fields, with `line1` as given. */
async function fill(user: ReturnType<typeof userEvent.setup>, line1 = "Hauptstr. 1") {
	await user.type(screen.getByLabelText("Full name"), "Acme GmbH");
	await user.selectOptions(screen.getByLabelText("Country"), "DE");
	await user.click(screen.getByLabelText("Address line 1"));
	await user.paste(line1);
	await user.type(screen.getByLabelText("City"), "Berlin");
	await user.type(screen.getByLabelText("Postal code"), "10115");
}

beforeEach(() => {
	vi.clearAllMocks();
	confirmPayment.mockResolvedValue({ paymentIntent: { status: "succeeded" } });
	elementsSubmit.mockResolvedValue({});
});

describe("BillingCheckoutForm — the details are saved before the charge", () => {
	it("hands the details to beforeConfirm BEFORE the card is confirmed, then charges and calls onPaid", async () => {
		const order: string[] = [];
		const beforeConfirm = vi.fn(async () => {
			order.push("save");
			return null;
		});
		confirmPayment.mockImplementation(async () => {
			order.push("charge");
			return { paymentIntent: { status: "succeeded" } };
		});
		const onPaid = vi.fn(async () => {
			order.push("paid");
		});
		const user = renderForm(onPaid, beforeConfirm);
		await fill(user);
		await user.click(screen.getByRole("button", { name: "Create" }));

		await vi.waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
		expect(order).toEqual(["save", "charge", "paid"]);
		expect(beforeConfirm).toHaveBeenCalledWith(
			expect.objectContaining({ name: "Acme GmbH", line1: "Hauptstr. 1", country: "DE" }),
		);
	});

	it("a refusal stops the charge and is shown under the field it names", async () => {
		const onPaid = vi.fn(async () => {});
		const user = renderForm(onPaid, async () => ({ field: "line1", message: "Use at most 200 characters." }));
		await fill(user);
		await user.click(screen.getByRole("button", { name: "Create" }));

		expect(await screen.findByText("Use at most 200 characters.")).toBeInTheDocument();
		expect(confirmPayment).not.toHaveBeenCalled();
		expect(onPaid).not.toHaveBeenCalled();
	});

	it("a save that fails stops the charge and says the customer was not charged", async () => {
		const onPaid = vi.fn(async () => {});
		const user = renderForm(onPaid, async () => {
			throw new Error("network");
		});
		await fill(user);
		await user.click(screen.getByRole("button", { name: "Create" }));

		expect(await screen.findByText(/you have not been charged/i)).toBeInTheDocument();
		expect(confirmPayment).not.toHaveBeenCalled();
	});
});

describe("BillingCheckoutForm — the server's caps", () => {
	it("an address line over the server's cap is refused in the form — nothing is saved and nothing is charged", async () => {
		const beforeConfirm = vi.fn(async () => null);
		const onPaid = vi.fn(async () => {});
		const user = renderForm(onPaid, beforeConfirm);
		await fill(user, "x".repeat(201));
		await user.click(screen.getByRole("button", { name: "Create" }));

		expect(await screen.findByText("Use at most 200 characters.")).toBeInTheDocument();
		expect(beforeConfirm).not.toHaveBeenCalled();
		expect(confirmPayment).not.toHaveBeenCalled();
	});
});

describe("BillingCheckoutForm — the Payment Element, card only", () => {
	it("draws the Payment Element with no wallets and leaves the name and address to our fields", () => {
		renderForm(vi.fn(async () => {}));
		expect(screen.getByTestId("payment-element")).toBeInTheDocument();
		expect(elementOptions.last?.wallets).toEqual({ applePay: "never", googlePay: "never", link: "never" });
		expect(elementOptions.last?.fields).toEqual({ billingDetails: { name: "never", address: "never" } });
	});

	it("confirms inline (3-D Secure in Stripe's modal) with a /checkout/return fallback and the typed details", async () => {
		const onPaid = vi.fn(async () => {});
		const user = renderForm(onPaid);
		await fill(user);
		await user.click(screen.getByRole("button", { name: "Create" }));

		await vi.waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
		const [args] = confirmPayment.mock.calls[0] ?? [];
		expect(args.redirect).toBe("if_required");
		expect(args.confirmParams.return_url).toMatch(/\/checkout\/return\?next=%2F/);
		expect(args.confirmParams.payment_method_data.billing_details).toEqual({
			name: "Acme GmbH",
			address: { line1: "Hauptstr. 1", line2: "", city: "Berlin", state: "", postal_code: "10115", country: "DE" },
		});
	});

	it("a declined card is said on the form and nothing is handed on", async () => {
		confirmPayment.mockResolvedValue({ error: { message: "Your card was declined." } });
		const onPaid = vi.fn(async () => {});
		const user = renderForm(onPaid);
		await fill(user);
		await user.click(screen.getByRole("button", { name: "Create" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Your card was declined.");
		expect(onPaid).not.toHaveBeenCalled();
	});

	it("incomplete card fields stop the purchase before anything is saved", async () => {
		elementsSubmit.mockResolvedValue({ error: { message: "Your card number is incomplete." } });
		const beforeConfirm = vi.fn(async () => null);
		const user = renderForm(vi.fn(async () => {}), beforeConfirm);
		await fill(user);
		await user.click(screen.getByRole("button", { name: "Create" }));

		expect(await screen.findByText("Your card number is incomplete.")).toBeInTheDocument();
		expect(beforeConfirm).not.toHaveBeenCalled();
		expect(confirmPayment).not.toHaveBeenCalled();
	});
});

describe("BillingCheckoutForm — the order summary", () => {
	it("shows the invoice's net, its VAT on its own line, the total and the monthly charge", () => {
		render(
			<BillingCheckoutForm
				quote={{
					net: { minor: 2900, currency: "eur" },
					tax: { minor: 580, currency: "eur" },
					total: { minor: 3480, currency: "eur" },
					renews: "month",
				}}
				meta={{ name: "Pro" }}
				currency="eur"
				submitLabel="Create"
				onPaid={vi.fn(async () => {})}
			/>,
		);
		const summary = screen.getByTestId("checkout-order-summary");
		expect(summary).toHaveTextContent("Subtotal (excl. VAT)");
		expect(summary).toHaveTextContent("VAT (20%)");
		expect(screen.getByTestId("checkout-total")).toHaveTextContent("34.80");
		expect(summary).toHaveTextContent(/Then .*34\.80 per month, VAT included/);
	});

	it("without the invoice's figures, says the VAT is calculated at payment rather than guessing it", () => {
		renderForm(vi.fn(async () => {}));
		const summary = screen.getByTestId("checkout-order-summary");
		expect(summary).toHaveTextContent("Calculated at payment");
		expect(screen.getByTestId("checkout-total")).toHaveTextContent("+ VAT");
	});

	// One seat line, not a "N seats" line beside a "1 member $0 Included" row: the owner is one of the
	// seats the invoice bills, and only viewers are free.
	it("states a multi-seat plan as ONE seat line, with no free member row", () => {
		render(
			<BillingCheckoutForm
				quote={{
					net: { minor: 11600, currency: "eur" },
					tax: { minor: 2320, currency: "eur" },
					total: { minor: 13920, currency: "eur" },
					renews: "month",
				}}
				meta={{ name: "Pro" }}
				unitAmount={{ minor: 2900, currency: "eur" }}
				currency="eur"
				submitLabel="Upgrade"
				onPaid={vi.fn(async () => {})}
			/>,
		);
		const summary = screen.getByTestId("checkout-order-summary");
		expect(summary).toHaveTextContent(/4 seats × .*29\.00 per month/);
		expect(summary).not.toHaveTextContent(/1 member/);
		expect(summary).not.toHaveTextContent(/Included/);
		expect(summary).toHaveTextContent("Viewers are free.");
	});

	it("names a single seat as one seat, and a flat plan as no seats at all", () => {
		const { unmount } = render(
			<BillingCheckoutForm
				quote={null}
				meta={{ name: "Pro", priceMonthly: { usd: 2900, eur: 2900 } }}
				currency="eur"
				submitLabel="Upgrade"
				onPaid={vi.fn(async () => {})}
			/>,
		);
		expect(screen.getByTestId("checkout-order-summary")).toHaveTextContent(/1 seat × .*29\.00 per month/);
		unmount();
		render(
			<BillingCheckoutForm
				quote={null}
				meta={{ name: "AI Plus", priceMonthly: { usd: 2000, eur: 2000 } }}
				currency="eur"
				perSeat={false}
				submitLabel="Subscribe"
				onPaid={vi.fn(async () => {})}
			/>,
		);
		const flat = screen.getByTestId("checkout-order-summary");
		expect(flat).not.toHaveTextContent(/seat/);
		expect(flat).toHaveTextContent("per month");
	});
});
