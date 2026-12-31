// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The in-app Talk to sales sheet (#8255, artboards b1 and b2). Pins:
//   · it is prefilled from the account and the org, and the reply address is the account's verified
//     email, shown as text, never as a field the form sends;
//   · it validates with the server's own schema: an empty need and an unchosen size are refused
//     in place, and nothing is sent;
//   · a send that succeeds shows where the reply goes and what happens next;
//   · a refusal from the server says why, and an unverified account cannot send at all.

import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContactSalesResult } from "@/app/server/actions/enterprise";
import type { EnterpriseView } from "@/lib/rpc/procedures/billing";

const { send } = vi.hoisted(() => ({ send: vi.fn<(input: unknown) => Promise<ContactSalesResult>>() }));

vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("../settings/billing-rpc-fake")).fakeOrpc }));
vi.mock("@/app/server/actions/enterprise", () => ({ sendContactSalesRequest: send }));

import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import { reads, renderWithReads, resetReads } from "../settings/billing-rpc-fake";

/** What the sheet reads: an org member with a verified address unless `over` says otherwise. */
function view(over: Partial<EnterpriseView["requester"]> = {}): EnterpriseView {
	return {
		hosted: true,
		standing: { kind: "none" },
		canManageBilling: true,
		requester: { name: "Ana Lindqvist", email: "ana@kestrel.example", emailVerified: true, ...over },
		orgName: "Kestrel Freight",
	};
}

/** Opens the sheet and waits for the form. */
async function open() {
	renderWithReads(<TalkToSalesSheet open onOpenChange={() => {}} />);
	return screen.findByLabelText("Your name");
}

/** Picks a company size from the select, as a person does: pointer events, which base-ui listens for. */
async function chooseSize(label: string) {
	const user = userEvent.setup();
	await user.click(screen.getByRole("combobox", { name: "Company size" }));
	await user.click(await screen.findByRole("option", { name: label }));
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Company size" })).toHaveTextContent(label));
}

beforeEach(() => {
	resetReads();
	send.mockReset();
	reads.enterprise.mockResolvedValue(view());
});

describe("TalkToSalesSheet", () => {
	it("b1: prefilled from the account and the org; the reply address is text, not a field", async () => {
		const name = await open();
		expect(name).toHaveValue("Ana Lindqvist");
		expect(screen.getByLabelText("Company")).toHaveValue("Kestrel Freight");
		expect(screen.getByText("Kestrel Freight", { selector: "span" })).toBeVisible();
		expect(screen.getByTestId("talk-to-sales-reply")).toHaveTextContent(
			"We'll reply to ana@kestrel.example, your account email. You'll get a copy of this request there too.",
		);
		expect(screen.queryByDisplayValue("ana@kestrel.example")).toBeNull();
	});

	it("b1: a surface that knows what is asked about starts the request with it, editable", async () => {
		renderWithReads(<TalkToSalesSheet open onOpenChange={() => {}} need="We'd like the Enterprise agent controls." />);
		const need = await screen.findByLabelText("What do you need?");
		expect(need).toHaveValue("We'd like the Enterprise agent controls.");
		fireEvent.change(need, { target: { value: "Something else" } });
		expect(need).toHaveValue("Something else");
	});

	it("b1: an empty need and an unchosen size are refused in place, and nothing is sent", async () => {
		await open();
		fireEvent.click(screen.getByRole("button", { name: "Send request" }));
		expect(await screen.findByText("Tell us what you need.")).toBeVisible();
		expect(screen.getByText("Choose your company size.")).toBeVisible();
		expect(send).not.toHaveBeenCalled();
	});

	it("b2: a sent request says where the reply goes and what happens next", async () => {
		send.mockResolvedValue({ ok: true, leadId: "lead-1", replyTo: "ana@kestrel.example" });
		await open();
		await chooseSize("51–200 people");
		fireEvent.change(screen.getByLabelText("What do you need?"), { target: { value: "SSO with Okta for 60 engineers" } });
		expect(screen.getByText("30 / 2000")).toBeVisible();
		fireEvent.click(screen.getByRole("button", { name: "Send request" }));

		expect(await screen.findByText("Request sent")).toBeVisible();
		expect(send).toHaveBeenCalledWith({
			name: "Ana Lindqvist",
			company: "Kestrel Freight",
			companySize: "51_200",
			need: "SSO with Okta for 60 engineers",
		});
		expect(screen.getByText("We'll reply to ana@kestrel.example. A copy of your request is in your inbox now.")).toBeVisible();
		expect(screen.getByText(/we can turn on a free pilot for Kestrel Freight, 14 to 30 days/)).toBeVisible();
		expect(screen.getByRole("button", { name: "Done" })).toBeVisible();
	});

	it("a refusal from the server says why, and the form stays", async () => {
		send.mockResolvedValue({ ok: false, reason: "rate_limited" });
		await open();
		await chooseSize("1–10 people");
		fireEvent.change(screen.getByLabelText("What do you need?"), { target: { value: "Audit export" } });
		fireEvent.click(screen.getByRole("button", { name: "Send request" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/several requests today/);
		expect(screen.queryByText("Request sent")).toBeNull();
	});

	it("an unverified account is told to verify first and cannot send", async () => {
		reads.enterprise.mockResolvedValue(view({ emailVerified: false }));
		await open();
		expect(screen.getByTestId("talk-to-sales-reply")).toHaveTextContent(/Verify ana@kestrel.example/);
		await waitFor(() => expect(screen.getByRole("button", { name: "Send request" })).toBeDisabled());
	});
});
