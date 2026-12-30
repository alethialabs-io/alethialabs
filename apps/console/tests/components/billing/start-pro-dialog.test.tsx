// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "Start Pro" modal (first-run redraw 2026-12-29): the organization choice with the disabled
// ones saying why, the price, and each outcome of the purchase shown where it belongs.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StartProOrg, StartProView } from "@/app/server/actions/start-pro";

const startProFor = vi.fn();
const replace = vi.fn();
const push = vi.fn();

const declareStartProPayer = vi.fn();

vi.mock("@/app/server/actions/start-pro", () => ({
	startProFor: (...args: unknown[]) => startProFor(...args),
	declareStartProPayer: (...args: unknown[]) => declareStartProPayer(...args),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
// The two forms are their own components with their own tests; here each is a stand-in that shows
// what the modal handed it and answers with fixed facts.
vi.mock("@/components/billing/payer-declaration-form", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/components/billing/payer-declaration-form")>();
	return {
		...actual,
		PayerDeclarationForm: ({ onDeclare }: { onDeclare: (next: unknown) => void }) => (
			<button
				type="button"
				onClick={() => onDeclare({ capacity: "consumer", billingCountry: "FR", authorityAttestation: null })}
			>
				Declare a consumer in France
			</button>
		),
		BillingAddressForm: ({ country, capacity }: { country: string; capacity: string }) => (
			<p>{`Address form for a ${capacity} in ${country}`}</p>
		),
	};
});
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace, refresh: vi.fn() }),
	useSearchParams: () => new URLSearchParams(),
}));

import { StartProDialog } from "@/components/billing/start-pro-dialog";

/** An organization row as the server lists it. */
function org(slug: string, blocked: StartProOrg["blocked"] = null, extra: Partial<StartProOrg> = {}): StartProOrg {
	return {
		id: `id-${slug}`,
		slug,
		name: `Org ${slug}`,
		blocked,
		currency: "eur",
		priceCents: 1800,
		consumerPrice: false,
		priceQuote: "price_pro_now+price_meter_now",
		payer: null,
		...extra,
	};
}

/** Renders the modal on `orgSlug` with these organizations. */
function renderIt(
	orgs: StartProOrg[],
	orgSlug = "acme",
	trialDays: number | null = null,
	cardCheckoutRefusal: string | null = null,
) {
	const view: StartProView = { orgs, includedMinutes: 500, trialDays, cardCheckoutRefusal };
	return render(<StartProDialog view={view} orgSlug={orgSlug} shownCurrency={null} />);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("StartProDialog — the choice", () => {
	it("names the price and disables organizations already on a plan or not owned, saying why", () => {
		renderIt([
			org("acme"),
			org("big", { kind: "plan", plan: "Enterprise" }),
			org("theirs", { kind: "not-owner", owner: "Rafael Costa" }),
		]);

		expect(screen.getByRole("dialog", { name: "Start Pro" })).toBeInTheDocument();
		expect(screen.getByText(/per seat a month excl\. VAT, 500 runner minutes included/)).toBeInTheDocument();
		expect(screen.getByRole("radio", { name: /Org acme/ })).toBeChecked();
		expect(screen.getByRole("radio", { name: /Org big/ })).toBeDisabled();
		expect(screen.getByText("On Enterprise already")).toBeInTheDocument();
		expect(screen.getByText("Ask Rafael Costa, an owner, to buy a plan")).toBeInTheDocument();
	});

	it("states an EU consumer's price with VAT, on the same basis as the other purchase sheets", () => {
		renderIt([org("acme", null, { consumerPrice: true })]);
		// €18.00 net + 20% Bulgarian VAT = €21.60.
		expect(screen.getByText(/21\.60.*per seat a month incl\. 20% VAT/)).toBeInTheDocument();
	});

	it("moves to another organization's Overview with the modal still open", async () => {
		const user = userEvent.setup();
		renderIt([org("acme"), org("blue")]);

		await user.click(screen.getByRole("radio", { name: /Org blue/ }));
		expect(replace).toHaveBeenCalledWith("/blue?start=pro");
	});

	it("offers the card-less trial while the account holds it, and paying now beside it", async () => {
		startProFor.mockResolvedValue({ ok: true, data: { kind: "needs-payer", message: "Tell us who is buying." } });
		const user = userEvent.setup();
		renderIt([org("acme")], "acme", 30);
		expect(screen.getByRole("button", { name: "Start 30-day free trial" })).toBeEnabled();
		expect(screen.getByText(/30 days free, no card/)).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Pay now" }));
		expect(startProFor).toHaveBeenCalledWith({ orgId: "id-acme", via: "checkout", priceQuote: "price_pro_now+price_meter_now" });
	});

	it("Not now closes the modal", async () => {
		const user = userEvent.setup();
		renderIt([org("acme")]);
		await user.click(screen.getByRole("button", { name: "Not now" }));
		expect(replace).toHaveBeenCalledWith("/acme");
	});
});

describe("StartProDialog — what the purchase answered", () => {
	it("shows a refusal as a problem notice, with the plan unchanged", async () => {
		startProFor.mockResolvedValue({
			ok: true,
			data: { kind: "refused", reason: "market_closed", message: "Pro isn't on sale in Germany yet." },
		});
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Pro isn't on sale in Germany yet.");
		expect(startProFor).toHaveBeenCalledWith({ orgId: "id-acme", via: "checkout", priceQuote: "price_pro_now+price_meter_now" });
	});

	it("asks for the payer facts when they are missing", async () => {
		startProFor.mockResolvedValue({ ok: true, data: { kind: "needs-payer", message: "Tell us who is buying." } });
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(await screen.findByRole("button", { name: "Declare a consumer in France" })).toBeInTheDocument();
	});

	it("sends pending terms to the accept-terms page, returning to the modal", async () => {
		startProFor.mockResolvedValue({ ok: true, data: { kind: "terms" } });
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		await vi.waitFor(() =>
			expect(push).toHaveBeenCalledWith(`/accept-terms?next=${encodeURIComponent("/acme?start=pro")}`),
		);
	});

	it("shows a purchase refusal's own sentence, not a generic retry", async () => {
		startProFor.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "Your account has already used its free Pro trial." },
		});
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Your account has already used its free Pro trial.");
		expect(screen.queryByText(/Checkout didn't open/)).toBeNull();
	});

	it("says checkout didn't open on an unexpected failure", async () => {
		startProFor.mockResolvedValue({ ok: false, error: { kind: "unexpected", ref: "ab12" } });
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/Checkout didn't open/);
	});

	it("lands a started trial on billing with its outcome", async () => {
		startProFor.mockResolvedValue({ ok: true, data: { kind: "trial-started", slug: "acme" } });
		const user = userEvent.setup();
		renderIt([org("acme")], "acme", 30);

		await user.click(screen.getByRole("button", { name: "Start 30-day free trial" }));
		await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/acme/~/settings/billing?checkout=trial"));
	});
});

