// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Upgrade to Pro sheet, as a Bulgarian individual saw it in a real test purchase: the charge was
// right (EUR, €18.00 + VAT 20% €3.60 = €21.60), and the sheet around it said otherwise.
//   · The plan summary read "Pro $20 / seat / mo" on every step, and "What's included" said "$20/mo"
//     of usage credit beside an order summary saying "Included credit €18.00".
//   · The payment step offered a USD/EUR toggle the server ignores for an EU consumer (#8378).
//   · The address step suggested "Acme GmbH, 123 Main St, Berlin 10115" to a Bulgarian individual.
// The price label itself is useLivePlanPrice's (stubbed here per currency); what is under test is
// that the sheet asks for the buyer's currency and shows the consumer price beside it.

import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/checkout", () => ({
	checkoutRail: async () => ({ provider: "stripe" }),
	startCheckout: async () => ({ ok: true, data: { provider: "stripe" } }),
}));

const { salesOpen, declarePayer, payerConversionStatus, createSubscriptionIntent } = vi.hoisted(() => ({
	salesOpen: vi.fn<() => Promise<{ open: boolean; currency: "usd" | "eur" }>>(),
	declarePayer: vi.fn(),
	payerConversionStatus: vi.fn(),
	createSubscriptionIntent: vi.fn(),
}));

