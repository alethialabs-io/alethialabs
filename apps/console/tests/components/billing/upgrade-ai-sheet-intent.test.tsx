// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6459 — the AI upgrade sheet's subscription intent. Since the ruling of 2026-12-29 the server decides
// the currency (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere — lib/billing/sale-currency.ts): the sheet offers no
// currency switch, prices the tiers in the organization's currency, and never names one to the intent.
//
// #6906 (REL-L3): AI Plus and AI Max are sold behind the same gate as Pro. When the server says
// nothing is on sale, the paid tiers are disabled with the launch state's own sentence.
//
// #7324: choosing a tier first declares the payer and takes the billing address; the intent waits
// for both and carries the address. The two forms are stubbed here to submit a fixed declaration —
// their own fields are pinned in tests/billing/payer-declaration-form.test.tsx.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The provider-neutral checkout (Paddle L4) routes this instance to Stripe, so the sheet's existing
// Stripe flow below is what runs — as it did before the routing existed.
vi.mock("@/app/server/actions/checkout", () => ({
	checkoutRail: async () => ({ provider: "stripe" }),
	startCheckout: async () => ({ ok: true, data: { provider: "stripe" } }),
}));
import type { LaunchState } from "@repo/legal/launch";
import type { CheckoutQuote } from "@/lib/billing/checkout-quote";

type Intent = { clientSecret: string; currency: "usd" | "eur"; quote?: CheckoutQuote | null };

const h = vi.hoisted(() => {
	/** The capacity the stubbed declaration declares; each test may change it. */
	const capacity = (): "organization" | "consumer" => "organization";
	return {
		createAiSubscriptionIntent: vi.fn(),
		getAiUsageSummary: vi.fn(),
		salesOpen: vi.fn<() => Promise<{ open: boolean; currency?: "usd" | "eur"; currencyLocked?: boolean }>>(),
		liveAiPrices: vi.fn<() => Promise<unknown>>(),
		capacity: capacity(),
	};
});

// The launch state the sheet reads; the beforeEach puts back today's real one (closed).
const launch = vi.hoisted(() => {
	const holder: { paid: LaunchState } = { paid: { status: "closed", lapsedAnnouncement: null } };
	return holder;
});
vi.mock(import("@repo/legal/launch"), async (importOriginal) => {
	const real = await importOriginal();
	return { ...real, paidLaunchState: () => ({ ...real.paidLaunchState(), paid: launch.paid }) };
});
vi.mock("@/lib/rpc/client", () => ({
	rpcClient: { billing: { salesOpen: () => h.salesOpen(), liveAiPrices: () => h.liveAiPrices() } },
}));

