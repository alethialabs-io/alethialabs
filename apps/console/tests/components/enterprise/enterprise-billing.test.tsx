// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The billing page's Enterprise state switch (#8255, artboards a1–a6). `enterpriseLayout` decides which
// alert, plan card and section each org state gets; the render half checks each section says the
// state's facts — real dates, seats and the account lead — and never the artboards' placeholders.

import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EnterpriseStanding } from "@/lib/enterprise-plan/standing";
import type { EnterpriseView } from "@/lib/rpc/procedures/billing";

vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("../settings/billing-rpc-fake")).fakeOrpc }));
vi.mock("@/app/server/actions/enterprise", () => ({ sendContactSalesRequest: vi.fn() }));
vi.mock("@/lib/stores/use-workspace-store", () => ({ useActiveOrgSlug: () => "acme" }));

import { EnterpriseAlert, EnterprisePlanCard, EnterpriseSection, enterpriseLayout } from "@/components/enterprise/enterprise-billing";
import { renderWithReads } from "../settings/billing-rpc-fake";

const LEAD = "lead@alethialabs.io";

/** The view the page reads, for `standing`. */
function view(standing: EnterpriseStanding): EnterpriseView {
	return {
		hosted: true,
		standing,
		canManageBilling: true,
		requester: { name: "Ana Lindqvist", email: "ana@kestrel.example", emailVerified: true },
		orgName: "Kestrel Freight",
	};
}

const active: EnterpriseStanding = {
	kind: "active",
	startsAt: "2026-12-01T00:00:00.000Z",
	endsAt: "2027-11-30T00:00:00.000Z",
	seats: 40,
	accountLead: LEAD,
	contract: { orderFormReference: "OF-2026-7", adminContact: { name: "Priya Nair", email: "priya@moorfield.example" } },
	proCredit: { endedAt: "2026-12-01T00:00:00.000Z", days: 9, amountMinor: 1234, currency: "usd" },
};
const pilot: EnterpriseStanding = {
	kind: "pilot",
	phase: "running",
	startedAt: "2026-11-18T00:00:00.000Z",
	endsAt: "2026-12-18T00:00:00.000Z",
	graceEndsAt: "2026-12-25T00:00:00.000Z",
	day: 12,
	days: 30,
	returnsTo: "team",
	accountLead: LEAD,
};
const grace: EnterpriseStanding = {
	kind: "grace",
	endedAt: "2026-11-14T00:00:00.000Z",
	hobbyAt: "2026-12-14T00:00:00.000Z",
	day: 16,
	days: 30,
	accountLead: LEAD,
};
const ended: EnterpriseStanding = { kind: "ended", hobbyAt: "2026-12-14T00:00:00.000Z", accountLead: LEAD };

describe("enterpriseLayout", () => {
	it.each([
		["a1 Hobby", { kind: "none" } as const, "community", { alert: null, planCard: "default", section: "sales" }],
		["a2 Pro", { kind: "none" } as const, "team", { alert: null, planCard: "default", section: "sales_pro" }],
		["a3 Pro + pilot", pilot, "team", { alert: null, planCard: "default", section: "pilot" }],
		["a3 Hobby + pilot (row says Enterprise)", pilot, "enterprise", { alert: null, planCard: "pilot_base", section: "pilot" }],
		["a4 Enterprise active", active, "enterprise", { alert: null, planCard: "enterprise", section: "contract" }],
		["a5 grace", grace, "enterprise", { alert: "grace", planCard: "enterprise", section: null }],
		["a6 ended", ended, "community", { alert: "ended", planCard: "default", section: "restore" }],
		["ended, then bought Pro", ended, "team", { alert: null, planCard: "default", section: "sales_pro" }],
		["a staff grant with no activation", { kind: "none" } as const, "enterprise", { alert: null, planCard: "default", section: null }],
	] as const)("%s", (_name, standing, plan, expected) => {
		expect(enterpriseLayout(standing, plan)).toEqual(expected);
	});
});

