// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Billing page panel (#6127). Its reads are GET procedures behind a fake transport (the REAL
// TanStack utils, ./billing-rpc-fake), its writes go through the real `useActionMutation`. Pins:
//   · error ≠ empty: a failed saved-cards read says so, where it used to render "No saved cards";
//   · a member without the billing permission gets one note and the billing-admin reads are never
//     made (they used to be made, refused, toasted, and left a skeleton up forever);
//   · cancel/resume go through the mutation contract;
//   · the AI tier is one linked row; the AI card lives on Usage only (#6133);
//   · CON-L3: the plan controls are gated on the billing permission (F-03), and a past-due
//     subscription says what happened and links to the fix (F-06).

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { money } from "@repo/format";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionResult } from "@/lib/actions/result";
import type { BillingSummary } from "@/lib/rpc/procedures/billing";
import type { AiUsageSummary } from "@/lib/rpc/procedures/usage";

const { cancelPlan, resumePlan, toast, fetchWorkspace, openUpgrade, search } = vi.hoisted(() => ({
	openUpgrade: vi.fn(),
	search: { params: new URLSearchParams() },
	cancelPlan: vi.fn<(raw: object) => Promise<ActionResult<{ ok: true }>>>(),
	resumePlan: vi.fn<(raw: object) => Promise<ActionResult<{ ok: true }>>>(),
	toast: { success: vi.fn(), error: vi.fn() },
	fetchWorkspace: vi.fn(),
}));

vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("./billing-rpc-fake")).fakeOrpc }));
vi.mock("@/app/server/actions/billing", () => ({
	cancelPlan,
	resumePlan,
	makeDefaultCard: vi.fn(),
	saveBackupCards: vi.fn(),
	removeCard: vi.fn(),
	startAddCard: vi.fn(),
	saveAiSpendLimits: vi.fn(),
	// The Keep Pro dialog's live price (#8019): unavailable here, so it shows the catalog's.
	getLivePlanPrices: vi.fn(() => Promise.reject(new Error("offline"))),
}));
// The plan card's lifecycle writes are the provider-neutral actions (Paddle L4); Stripe's path sits
// behind them unchanged. The same spies stand in, so every assertion below reads as before.
vi.mock("@/app/server/actions/checkout", () => ({
	cancelSubscriptionPlan: cancelPlan,
	resumeSubscriptionPlan: resumePlan,
	openBillingPortal: vi.fn(),
}));
// The Talk to sales sheet's send (#8255); the sheet is tested in tests/components/enterprise/.
vi.mock("@/app/server/actions/enterprise", () => ({ sendContactSalesRequest: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn() }),
	useParams: () => ({ org: "acme" }),
	useSearchParams: () => search.params,
}));
// The guest-pass writes (#8004); its reads answer from the fake router (billing-rpc-fake.tsx).
vi.mock("@/app/server/actions/gifts", () => ({ issueGuestPassCode: vi.fn(), revokeGuestPassCode: vi.fn() }));
vi.mock("@/app/server/actions/guest-pass-email", () => ({ emailGuestPass: vi.fn() }));
vi.mock("@/lib/stores/use-workspace-store", () => ({
	useActiveOrgSlug: () => "acme",
	useWorkspaceStore: (select: (s: { fetchWorkspace: () => void }) => unknown) => select({ fetchWorkspace }),
}));
vi.mock("@/components/org/upgrade-sheet-provider", () => ({
	useUpgradeSheet: () => ({ openUpgrade }),
}));
vi.mock("@/components/org/create-org-sheet", () => ({ CreateOrgSheet: () => null }));
vi.mock("@/components/billing/upgrade-ai-sheet", () => ({ UpgradeAiSheet: () => null }));
vi.mock("@/components/billing/credit-pack-dialog", () => ({ CreditPackDialog: () => null }));
vi.mock("@/components/billing/stripe-elements", () => ({ StripeElementsProvider: () => null }));
vi.mock("@/components/billing/payment-form", () => ({ PaymentForm: () => null }));

import { BillingPanel } from "@/components/settings/billing/billing-panel";
import { failed, reads, refused, renderWithReads, resetReads } from "./billing-rpc-fake";

