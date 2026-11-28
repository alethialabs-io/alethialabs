// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The staff test-organization toolbar (#7985): the badge says which plan the organization is on,
// each of the switcher's three selects is named by its visible label (the page-controls sweep,
// tests/components/page-controls-accessible-names.test.tsx, counts this file as its proof), and
// the plan choices are the catalog's three plans — Hobby, Pro, Enterprise, with no "Team".

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/test-org", () => ({ switchTestOrgPlan: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { TestOrgToolbar } from "@/components/test-org/test-org-toolbar";
import { PLAN_OPTIONS } from "@/lib/test-org/options";

/** Renders the toolbar for a Pro test organization. */
function renderToolbar() {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<TestOrgToolbar current={{ plan: "team", aiTier: "ai_plus", usage: "near" }} />
		</QueryClientProvider>,
	);
}

describe("TestOrgToolbar", () => {
	it("badges the organization with its plan's product name", () => {
		renderToolbar();
		expect(screen.getByRole("button", { name: "Test org · Pro" })).toBeInTheDocument();
	});

	it("names each select by its visible label", async () => {
		renderToolbar();
		await userEvent.click(screen.getByRole("button", { name: "Test org · Pro" }));
		for (const name of ["Plan", "AI tier", "Usage"]) {
			expect(await screen.findByRole("combobox", { name })).toBeInTheDocument();
		}
	});

	it("offers Hobby, Pro and Enterprise, keeping the internal id team for Pro", () => {
		expect(PLAN_OPTIONS).toEqual([
			{ value: "community", label: "Hobby" },
			{ value: "team", label: "Pro" },
			{ value: "enterprise", label: "Enterprise" },
		]);
	});
});