vi.mock("@/lib/rpc/client", () => ({
	orpc: createTanstackQueryUtils({ billing: { salesOpen: () => salesOpen() } }),
}));
vi.mock("@/app/server/actions/billing", () => ({
	createSubscriptionIntent: (...args: unknown[]) => createSubscriptionIntent(...args),
	saveTaxId: vi.fn(),
	updateBillingAddress: vi.fn(),
}));
vi.mock("@/app/server/actions/legal", () => ({
	declarePayer: (...args: unknown[]) => declarePayer(...args),
	payerConversionStatus: (...args: unknown[]) => payerConversionStatus(...args),
}));
vi.mock("@/app/server/actions/org-settings", () => ({ updateOrgPrimaryAddress: vi.fn() }));
vi.mock("@/lib/auth/client", () => ({ authClient: { organization: { inviteMember: vi.fn() } } }));
vi.mock("@/components/providers/viewer-provider", () => ({
	useViewer: () => ({ viewer: { email: "owner@example.com" } }),
}));
vi.mock("@/lib/stores/use-workspace-store", () => ({
	useWorkspaceStore: (pick: (s: { fetchWorkspace: () => Promise<void> }) => unknown) =>
		pick({ fetchWorkspace: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/billing/billing-checkout-form", () => ({
	billingAddressFrom: vi.fn(),
	BillingCheckoutForm: ({ currency }: { currency: string }) => <p>card form in {currency}</p>,
}));
vi.mock("@/components/billing/stripe-elements", () => ({
	StripeElementsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/billing/currency-toggle", () => ({ CurrencyToggle: () => <p>currency toggle</p> }));
vi.mock("@/lib/billing/use-live-plan-price", () => ({
	useLivePlanPrice: (_plan: string, currency: string) =>
		currency === "eur"
			? { unitAmount: null, label: "€18 / seat / mo", consumerLabel: "€21.60 incl. 20% VAT for EU consumers" }
			: { unitAmount: null, label: "$20 / seat / mo", consumerLabel: "$24.00 incl. 20% VAT for EU consumers" },
}));
vi.mock("@repo/ui/country-select", () => ({
	CountrySelect: ({ value, onChange }: { value: string; onChange: (code: string) => void }) => (
		<select aria-label="Billing country" value={value} onChange={(e) => onChange(e.target.value)}>
			<option value="">Select a country</option>
			<option value="BG">Bulgaria</option>
			<option value="US">United States</option>
		</select>
	),
}));

import type React from "react";
import { immediateStartRequest } from "@repo/legal/commerce";
import { UpgradeOrgSheet } from "@/components/org/upgrade-org-sheet";

/** Renders the open sheet under a fresh query client. */
function renderOpen() {
	const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
	return render(
		<QueryClientProvider client={client}>
			<UpgradeOrgSheet open onOpenChange={vi.fn()} orgSlug="acme" />
		</QueryClientProvider>,
	);
}

/** Declares a Bulgarian individual and fills the address step, up to (not including) Continue. */
async function declareBulgarianIndividual(user: ReturnType<typeof userEvent.setup>) {
	await user.click(await screen.findByRole("radio", { name: /An individual/ }));
	await user.selectOptions(screen.getByRole("combobox", { name: "Billing country" }), "BG");
	await user.click(screen.getByRole("button", { name: /Continue to payment/ }));
	await user.type(await screen.findByRole("textbox", { name: /Billing name/ }), "Иван Иванов");
	await user.type(screen.getByRole("textbox", { name: /Address line 1/ }), "ул. Шипка 1");
	await user.type(screen.getByRole("textbox", { name: /City/ }), "София");
	await user.type(screen.getByRole("textbox", { name: /Postal code/ }), "1000");
	await user.click(screen.getByRole("checkbox", { name: immediateStartRequest("bg-BG", "periodic") }));
}

beforeEach(() => {
	vi.clearAllMocks();
	salesOpen.mockResolvedValue({ open: true, currency: "usd" });
	declarePayer.mockResolvedValue(undefined);
	payerConversionStatus.mockResolvedValue({ allowed: true });
});

describe("UpgradeOrgSheet — the buyer's currency", () => {
	it("prices the plan in EUR, with the VAT-inclusive price, as soon as an EU consumer is declared", async () => {
		const user = userEvent.setup();
		renderOpen();

		// Undeclared, on a USD request: the request's currency, and no consumer line in dollars.
		expect(await screen.findByText("$20 / seat / mo")).toBeInTheDocument();
		expect(screen.getByText("$20/mo toward metered runner-minutes")).toBeInTheDocument();
		expect(screen.queryByText(/incl\. 20% VAT/)).toBeNull();

		await user.click(await screen.findByRole("radio", { name: /An individual/ }));
		await user.selectOptions(screen.getByRole("combobox", { name: "Billing country" }), "BG");

		expect(await screen.findByText("€18 / seat / mo")).toBeInTheDocument();
		expect(screen.getByText("€21.60 incl. 20% VAT for EU consumers")).toBeInTheDocument();
		expect(screen.getByText("€18/mo toward metered runner-minutes")).toBeInTheDocument();
		expect(screen.queryByText("$20 / seat / mo")).toBeNull();
	});

	it("starts in EUR when the request's own currency is EUR", async () => {
		salesOpen.mockResolvedValue({ open: true, currency: "eur" });
		renderOpen();
		expect(await screen.findByText("€18 / seat / mo")).toBeInTheDocument();
	});

	it("offers no USD/EUR toggle when the server pinned the buyer to EUR, and keeps the summary in EUR", async () => {
		createSubscriptionIntent.mockResolvedValue({
			clientSecret: "cs_1",
			subscriptionId: "sub_1",
			currency: "eur",
			currencyPinned: true,
			quote: null,
		});
		const user = userEvent.setup();
		renderOpen();

		await declareBulgarianIndividual(user);
		await user.click(screen.getByRole("button", { name: /Continue to payment/ }));

		expect(await screen.findByText("card form in eur")).toBeInTheDocument();
		expect(screen.queryByText("currency toggle")).toBeNull();
		expect(screen.getByText("€18 / seat / mo")).toBeInTheDocument();
		expect(screen.getByText("€21.60 incl. 20% VAT for EU consumers")).toBeInTheDocument();
	});

	it("offers the toggle when the server did not pin the currency", async () => {
		createSubscriptionIntent.mockResolvedValue({
			clientSecret: "cs_1",
			subscriptionId: "sub_1",
			currency: "eur",
			currencyPinned: false,
			quote: null,
		});
		const user = userEvent.setup();
		renderOpen();

		await declareBulgarianIndividual(user);
		await user.click(screen.getByRole("button", { name: /Continue to payment/ }));

		expect(await screen.findByText("card form in eur")).toBeInTheDocument();
		expect(screen.getByText("currency toggle")).toBeInTheDocument();
	});
});

describe("UpgradeOrgSheet — the address step's hints", () => {
	it("suggests no company and no German address to a Bulgarian individual", async () => {
		const user = userEvent.setup();
		renderOpen();

		await user.click(await screen.findByRole("radio", { name: /An individual/ }));
		await user.selectOptions(screen.getByRole("combobox", { name: "Billing country" }), "BG");
		await user.click(screen.getByRole("button", { name: /Continue to payment/ }));

		const name = await screen.findByRole("textbox", { name: /Billing name/ });
		for (const sample of ["Acme GmbH", "123 Main St", "Berlin", "10115"]) {
			expect(screen.queryByPlaceholderText(sample)).toBeNull();
		}
		// An individual's billing name is their own: the browser autofills it as a name.
		expect(name).toHaveAttribute("autocomplete", "name");
	});
});
