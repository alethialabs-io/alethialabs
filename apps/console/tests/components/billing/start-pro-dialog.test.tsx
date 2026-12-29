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
	forgetStartProIntent: vi.fn(async () => undefined),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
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
		payer: null,
		...extra,
	};
}

/** Renders the modal on `orgSlug` with these organizations. */
function renderIt(orgs: StartProOrg[], orgSlug = "acme", trialDays: number | null = null) {
	const view: StartProView = { orgs, includedMinutes: 500, trialDays };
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
		expect(startProFor).toHaveBeenCalledWith({ orgId: "id-acme", via: "checkout" });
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
		expect(startProFor).toHaveBeenCalledWith({ orgId: "id-acme", via: "checkout" });
	});

	it("asks for the payer facts when they are missing", async () => {
		startProFor.mockResolvedValue({ ok: true, data: { kind: "needs-payer", message: "Tell us who is buying." } });
		const user = userEvent.setup();
		renderIt([org("acme")]);

		await user.click(screen.getByRole("button", { name: "Continue to checkout" }));
		expect(await screen.findByRole("radio", { name: /an organization/i })).toBeInTheDocument();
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
