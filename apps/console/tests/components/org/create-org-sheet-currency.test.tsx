// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create-a-team sheet prices its plan in the buyer's currency, by the same rule as the Upgrade to
// Pro sheet (lib/billing/sheet-currency.ts, #8520) — #8541. Before, it priced in the intent's currency
// only, which is USD until the payment step: a Bulgarian consumer read "Pro $20 / seat / mo" here
// while the upgrade sheet said €18. Since the ruling of 2026-12-29 the declared billing country decides
// (EUR in the EU, the EEA, Andorra, Monaco, San Marino and Vatican City, USD elsewhere), and there is no currency toggle.
// The price label itself is useLivePlanPrice's (stubbed here per currency); what is under test is
// that the sheet asks for the buyer's currency and shows the consumer price beside it.

import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/checkout", () => ({
	checkoutRail: async () => ({ provider: "stripe" }),
	startCheckout: async () => ({ ok: true, data: { provider: "stripe" } }),
}));

const { salesOpen, createIntent, conversionStatus, getProOffer } = vi.hoisted(() => ({
	salesOpen: vi.fn<() => Promise<{ open: boolean; currency: "usd" | "eur"; currencyLocked?: boolean }>>(),
	createIntent: vi.fn(),
	conversionStatus: vi.fn(),
	getProOffer: vi.fn(),
}));