const summary = (over: Partial<BillingSummary> = {}): BillingSummary => ({
	hosted: true,
	hasOrg: true,
	plan: "pro",
	status: "active",
	state: "active",
	currentPeriodEnd: "2026-07-01T00:00:00.000Z",
	canManage: true,
	canManageBilling: true,
	cancelAtPeriodEnd: false,
	seats: 5,
	memberCount: 3,
	unitAmount: money(2000, "usd"),
	provider: "stripe",
	pastDueGraceEndsAt: null,
	subscribed: true,
	canRedeem: true,
	seatHolders: { names: [], total: 0 },
	failedCharge: null,
	...over,
});

const ai: AiUsageSummary = {
	enabled: true,
	tier: "ai_plus",
	sessionUsed: 40,
	sessionBudget: 200,
	sessionResetAt: null,
	weeklyUsed: 100,
	weeklyBudget: 1500,
	weeklyResetAt: "2100-01-01T00:00:00.000Z",
	purchasedBalance: 0,
	paidTiersEnabled: true,
	orgWeeklyCapCredits: null,
	perUserWeeklyCapCredits: null,
	canManageCaps: true,
};

beforeEach(() => {
	resetReads();
	cancelPlan.mockReset();
	resumePlan.mockReset();
	toast.success.mockReset();
	toast.error.mockReset();
	fetchWorkspace.mockReset();
	reads.ai.mockResolvedValue(ai);
	reads.liveAiPrices.mockRejectedValue(failed());
	reads.paymentMethods.mockResolvedValue([]);
	reads.planHistory.mockResolvedValue([]);
	// Both are keyset pages since #7493: an empty, final first page.
	reads.transactions.mockResolvedValue({ rows: [], nextCursor: null, facets: null, universeEmpty: true });
	reads.invoices.mockResolvedValue({ rows: [], nextCursor: null, facets: null, universeEmpty: true });
});