vi.mock("@/app/server/actions/billing", () => ({
	createAiSubscriptionIntent: (...args: unknown[]) => h.createAiSubscriptionIntent(...args),
	getAiUsageSummary: () => h.getAiUsageSummary(),
}));
vi.mock("@/app/server/actions/legal", () => ({
	declarePayer: vi.fn(async () => ({ capacity: "organization", billingCountry: "US" })),
	payerConversionStatus: vi.fn(async () => ({ allowed: true })),
}));
const ADDRESS = { name: "Acme", line1: "1 Main St", city: "NYC", postalCode: "10001", country: "US", state: "NY" };
vi.mock("@/components/billing/payer-declaration-form", () => ({
	declaredPayerFacts: (d: unknown) => d,
	refusalActionFor: () => null,
	PayerDeclarationForm: ({ onDeclare }: { onDeclare: (d: unknown) => void }) => (
		<button
			type="button"
			onClick={() =>
				onDeclare({
					capacity: h.capacity,
					billingCountry: "US",
					authorityAttestation: "CEO",
					vatIdStatus: null,
					vatId: null,
					billingState: "NY",
				})
			}
		>
			declare
		</button>
	),
	// Stands in for the address step: it ticks the immediate-start box exactly when it was asked to
	// (a consumer), and says whether it was asked.
	BillingAddressForm: ({
		onSubmit,
		immediateStart,
	}: {
		onSubmit: (a: unknown, consent: unknown) => void;
		immediateStart?: { locale: string; purchase: string } | null;
	}) => (
		<button
			type="button"
			data-asks={immediateStart ? `${immediateStart.locale}/${immediateStart.purchase}` : "nothing"}
			onClick={() =>
				onSubmit(ADDRESS, immediateStart ? { startNow: true, proportionalChargeAcknowledged: true } : null)
			}
		>
			address
		</button>
	),
}));
vi.mock("@/components/providers/viewer-provider", () => ({
	useViewer: () => ({ viewer: { email: "owner@example.com" } }),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("@/components/billing/billing-checkout-form", () => ({
	billingAddressFrom: vi.fn(),
	BillingCheckoutForm: ({ quote, submitLabel }: { quote: CheckoutQuote | null; submitLabel?: string }) => (
		<>
			<p>summary total {quote ? quote.total.minor : "none"}</p>
			<p>order button: {submitLabel}</p>
		</>
	),
}));
// The provider names the intent it was created for — the Payment Element confirms that intent.
vi.mock("@/components/billing/stripe-elements", () => ({
	StripeElementsProvider: ({ clientSecret, children }: { clientSecret: string; children: ReactNode }) => (
		<>
			<p>pay with {clientSecret}</p>
			{children}
		</>
	),
}));
import { UpgradeAiSheet } from "@/components/billing/upgrade-ai-sheet";

/** Chooses AI Plus, then submits the stubbed declaration and address steps. */
async function chooseAndDeclare(): Promise<void> {
	fireEvent.click(await screen.findByRole("button", { name: "Upgrade to AI Plus" }));
	fireEvent.click(await screen.findByRole("button", { name: "declare" }));
	fireEvent.click(await screen.findByRole("button", { name: "address" }));
}

/** A promise the test settles by hand. */
function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

beforeEach(() => {
	h.capacity = "organization";
	h.createAiSubscriptionIntent.mockReset();
	h.getAiUsageSummary.mockResolvedValue({ tier: "ai_free", paidTiersEnabled: true });
	h.salesOpen.mockReset();
	h.salesOpen.mockResolvedValue({ open: true });
	// The live AI prices are unread by default: the cards show the catalog and the purchase sends no quote.
	h.liveAiPrices.mockReset();
	h.liveAiPrices.mockRejectedValue(new Error("unread"));
	launch.paid = { status: "closed", lapsedAnnouncement: null };
});

describe("UpgradeAiSheet — the subscription intent", () => {
	it("prices the tiers in the organization's currency and asks the intent without naming one", async () => {
		h.salesOpen.mockResolvedValue({ open: true, currency: "eur", currencyLocked: true });
		h.createAiSubscriptionIntent.mockResolvedValueOnce({ clientSecret: "cs_eur", currency: "eur", quote: null });

		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		expect(await screen.findByText("€18")).toBeTruthy();
		expect(screen.getByText("€90")).toBeTruthy();
		expect(screen.queryByText("$20")).toBeNull();

		await chooseAndDeclare();
		await waitFor(() =>
			expect(h.createAiSubscriptionIntent).toHaveBeenLastCalledWith("ai_plus", { billingAddress: ADDRESS, priceQuote: null }),
		);
		expect(await screen.findByText("pay with cs_eur")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /EUR|USD/ })).toBeNull();
	});

	// The server answers in words when it could not confirm a live subscription's currency (it refuses
	// rather than guess): the sheet shows that sentence, not the generic failure, and no payment form.
	it("shows the server's sentence when the billing currency could not be confirmed", async () => {
		const sentence =
			"We could not confirm your current subscription's billing currency with Stripe just now, so nothing was started and nothing was charged. Try again in a few minutes.";
		h.createAiSubscriptionIntent.mockResolvedValueOnce({ error: sentence });

		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		await chooseAndDeclare();

		expect(await screen.findByText(sentence)).toBeTruthy();
		expect(screen.queryByText(/Couldn't start the purchase/)).toBeNull();
		expect(screen.queryByText(/pay with/)).toBeNull();
	});

	it("prices the tiers in USD for an organization outside the EU", async () => {
		h.salesOpen.mockResolvedValue({ open: true, currency: "usd", currencyLocked: false });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		expect(await screen.findByText("$20")).toBeTruthy();
		expect(screen.getByText("$100")).toBeTruthy();
	});

	it("a reopening never shows the previous opening's payment form, however the sheet was closed", async () => {
		const first = deferred<Intent>();
		const second = deferred<Intent>();
		h.createAiSubscriptionIntent.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		const { rerender } = render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		await chooseAndDeclare();
		await act(async () => first.resolve({ clientSecret: "cs_first", currency: "usd" }));
		expect(screen.getByText("pay with cs_first")).toBeTruthy();

		// The PARENT closes and reopens it, without going through the sheet's own close.
		rerender(<UpgradeAiSheet open={false} onOpenChange={() => {}} />);
		rerender(<UpgradeAiSheet open onOpenChange={() => {}} />);
		expect(screen.queryByText("pay with cs_first")).toBeNull();

		await act(async () => second.resolve({ clientSecret: "cs_second", currency: "usd" }));
		expect(screen.getByText("pay with cs_second")).toBeTruthy();
	});

	it("draws the Payment Element path with the intent's own invoice figures as the order summary", async () => {
		h.createAiSubscriptionIntent.mockResolvedValueOnce({
			clientSecret: "cs_quoted",
			currency: "eur",
			quote: {
				net: { minor: 2000, currency: "eur" },
				tax: { minor: 400, currency: "eur" },
				total: { minor: 2400, currency: "eur" },
				renews: "month",
			},
		});
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		await chooseAndDeclare();
		expect(await screen.findByText("pay with cs_quoted")).toBeTruthy();
		expect(screen.getByText("summary total 2400")).toBeTruthy();
	});
});

describe("UpgradeAiSheet — what is shown is what is charged", () => {
	const live = (minor: number, priceQuote: string) => ({
		ai_free: { amounts: {}, currency: "usd", interval: "month", label: "Free", priceQuote: null },
		ai_plus: { amounts: { usd: { minor, currency: "usd" } }, currency: "usd", interval: "month", label: "", priceQuote },
		ai_max: { amounts: {}, currency: "usd", interval: "month", label: "", priceQuote: null },
	});

	it("shows the live price and sends its quote with the purchase", async () => {
		h.salesOpen.mockResolvedValue({ open: true, currency: "usd", currencyLocked: false });
		h.liveAiPrices.mockResolvedValue(live(2500, "price_plus_live"));
		h.createAiSubscriptionIntent.mockResolvedValueOnce({ clientSecret: "cs_live", currency: "usd", quote: null });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		expect(await screen.findByText("$25")).toBeTruthy();
		await chooseAndDeclare();
		await waitFor(() =>
			expect(h.createAiSubscriptionIntent).toHaveBeenLastCalledWith("ai_plus", {
				billingAddress: ADDRESS,
				priceQuote: "price_plus_live",
			}),
		);
	});

	it("a changed price is refused with the server's sentence, nothing to pay, and the prices are read again", async () => {
		h.liveAiPrices.mockResolvedValue(live(2000, "price_plus_old"));
		const sentence = "The price changed since this page loaded. Nothing was charged. Review the new price, then try again.";
		h.createAiSubscriptionIntent.mockResolvedValueOnce({ error: sentence, priceChanged: true });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		await waitFor(() => expect(h.liveAiPrices).toHaveBeenCalledTimes(1));
		await chooseAndDeclare();
		expect(await screen.findByText(sentence)).toBeTruthy();
		expect(screen.queryByText(/pay with/)).toBeNull();
		await waitFor(() => expect(h.liveAiPrices).toHaveBeenCalledTimes(2));
	});
});

describe("UpgradeAiSheet — a consumer's immediate-start consent", () => {
	it("asks a consumer on the address step, carries the consent to the intent, and labels the order", async () => {
		h.capacity = "consumer";
		h.createAiSubscriptionIntent.mockResolvedValueOnce({ clientSecret: "cs_c", currency: "usd", quote: null });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: "Upgrade to AI Plus" }));
		fireEvent.click(await screen.findByRole("button", { name: "declare" }));
		const address = await screen.findByRole("button", { name: "address" });
		expect(address.getAttribute("data-asks")).toBe("en/periodic");
		fireEvent.click(address);

		await waitFor(() =>
			expect(h.createAiSubscriptionIntent).toHaveBeenCalledWith("ai_plus", {
				billingAddress: ADDRESS,
				priceQuote: null,
				immediateStart: { startNow: true, proportionalChargeAcknowledged: true },
			}),
		);
		expect(await screen.findByText("order button: Order with an obligation to pay")).toBeTruthy();
	});

	it("asks an organization nothing, and keeps its own order button", async () => {
		h.createAiSubscriptionIntent.mockResolvedValueOnce({ clientSecret: "cs_o", currency: "usd", quote: null });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: "Upgrade to AI Plus" }));
		fireEvent.click(await screen.findByRole("button", { name: "declare" }));
		const address = await screen.findByRole("button", { name: "address" });
		expect(address.getAttribute("data-asks")).toBe("nothing");
		fireEvent.click(address);
		expect(await screen.findByText("order button: Subscribe to AI Plus")).toBeTruthy();
	});
});

