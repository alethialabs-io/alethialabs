// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the create page shows instead of a usable form: a viewer whose role cannot create is told
// who can, and a read-only organization says why nothing can be created and where that is fixed.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const { CreateForbidden, CreateReadOnlyNotice } = await import("@/components/create-project/create-blocked");

describe("CreateForbidden", () => {
	it("names the people who can create one, and links back to the projects", () => {
		render(<CreateForbidden orgSlug="acme" orgName="Acme Cloud" creators={["Dana Okoye", "Rafael Costa"]} />);
		expect(screen.getByText("You can't create projects in Acme Cloud")).toBeInTheDocument();
		expect(
			screen.getByText(
				"Your role can open projects but not create them. Dana Okoye or Rafael Costa can create one, or change your role.",
			),
		).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Back to projects" })).toHaveAttribute("href", "/acme");
	});

	it("says an owner or an admin can, when no name is known", () => {
		render(<CreateForbidden orgSlug="acme" orgName="" creators={[]} />);
		expect(screen.getByText("You can't create projects here")).toBeInTheDocument();
		expect(screen.getByText(/An owner or an admin can create one/)).toBeInTheDocument();
	});
});

describe("CreateReadOnlyNotice", () => {
	it("says the organization is read-only and opens billing", async () => {
		render(<CreateReadOnlyNotice orgSlug="acme" orgName="Acme Cloud" />);
		expect(
			screen.getByText("Acme Cloud is read-only until its plan is renewed, so nothing can be created."),
		).toBeInTheDocument();
		await userEvent.setup().click(screen.getByRole("button", { name: "Open billing" }));
		expect(push).toHaveBeenCalledWith("/acme/~/settings/billing");
	});
});