describe("StartProDialog — a first-time buyer declares the payer", () => {
	it("goes on to the address with the facts just declared, not back to an empty payer form", async () => {
		startProFor
			.mockResolvedValueOnce({ ok: true, data: { kind: "needs-payer", message: "Tell us who is buying." } })
			.mockResolvedValueOnce({ ok: true, data: { kind: "needs-address" } });
		declareStartProPayer.mockResolvedValue({
			ok: true,
			data: { kind: "declared", price: { currency: "eur", priceCents: 1800, consumerPrice: true, priceQuote: "price_pro_now+price_meter_now" } },
		});
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		await user.click(await screen.findByRole("button", { name: "Declare a consumer in France" }));

		expect(await screen.findByText("Address form for a consumer in FR")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Declare a consumer in France" })).toBeNull();
		expect(declareStartProPayer).toHaveBeenCalledWith(
			expect.objectContaining({ capacity: "consumer", billingCountry: "FR" }),
			{ orgId: "id-acme" },
		);
	});

	it("a changed price is shown for review in place of the old one, and the next try sends its quote", async () => {
		startProFor.mockResolvedValueOnce({
			ok: true,
			data: {
				kind: "price-changed",
				message: "The price changed.",
				price: { currency: "usd", priceCents: 2500, consumerPrice: false, priceQuote: "price_pro_v2+price_meter_v2" },
			},
		});
		startProFor.mockReturnValueOnce(new Promise(() => undefined));
		const user = userEvent.setup();
		renderIt([org("acme", null, { currency: "usd", priceCents: 2000 })]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(await screen.findByText("The price changed.")).toBeInTheDocument();
		expect(screen.getByText(/\$25\.00.*per seat a month excl\. VAT/)).toBeInTheDocument();
		expect(screen.queryByText(/\$20\.00/)).toBeNull();

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(startProFor).toHaveBeenLastCalledWith({
			orgId: "id-acme",
			via: "checkout",
			priceQuote: "price_pro_v2+price_meter_v2",
		});
	});

	it("shows the price the declaration decides: a US view, then a French consumer, reads EUR incl. VAT", async () => {
		startProFor.mockResolvedValueOnce({ ok: true, data: { kind: "needs-payer", message: "Tell us who is buying." } });
		// The purchase that follows the declaration is held open, so the price is read before it answers.
		startProFor.mockReturnValueOnce(new Promise(() => undefined));
		declareStartProPayer.mockResolvedValue({
			ok: true,
			data: { kind: "declared", price: { currency: "eur", priceCents: 1800, consumerPrice: true, priceQuote: "price_pro_now+price_meter_now" } },
		});
		const user = userEvent.setup();
		renderIt([org("acme", null, { currency: "usd", priceCents: 2000 })]);
		expect(screen.getByText(/\$20\.00.*per seat a month excl\. VAT/)).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		await user.click(await screen.findByRole("button", { name: "Declare a consumer in France" }));

		// €18.00 net + 20% VAT = €21.60, and no dollar price is left on screen.
		expect(await screen.findByText(/21\.60.*per seat a month incl\. 20% VAT/)).toBeInTheDocument();
		expect(screen.queryByText(/\$20\.00/)).toBeNull();
	});
});

describe("StartProDialog — card checkout switched off on this deployment", () => {
	const off = "Paying by card isn't available yet.";

	it("says why and offers no way to pay now", () => {
		renderIt([org("acme")], "acme", null, off);
		expect(screen.getByText(off)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Continue to checkout" })).toBeNull();
		expect(startProFor).not.toHaveBeenCalled();
	});

	it("keeps the card-less trial, without Pay now beside it", () => {
		renderIt([org("acme")], "acme", 30, off);
		expect(screen.getByRole("button", { name: "Start 30-day free trial" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Pay now" })).toBeNull();
	});
});