describe("UpgradeAiSheet — the launch state (#6906)", () => {
	it("open: the paid tiers are offered", async () => {
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);
		const plus = await screen.findByRole("button", { name: "Upgrade to AI Plus" });
		expect(plus).toBeEnabled();
		expect(screen.getByRole("button", { name: "Upgrade to AI Max" })).toBeEnabled();
	});

	it("closed: the paid tiers say they are not on sale and cannot be chosen", async () => {
		h.salesOpen.mockResolvedValue({ open: false });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);

		const buttons = await screen.findAllByRole("button", { name: "Not on sale yet" });
		expect(buttons).toHaveLength(2);
		for (const button of buttons) expect(button).toBeDisabled();
		expect(screen.queryByRole("button", { name: /Upgrade to AI/ })).toBeNull();
		expect(screen.queryByText("Coming soon")).toBeNull();
		expect(h.createAiSubscriptionIntent).not.toHaveBeenCalled();
	});

	it("announced: the disabled tiers name the promised date", async () => {
		launch.paid = { status: "announced", from: "2099-02-15" };
		h.salesOpen.mockResolvedValue({ open: false });
		render(<UpgradeAiSheet open onOpenChange={() => {}} />);

		const buttons = await screen.findAllByRole("button", {
			name: "Paid plans available from 15 Feb 2099",
		});
		expect(buttons).toHaveLength(2);
		for (const button of buttons) expect(button).toBeDisabled();
	});
});