describe("the Enterprise sections", () => {
	it("a1: the sales card names the reply address and opens the sheet in place", () => {
		const v = view({ kind: "none" });
		renderWithReads(<EnterpriseSection layout={enterpriseLayout(v.standing, "community")} view={v} />);
		expect(screen.getByText("Replies go to ana@kestrel.example, your account email.")).toBeVisible();
		expect(screen.getByRole("button", { name: "Talk to sales" })).toBeVisible();
		expect(screen.queryByRole("link", { name: /sales/i })).toBeNull();
		expect(screen.queryByText(/You don't need to cancel Pro/)).toBeNull();
	});

	it("a2: a Pro org is told Pro ends at the contract's start with a credit", () => {
		const v = view({ kind: "none" });
		renderWithReads(<EnterpriseSection layout={enterpriseLayout(v.standing, "team")} view={v} />);
		expect(screen.getByText(/It ends automatically on the day your Enterprise contract starts/)).toBeVisible();
	});

	it("a3: the pilot's day, its end, what happens unsigned, and the plan it returns to", () => {
		const v = view(pilot);
		renderWithReads(<EnterpriseSection layout={enterpriseLayout(pilot, "team")} view={v} />);
		expect(screen.getByRole("progressbar", { name: "Day 12 of 30" })).toBeVisible();
		expect(screen.getByText("Ends 18 Dec 2026")).toBeVisible();
		expect(screen.getByText(/until 25 Dec 2026, then turn off and you're back on Pro/)).toBeVisible();
		expect(screen.getByRole("link", { name: LEAD })).toHaveAttribute("href", `mailto:${LEAD}`);
	});

	it("a4: the contract as the plan, and the contract's facts with the real credit", () => {
		renderWithReads(
			<>
				<EnterprisePlanCard standing={active} aiRow={null} />
				<EnterpriseSection layout={enterpriseLayout(active, "enterprise")} view={view(active)} />
			</>,
		);
		expect(screen.getByText("40 seats")).toBeVisible();
		expect(screen.getByText(/Contract ends 30 Nov 2027/)).toBeVisible();
		expect(screen.getByText("OF-2026-7")).toBeVisible();
		expect(screen.getByText("priya@moorfield.example")).toBeVisible();
		expect(screen.getByText(/Its unused time, \$12\.34, is credited on your first Enterprise invoice/)).toBeVisible();
		expect(screen.getByRole("heading", { name: "Contract" })).toBeVisible();
	});

	it("a4 for a member without the billing permission: no order form and no admin contact", () => {
		const member: EnterpriseStanding = { ...active, contract: null, proCredit: null };
		renderWithReads(<EnterpriseSection layout={enterpriseLayout(member, "enterprise")} view={view(member)} />);
		expect(screen.queryByText("OF-2026-7")).toBeNull();
		expect(screen.queryByText("priya@moorfield.example")).toBeNull();
		expect(screen.queryByText(/credited/)).toBeNull();
	});

	it("a5: grace says the dates, the days left, and nothing is deleted", () => {
		renderWithReads(
			<>
				<EnterpriseAlert standing={grace} />
				<EnterprisePlanCard standing={grace} aiRow={null} />
			</>,
		);
		expect(screen.getByText("Your Enterprise contract ended on 14 Nov 2026")).toBeVisible();
		expect(screen.getByText(/Everything keeps working until 14 Dec 2026/)).toBeVisible();
		expect(screen.getByText("14 days")).toBeVisible();
		expect(screen.getByRole("link", { name: "Renew contract" })).toHaveAttribute("href", `mailto:${LEAD}`);
	});

	it("a6: ended, then Restore Enterprise through the same sheet", () => {
		renderWithReads(
			<>
				<EnterpriseAlert standing={ended} />
				<EnterpriseSection layout={enterpriseLayout(ended, "community")} view={view(ended)} />
			</>,
		);
		expect(screen.getByText("Enterprise ended on 14 Dec 2026")).toBeVisible();
		expect(screen.getByText("Restore Enterprise")).toBeVisible();
		expect(screen.getByRole("button", { name: "Talk to sales" })).toBeVisible();
	});
});