vi.mock("@/lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/rpc/client")>()),
	orpc: createTanstackQueryUtils({ billing: { salesOpen: () => salesOpen() } }),
}));
vi.mock("@/app/server/actions/billing", () => ({
	attachTaxIdToCustomer: vi.fn().mockResolvedValue({ ok: true }),
	saveNewOrgSetupDetails: vi.fn().mockResolvedValue({ ok: true }),
	findUnfinishedNewOrgSetup: vi.fn().mockResolvedValue(null),
	resolveNewOrgSetup: vi.fn().mockResolvedValue(null),
	createNewOrgSubscriptionIntent: (...a: unknown[]) => createIntent(...a),
	getProOffer: (...a: unknown[]) => getProOffer(...a),
	isOrgSlugAvailable: vi.fn().mockResolvedValue(true),
	linkSubscriptionToNewOrg: vi.fn(),
	setCustomerBillingAddress: vi.fn().mockResolvedValue(undefined),
	startProTrial: vi.fn(),
}));
vi.mock("@/app/server/actions/legal", () => ({
	declarePayer: vi.fn().mockResolvedValue(undefined),
	payerConversionStatus: (...a: unknown[]) => conversionStatus(...a),
}));
vi.mock("@/app/server/actions/org-settings", () => ({ updateOrgPrimaryAddress: vi.fn() }));
vi.mock("@/app/server/actions/workspace", () => ({
	setActiveOrganization: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		organization: { create: vi.fn(), delete: vi.fn().mockResolvedValue({}), inviteMember: vi.fn() },
	},
}));
vi.mock("@/components/providers/viewer-provider", () => ({
	useViewer: () => ({ viewer: { id: "user-1", email: "owner@example.com" } }),
}));
vi.mock("@/lib/stores/use-workspace-store", () => ({
	useWorkspaceStore: (pick: (s: { fetchWorkspace: () => Promise<void> }) => unknown) =>
		pick({ fetchWorkspace: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/billing/billing-checkout-form", async (importActual) => {
	const actual = await importActual<typeof import("@/components/billing/billing-checkout-form")>();
	return {
		billingAddressFrom: vi.fn(() => ({})),
		checkoutFieldOf: actual.checkoutFieldOf,
		BillingCheckoutForm: ({ currency }: { currency: string }) => <p>card form in {currency}</p>,
	};
});
vi.mock("@/components/billing/stripe-elements", () => ({
	StripeElementsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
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
vi.mock("@/lib/org-url", () => ({ orgHost: () => "alethialabs.io" }));
vi.mock("@/lib/wizard/location", async (importOriginal) => {
	const harness = await import("@/tests/components/design-project/byo/byo-wizard-harness");
	return { ...(await importOriginal()), useWizardEnvironment: harness.useTestWizardEnvironment };
});

import { immediateStartRequest } from "@repo/legal/commerce";
import { CreateOrgSheet } from "@/components/org/create-org-sheet";
import { resetTestPage } from "@/tests/components/design-project/byo/byo-wizard-harness";

/** Renders the open sheet under a fresh query client. */
function renderOpen() {
	const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
	return render(
		<QueryClientProvider client={client}>
			<CreateOrgSheet open onOpenChange={vi.fn()} />
		</QueryClientProvider>,
	);
}

/** Names the team and continues to the payer declaration. */
async function toDeclaration(user: ReturnType<typeof userEvent.setup>) {
	await user.type(screen.getByLabelText(/organization name/i), "Acme Cloud");
	const cont = screen.getByRole("button", { name: /continue/i });
	await vi.waitFor(() => expect(cont).toBeEnabled());
	await user.click(cont);
	await screen.findByRole("radio", { name: /An individual/ });
}

/** Declares a Bulgarian individual (capacity and country only, not yet submitted). */
async function answerBulgarianIndividual(user: ReturnType<typeof userEvent.setup>) {
	await user.click(screen.getByRole("radio", { name: /An individual/ }));
	await user.selectOptions(screen.getByRole("combobox", { name: "Billing country" }), "BG");
}

/** Submits the declaration, then fills and submits the address step (with the immediate-start box). */
async function submitBulgarianAddress(user: ReturnType<typeof userEvent.setup>) {
	await user.click(screen.getByRole("button", { name: /Continue to payment/ }));
	await user.type(await screen.findByRole("textbox", { name: /Billing name/ }), "Иван Иванов");
	await user.type(screen.getByRole("textbox", { name: /Address line 1/ }), "ул. Шипка 1");
	await user.type(screen.getByRole("textbox", { name: /City/ }), "София");
	await user.type(screen.getByRole("textbox", { name: /Postal code/ }), "1000");
	await user.click(screen.getByRole("checkbox", { name: immediateStartRequest("bg-BG", "periodic") }));
	await user.click(screen.getByRole("button", { name: /Continue to payment/ }));
}

beforeEach(() => {
	resetTestPage();
	window.sessionStorage.clear();
	vi.clearAllMocks();
	salesOpen.mockResolvedValue({ open: true, currency: "usd" });
	conversionStatus.mockResolvedValue({ allowed: true });
	getProOffer.mockResolvedValue({ kind: "none" });
});

describe("CreateOrgSheet — the buyer's currency (#8541)", () => {
	it("prices the plan in EUR, with the VAT-inclusive price, as soon as an EU consumer is declared", async () => {
		const user = userEvent.setup();
		renderOpen();

		// Undeclared, on a USD request: the request's currency, and no consumer line in dollars.
		expect(await screen.findByText("$20 / seat / mo")).toBeInTheDocument();
		expect(screen.queryByText(/incl\. 20% VAT/)).toBeNull();

		await toDeclaration(user);
		await answerBulgarianIndividual(user);

		expect(await screen.findByText("€18 / seat / mo")).toBeInTheDocument();
		expect(screen.getByText("€21.60 incl. 20% VAT for EU consumers")).toBeInTheDocument();
		// The rate line on the same basis as the plan line beside it: the net rate, then with VAT.
		expect(
			screen.getByText("€0.011 per minute beyond the included minutes (€0.0132 incl. VAT for EU consumers)"),
		).toBeInTheDocument();
		expect(screen.queryByText(/usage credit|toward metered/i)).toBeNull();
		expect(screen.queryByText("$20 / seat / mo")).toBeNull();
	});

	it("starts in EUR when the request's own currency is EUR", async () => {
		salesOpen.mockResolvedValue({ open: true, currency: "eur" });
		renderOpen();
		expect(await screen.findByText("€18 / seat / mo")).toBeInTheDocument();
	});

	it("a new team takes the typed country's currency even when the current org's is locked", async () => {
		// The current org pays in USD; the team being created has no subscription of its own.
		salesOpen.mockResolvedValue({ open: true, currency: "usd", currencyLocked: true });
		const user = userEvent.setup();
		renderOpen();

		await toDeclaration(user);
		await answerBulgarianIndividual(user);

		expect(await screen.findByText("€18 / seat / mo")).toBeInTheDocument();
	});

	it("offers no currency choice, and keeps the summary in the intent's currency", async () => {
		createIntent.mockResolvedValue({
			kind: "intent",
			subscriptionId: "sub_1",
			customerId: "cus_1",
			clientSecret: "pi_secret",
			currency: "eur",
			quote: null,
		});
		const user = userEvent.setup();
		renderOpen();

		await toDeclaration(user);
		await answerBulgarianIndividual(user);
		await submitBulgarianAddress(user);

		expect(await screen.findByText("card form in eur")).toBeInTheDocument();
		expect(screen.queryByText("Billing currency")).toBeNull();
		expect(screen.queryByRole("button", { name: "USD" })).toBeNull();
		expect(screen.getByText("€18 / seat / mo")).toBeInTheDocument();
		expect(screen.getByText("€21.60 incl. 20% VAT for EU consumers")).toBeInTheDocument();
		expect(createIntent.mock.calls[0]?.[1]).not.toHaveProperty("currency");
	});
});