describe("BillingPanel", () => {
	it("a failed saved-cards read is an error with a retry — never 'No saved cards'", async () => {
		reads.summary.mockResolvedValue(summary());
		reads.paymentMethods.mockRejectedValue(failed());
		renderWithReads(<BillingPanel />);
		expect(await screen.findByText("Couldn't load saved cards")).toBeInTheDocument();
		expect(screen.queryByText(/No saved cards/)).toBeNull();
	});

	it("an empty saved-cards read IS 'No saved cards'", async () => {
		reads.summary.mockResolvedValue(summary());
		renderWithReads(<BillingPanel />);
		expect(await screen.findByText(/No saved cards/)).toBeInTheDocument();
	});

	// Δ8 (org-settings design 2026-12-31): the plan, and one sentence above it naming who can act.
	it("a member without the billing permission gets one note, and the admin reads are never made", async () => {
		reads.summary.mockResolvedValue(summary({ canManageBilling: false }));
		renderWithReads(<BillingPanel />);
		const note = await screen.findByTestId("billing-read-only");
		expect(within(note).getByText("You can see the plan but not change it.")).toBeInTheDocument();
		expect(within(note).getByText(/Manage billing permission, which owners have/)).toBeInTheDocument();
		expect(screen.queryByText("Billing admins only")).toBeNull();
		expect(screen.queryByText("Guest passes")).toBeNull();
		expect(screen.queryByText("Payment methods")).toBeNull();
		expect(screen.queryByText("Plan history")).toBeNull();
		expect(reads.paymentMethods).not.toHaveBeenCalled();
		expect(reads.planHistory).not.toHaveBeenCalled();
		expect(reads.transactions).not.toHaveBeenCalled();
		expect(reads.invoices).not.toHaveBeenCalled();
	});

	it("a failed summary is an error with a retry, not the skeleton forever", async () => {
		reads.summary.mockRejectedValue(failed());
		renderWithReads(<BillingPanel />);
		expect(await screen.findByText("Couldn't load billing")).toBeInTheDocument();
		expect(document.querySelector("[aria-busy='true']")).toBeNull();
	});

	it("a refused section renders as refused, distinct from its error", async () => {
		reads.summary.mockResolvedValue(summary());
		reads.planHistory.mockRejectedValue(refused("ENTITLEMENT_REQUIRED"));
		const { container } = renderWithReads(<BillingPanel />);
		await waitFor(() =>
			expect(container.querySelector("[data-state='refused'][data-refusal='plan']")).not.toBeNull(),
		);
		expect(screen.queryByText("Couldn't load plan history")).toBeNull();
	});

	// #6133, design decision A: Usage owns all of AI. Billing states the tier as ONE row on the plan
	// card and links to the Usage page's AI section; the AI card (meters, credits, spend limits) and
	// the cloud-spend note are not on this page.
	it("states the AI tier as one plan-card row linking to Usage — never the AI card itself", async () => {
		reads.summary.mockResolvedValue(summary());
		renderWithReads(<BillingPanel />);
		const row = await screen.findByTestId("billing-ai-plan-row");
		expect(await within(row).findByText("AI Plus")).toBeInTheDocument();
		expect(within(row).getByRole("link", { name: /usage & limits/i })).toHaveAttribute(
			"href",
			"/acme/~/usage#ai",
		);
		expect(screen.queryByText("AI plan & usage")).toBeNull();
		expect(screen.queryByText("Current session")).toBeNull();
		expect(screen.queryByText("Weekly limit")).toBeNull();
		expect(screen.queryByText("Spend limits")).toBeNull();
		expect(screen.queryByRole("button", { name: /upgrade ai plan/i })).toBeNull();
		expect(screen.queryByText(/billed separately/i)).toBeNull();
	});

	it("a failed AI read says so in the row and keeps the link to Usage", async () => {
		reads.summary.mockResolvedValue(summary());
		reads.ai.mockRejectedValue(failed());
		renderWithReads(<BillingPanel />);
		const row = await screen.findByTestId("billing-ai-plan-row");
		expect(await within(row).findByText("Couldn't load the AI plan")).toBeInTheDocument();
		expect(within(row).getByRole("link", { name: /usage & limits/i })).toBeInTheDocument();
	});

	it("cancelling goes through the dialog and the mutation contract, and confirms", async () => {
		reads.summary.mockResolvedValue(summary());
		cancelPlan.mockResolvedValue({ ok: true, data: { ok: true } });
		renderWithReads(<BillingPanel />);
		fireEvent.click(await screen.findByRole("button", { name: /cancel plan/i }));
		fireEvent.click(await screen.findByRole("button", { name: /confirm cancellation/i }));
		await waitFor(() => expect(cancelPlan).toHaveBeenCalledWith({}));
		await waitFor(() => expect(fetchWorkspace).toHaveBeenCalled());
		expect(toast.success).not.toHaveBeenCalled(); // the saved screen is the confirmation (#10094)
	});

	it("a refused cancel shows the server's sentence", async () => {
		reads.summary.mockResolvedValue(summary());
		cancelPlan.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "No active subscription." },
		});
		renderWithReads(<BillingPanel />);
		fireEvent.click(await screen.findByRole("button", { name: /cancel plan/i }));
		fireEvent.click(await screen.findByRole("button", { name: /confirm cancellation/i }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("No active subscription."));
	});

	// Δ8 replaces CON-L3 R6 F-03's disabled-with-reason controls: a viewer without the billing
	// permission sees the plan card with no foot at all, and the notice above it says why. The write
	// stays the permission's on the server either way.
	it("a viewer without the billing permission sees the plan with no buttons", async () => {
		reads.summary.mockResolvedValue(summary({ canManageBilling: false }));
		renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		expect(await within(card).findByText("Next charge")).toBeInTheDocument();
		expect(within(card).queryByRole("button")).toBeNull();
		expect(cancelPlan).not.toHaveBeenCalled();
	});

	it("a Hobby viewer without the billing permission is offered no purchase", async () => {
		reads.summary.mockResolvedValue(
			summary({ plan: "community", status: "none", state: "none", canManageBilling: false, canRedeem: false, subscribed: false }),
		);
		renderWithReads(<BillingPanel />);
		await screen.findByTestId("billing-read-only");
		expect(screen.queryByRole("button", { name: /start pro/i })).toBeNull();
		expect(screen.queryByRole("button", { name: /upgrade to pro/i })).toBeNull();
		expect(reads.salesOpen).not.toHaveBeenCalled();
		// She cannot redeem (owner or admin only), so the page does not offer it; nor Enterprise sales.
		expect(screen.queryByRole("button", { name: "Redeem a code" })).toBeNull();
		expect(screen.queryByText(/SSO, custom roles and a contract/)).toBeNull();
	});

	// #8278: a canceled org reads as Hobby, offered Pro ONCE. Δ10: an org that cannot give guest
	// passes has no Guest passes section at all — the old empty state said "Guest passes come with Pro
	// and Enterprise", which read as wrong to a granted Enterprise org and repeated the upsell.
	it("a canceled (Hobby) org is offered Start Pro once, and has no Guest passes section", async () => {
		openUpgrade.mockReset();
		reads.summary.mockResolvedValue(
			summary({ plan: "community", status: "canceled", state: "canceled", currentPeriodEnd: null, unitAmount: null, subscribed: false }),
		);
		renderWithReads(<BillingPanel />);
		// Start Pro opens the plan hand-off's own "Start Pro" modal over this page (billing Δ2), so it
		// is a link to `?start=pro`, which the route reads.
		const start = await screen.findByRole("link", { name: "Start Pro" });
		expect(start).toHaveAttribute("href", "/acme/~/settings/billing?start=pro");
		expect(screen.queryAllByRole("button", { name: /start pro|upgrade to pro/i })).toHaveLength(0);
		await waitFor(() => expect(reads.passAllowance).toHaveBeenCalled());
		expect(screen.queryByText("Guest passes")).toBeNull();
		expect(screen.queryByText(/Guest passes come with/)).toBeNull();
	});

	// Δ2: before Pro is on sale a Hobby card says so in one sentence, instead of a button that leads
	// to "not on sale". The sentence is the launch state's: no date is announced in this repository.
	it("a Hobby org while nothing is on sale sees one sentence and no button", async () => {
		reads.salesOpen.mockResolvedValue({ open: false, currency: "eur", currencyLocked: false });
		reads.summary.mockResolvedValue(
			summary({ plan: "community", status: "none", state: "none", currentPeriodEnd: null, unitAmount: null, subscribed: false }),
		);
		renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		expect(await within(card).findByText("Pro isn't on sale yet.")).toBeInTheDocument();
		expect(within(card).queryByRole("button")).toBeNull();
		// The paid launch is held with no date (31 Dec): no Start Pro link, and no day named anywhere.
		expect(within(card).queryByRole("link", { name: "Start Pro" })).toBeNull();
		expect(screen.queryByText(/2 Jan|available from/)).toBeNull();
	});

	// Δ1: granted Enterprise (no contract, no subscription) says what it has and offers the paid plans.
	it("a granted Enterprise org reads as granted, and Change to a paid plan offers both plans", async () => {
		reads.enterprise.mockResolvedValue({
			hosted: true,
			standing: { kind: "none" },
			canManageBilling: true,
			orgName: "Acme Cloud",
			requester: { email: "dana@acme.test", name: "Dana", emailVerified: true },
		});
		reads.salesOpen.mockResolvedValue({ open: false, currency: "eur", currencyLocked: false });
		reads.summary.mockResolvedValue(
			summary({ plan: "enterprise", status: "active", state: "active", currentPeriodEnd: null, unitAmount: null, seats: null, subscribed: false }),
		);
		renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		expect(await within(card).findByText("Granted · no contract")).toBeInTheDocument();
		expect(within(card).getByText(/Every Enterprise feature is on/)).toBeInTheDocument();
		expect(within(card).getByText("20,000 runner minutes a month")).toBeInTheDocument();
		expect(within(card).queryByText("Let's talk")).toBeNull();
		expect(within(card).queryByRole("button", { name: /upgrade to pro/i })).toBeNull();
		fireEvent.click(within(card).getByRole("button", { name: "Change to a paid plan" }));
		const dialog = await screen.findByRole("dialog", { name: "Change Acme Cloud to a paid plan" });
		expect(within(dialog).getByRole("radio", { name: /Enterprise, under a contract/ })).toBeChecked();
		// Nothing is on sale: Pro is there, disabled, saying when.
		expect(within(dialog).getByRole("radio", { name: /Pro ·/ })).toBeDisabled();
		expect(within(dialog).getByText("Pro isn't on sale yet.")).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Request the order form" })).toBeInTheDocument();
	});

	// Δ3: one figure, then one row per fact. The trial and the cancel each change the period row.
	it("a paid card shows the figure once, the seats row, and the next charge with its date", async () => {
		reads.summary.mockResolvedValue(summary({ provider: "paddle", seats: 2, unitAmount: money(1800, "eur") }));
		const { container } = renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		expect(container.textContent).toMatch(/€36\.00\/mo/);
		expect(within(card).getByText("2 seats × €18.00 · excl. VAT")).toBeInTheDocument();
		expect(within(card).getByText("2 paid seats. Viewers are free.")).toBeInTheDocument();
		// The period's date is in UTC and is the sentence's own text: no gap before a full stop.
		expect(within(card).getByTestId("billing-period-row").textContent).toMatch(/€36\.00 on 1 Jul 2026$/);
		expect(within(card).getByRole("link", { name: /members/i })).toHaveAttribute("href", "/acme/~/settings/members");
		expect(within(card).getByText(/500 runner minutes a month included, then €0\.011 a minute/)).toBeInTheDocument();
		const period = within(card).getByTestId("billing-period-row");
		expect(within(period).getByText("Next charge")).toBeInTheDocument();
		expect(period.textContent).toMatch(/€36\.00 on /);
		// Each fact once: no "Renews", no "Monthly", no second next-charge line.
		expect(within(card).queryByText(/^Renews/)).toBeNull();
		expect(within(card).queryByText("Monthly")).toBeNull();
	});

	it("a trialing card says Free until, and a canceling card says Ends", async () => {
		reads.summary.mockResolvedValue(summary({ status: "trialing", state: "trialing" }));
		const first = renderWithReads(<BillingPanel />);
		const trial = await screen.findByTestId("billing-period-row");
		expect(within(trial).getByText("Free until")).toBeInTheDocument();
		expect(trial.textContent).toMatch(/1 Jul 2026\. Nothing is charged before then\./);
		first.unmount();

		reads.summary.mockResolvedValue(summary({ status: "active", state: "canceling", cancelAtPeriodEnd: true }));
		renderWithReads(<BillingPanel />);
		const ends = await screen.findByTestId("billing-period-row");
		expect(within(ends).getByText("Ends")).toBeInTheDocument();
		// "this organization" until the org's name is read; the page awaits it (see the hydration test).
		expect(ends.textContent).toMatch(/1 Jul 2026\. Then this organization moves to Hobby\.$/);
		expect(screen.getByRole("button", { name: "Resume plan" })).toBeInTheDocument();
	});

	it("the Ends row names the organization, and the badges are the mockup's tiers", async () => {
		reads.enterprise.mockResolvedValue({
			hosted: true,
			standing: { kind: "none" },
			canManageBilling: true,
			orgName: "Acme Cloud",
			requester: { email: "dana@acme.test", name: "Dana", emailVerified: true },
		});
		reads.summary.mockResolvedValue(summary({ status: "active", state: "canceling", cancelAtPeriodEnd: true }));
		const first = renderWithReads(<BillingPanel />);
		const ends = await screen.findByTestId("billing-period-row");
		await waitFor(() => expect(ends.textContent).toMatch(/Then Acme Cloud moves to Hobby\.$/));
		expect(first.container.querySelector(".vx-status--caution")).toHaveTextContent("Canceling");
		first.unmount();

		reads.summary.mockResolvedValue(summary({ status: "trialing", state: "trialing" }));
		const second = renderWithReads(<BillingPanel />);
		await screen.findByTestId("billing-period-row");
		expect(second.container.querySelector(".vx-status--pending")).toHaveTextContent("Trialing");
	});

	it("the Seats row names who holds them, then how many more (Δ3)", async () => {
		reads.summary.mockResolvedValue(
			summary({ seats: 2, seatHolders: { names: ["Dana Okoye", "Rafael Costa"], total: 2 } }),
		);
		const first = renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		expect(within(card).getByText("2: Dana Okoye and Rafael Costa. Viewers are free.")).toBeInTheDocument();
		first.unmount();

		reads.summary.mockResolvedValue(
			summary({ seats: 7, seatHolders: { names: ["Dana Okoye", "Rafael Costa", "Mia Chen"], total: 7 } }),
		);
		renderWithReads(<BillingPanel />);
		const card2 = await screen.findByTestId("billing-plan-card");
		expect(
			within(card2).getByText("7: Dana Okoye, Rafael Costa, Mia Chen and 4 more. Viewers are free."),
		).toBeInTheDocument();
	});

	// Page look 31 Dec: "3: Dana Okoye and Rafael Costa" — the count was the subscription's billed
	// quantity, the names the two holders. The count now comes from the holders' own set, and a
	// billed quantity Stripe has not caught up with is said separately.
	it("the Seats count is the holders' own; a different billed quantity is said, not mixed in", async () => {
		reads.summary.mockResolvedValue(
			summary({ seats: 3, seatHolders: { names: ["Dana Okoye", "Rafael Costa"], total: 2 } }),
		);
		renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		expect(
			within(card).getByText(
				"2: Dana Okoye and Rafael Costa. Viewers are free. The subscription bills 3 seats until it is updated.",
			),
		).toBeInTheDocument();
		expect(within(card).queryByText(/^3: /)).toBeNull();
	});

	it("a plan with no subscription behind it offers no Cancel plan (the seeded demo org)", async () => {
		reads.summary.mockResolvedValue(summary({ plan: "pro", subscribed: false }));
		renderWithReads(<BillingPanel />);
		const card = await screen.findByTestId("billing-plan-card");
		const period = within(card).getByTestId("billing-period-row");
		expect(within(period).getByText("Ends")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Cancel plan" })).toBeNull();
	});

	it("a Pro trial with no card shows Payment methods with the date and one Add control (Δ5)", async () => {
		reads.summary.mockResolvedValue(summary({ status: "trialing", state: "trialing", canManage: false }));
		renderWithReads(<BillingPanel />);
		expect(await screen.findByText("No card yet")).toBeInTheDocument();
		expect(screen.getByText("Add one before 1 Jul 2026 to keep Pro.")).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: "Add payment method" })).toHaveLength(1);
	});

	it("a billing admin's plan controls are live", async () => {
		reads.summary.mockResolvedValue(summary());
		renderWithReads(<BillingPanel />);
		expect(await screen.findByRole("button", { name: /cancel plan/i })).toBeEnabled();
	});

	// CON-L3, R6 F-06: a past-due subscription used to show a pill and "Cancel plan", nothing else.
	it("a past-due subscription explains itself and links a billing admin to the payment methods", async () => {
		reads.summary.mockResolvedValue(summary({ status: "past_due", state: "past_due" }));
		renderWithReads(<BillingPanel />);
		const notice = await screen.findByTestId("billing-past-due");
		expect(within(notice).getByText("Payment failed")).toBeInTheDocument();
		expect(within(notice).getByText(/didn't go through/)).toBeInTheDocument();
		const link = within(notice).getByRole("link", { name: /update the payment method/i });
		expect(link).toHaveAttribute("href", "#payment-methods");
		expect(document.getElementById("payment-methods")).not.toBeNull();
	});

	// Page look 31 Dec (r3), mockup 15: the notice sits at the TOP of the page, above the plan card, in
	// the problem tier (red); the card keeps its charge row, saying what failed and when Stripe retries.
	it("past due: Payment failed is above the plan card, and the card says which charge failed", async () => {
		reads.summary.mockResolvedValue(
			summary({
				status: "past_due",
				state: "past_due",
				seats: 2,
				failedCharge: {
					amount: money(3600, "eur"),
					failedOn: "2028-04-01T10:00:00.000Z",
					retryOn: "2028-04-04T10:00:00.000Z",
				},
			}),
		);
		renderWithReads(<BillingPanel />);
		const notice = await screen.findByTestId("billing-past-due");
		const card = screen.getByTestId("billing-plan-card");
		// DOCUMENT_POSITION_FOLLOWING: the card comes after the notice.
		expect(notice.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(within(card).getByText("Past due")).toBeInTheDocument();
		const row = within(card).getByTestId("billing-failed-charge-row");
		expect(within(row).getByText("Next charge")).toBeInTheDocument();
		expect(within(row).getByText("€36.00 failed on 1 Apr 2028. Stripe tries again on 4 Apr 2028.")).toBeInTheDocument();
		expect(within(card).queryByTestId("billing-period-row")).toBeNull();
	});

	// Mockups 05 (Hobby) and 15 (Pro, past due) draw no Enterprise upsell on Billing.
	it("Hobby and Pro show no generic Enterprise upsell section", async () => {
		reads.summary.mockResolvedValue(summary());
		renderWithReads(<BillingPanel />);
		await screen.findByTestId("billing-plan-card");
		expect(screen.queryByText(/SSO, custom roles and a contract/)).toBeNull();
	});

	it("a past-due notice tells a viewer without the billing permission who can fix it", async () => {
		reads.summary.mockResolvedValue(
			summary({ status: "past_due", state: "past_due", canManageBilling: false }),
		);
		renderWithReads(<BillingPanel />);
		const notice = await screen.findByTestId("billing-past-due");
		expect(within(notice).queryByRole("link")).toBeNull();
		expect(within(notice).getByText(/ask a member with the billing permission/i)).toBeInTheDocument();
	});

	it("a Paddle past-due notice says the features stay on through the grace, and offers the portal", async () => {
		reads.summary.mockResolvedValue(
			summary({
				status: "past_due",
				state: "past_due",
				provider: "paddle",
				canManage: false,
				pastDueGraceEndsAt: "2026-12-02T00:00:00.000Z",
			}),
		);
		renderWithReads(<BillingPanel />);
		const notice = await screen.findByTestId("billing-past-due");
		expect(within(notice).getByText(/paid features stay on until/i)).toBeInTheDocument();
		expect(within(notice).getByRole("button", { name: /update the payment method/i })).toBeInTheDocument();
	});

	it("an active subscription shows no past-due notice", async () => {
		reads.summary.mockResolvedValue(summary());
		renderWithReads(<BillingPanel />);
		await screen.findByRole("button", { name: /cancel plan/i });
		expect(screen.queryByTestId("billing-past-due")).toBeNull();
	});

	// CON-PB2, R6 F-36: the label used to read `state === "canceling"` while the click read
	// `cancelAtPeriodEnd`, so a past-due subscription set to cancel said "Cancel plan" and resumed.
	it("a past-due subscription already set to cancel offers Resume plan, and the click resumes", async () => {
		reads.summary.mockResolvedValue(
			summary({ status: "past_due", state: "past_due", cancelAtPeriodEnd: true }),
		);
		resumePlan.mockResolvedValue({ ok: true, data: { ok: true } });
		renderWithReads(<BillingPanel />);
		fireEvent.click(await screen.findByRole("button", { name: "Resume plan" }));
		await waitFor(() => expect(resumePlan).toHaveBeenCalledWith({}));
		expect(screen.queryByRole("button", { name: "Cancel plan" })).toBeNull();
	});

	// CON-PB2, R6 F-24: the lifecycle state is the shared StatusBadge, not a hand-rolled pill.
	it("the subscription state renders through StatusBadge with an explicit tier", async () => {
		reads.summary.mockResolvedValue(summary({ status: "past_due", state: "past_due" }));
		const { container } = renderWithReads(<BillingPanel />);
		await screen.findByTestId("billing-past-due");
		// The Payment failed notice above the card carries its own aria-hidden `vx-status--failed`
		// dot, so the badge is the one that is not aria-hidden — not merely the first match.
		const badges = Array.from(container.querySelectorAll(".vx-status--failed:not([aria-hidden])"));
		expect(badges).toHaveLength(1);
		expect(badges[0]).toHaveTextContent("Past due");
	});

	// 2026-12-01: a Paddle Pro billed €15.00 net showed "$20.00/mo · $20.00/seat". The card renders
	// the summary's Money as given — its currency, with the net-of-tax note. The design's Δ4 would drop
	// the consumer line here, but the Terms promise it next to each price
	// (terms.consumer-vat-inclusive-price), so it stays until the Terms say otherwise.
	it("a EUR subscription's card reads in euros, net of VAT, with the EU consumer price beside it", async () => {
		reads.summary.mockResolvedValue(summary({ provider: "paddle", seats: 1, unitAmount: money(1500, "eur") }));
		const { container } = renderWithReads(<BillingPanel />);
		expect(await screen.findByText("1 seat × €15.00 · excl. VAT")).toBeInTheDocument();
		expect(screen.getByText("€18.00 incl. 20% VAT for EU consumers")).toBeInTheDocument();
		expect(container.textContent).not.toMatch(/\$20\.00/);
	});

	it("a USD subscription's card reads in dollars, net of tax", async () => {
		reads.summary.mockResolvedValue(summary({ seats: 1 }));
		renderWithReads(<BillingPanel />);
		expect(await screen.findByText("1 seat × $20.00 · excl. tax")).toBeInTheDocument();
	});

	// CON-PB2, R6 F-38: "see the docs" with no link. Since #6939 the License page is that place.
	it("a self-managed deployment links to the License page", async () => {
		reads.summary.mockResolvedValue(summary({ hosted: false }));
		renderWithReads(<BillingPanel />);
		const link = await screen.findByRole("link", { name: "View license" });
		expect(link).toHaveAttribute("href", "/acme/~/settings/license");
	});

	it("Keep Pro on a gift-held plan opens the dialog with the first charge, then the upgrade sheet (#8019)", async () => {
		openUpgrade.mockReset();
		reads.summary.mockResolvedValue(summary({ provider: "paddle", seats: 4, currentPeriodEnd: "2027-02-28T09:30:00.000Z" }));
		reads.giftCredits.mockResolvedValue({
			credits: [
				{
					id: "c1",
					source: "gift",
					plan: "pro",
					applied: "granted",
					startsAt: "2026-11-28T09:30:00.000Z",
					endsAt: "2027-02-28T09:30:00.000Z",
					phase: "running",
					providerDeferral: "not_needed",
					superseded: false,
				},
			],
			nextBefore: null,
		});
		renderWithReads(<BillingPanel />);
		const keep = await screen.findByRole("button", { name: "Keep Pro" });
		expect(keep).toBeEnabled();
		fireEvent.click(keep);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Add a payment method now. You won't be charged until the gift ends.")).toBeInTheDocument();
		expect(within(dialog).getByText(/on 28 Feb 2027$/)).toBeInTheDocument();
		// The net first charge has its own VAT row with the EU consumer price (explainer #15).
		expect(within(dialog).getByText(/incl\. 20% VAT for EU consumers$/)).toBeInTheDocument();
		expect(within(dialog).getByText("Cancel any time before 28 Feb 2027 and nothing is charged.")).toBeInTheDocument();
		fireEvent.click(within(dialog).getByRole("button", { name: "Add payment and keep Pro" }));
		expect(openUpgrade).toHaveBeenCalledTimes(1);
	});

	it("?keep=pro opens the Keep Pro dialog while a gift holds the plan (#8019)", async () => {
		search.params = new URLSearchParams("keep=pro");
		reads.summary.mockResolvedValue(summary({ provider: "paddle" }));
		reads.giftCredits.mockResolvedValue({
			credits: [
				{
					id: "c1",
					source: "guest_pass",
					plan: "pro",
					applied: "granted",
					startsAt: "2026-11-28T09:30:00.000Z",
					endsAt: "2026-12-12T09:30:00.000Z",
					phase: "running",
					providerDeferral: "not_needed",
					superseded: false,
				},
			],
			nextBefore: null,
		});
		try {
			renderWithReads(<BillingPanel />);
			const dialog = await screen.findByRole("dialog");
			expect(within(dialog).getByText("Cancel any time before 12 Dec 2026 and nothing is charged.")).toBeInTheDocument();
		} finally {
			search.params = new URLSearchParams();
		}
	});

	it("a gift a paid subscription superseded shows no Keep Pro (#8019)", async () => {
		reads.summary.mockResolvedValue(summary({ provider: "paddle", state: "trialing", status: "trialing" }));
		reads.giftCredits.mockResolvedValue({
			credits: [
				{
					id: "c1",
					source: "gift",
					plan: "pro",
					applied: "granted",
					startsAt: "2026-11-28T09:30:00.000Z",
					endsAt: "2027-02-28T09:30:00.000Z",
					phase: "running",
					providerDeferral: "not_needed",
					superseded: true,
				},
			],
			nextBefore: null,
		});
		renderWithReads(<BillingPanel />);
		await screen.findByText(/No saved cards|Payment/);
		await waitFor(() => expect(reads.giftCredits).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: "Keep Pro" })).toBeNull();
	});
});
