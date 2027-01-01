// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Guest passes section (components/gifts/billing/guest-passes-section.tsx) as the org-settings
// design of 2026-12-31 reshaped it (billing Δ10): one line for the count, only the passes given in
// the table, one "Give a pass" button opening one dialog with Email it or Copy a link, and no section
// at all for an organization that cannot give passes.

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SenderPassView } from "@/lib/gifts/guest-passes";

const { issueGuestPassCode, revokeGuestPassCode, emailGuestPass, copyText } = vi.hoisted(() => ({
	issueGuestPassCode: vi.fn(),
	revokeGuestPassCode: vi.fn(),
	emailGuestPass: vi.fn(),
	copyText: vi.fn(async () => true),
}));

vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("../../settings/billing-rpc-fake")).fakeOrpc }));
vi.mock("@/app/server/actions/gifts", () => ({ issueGuestPassCode, revokeGuestPassCode }));
vi.mock("@/app/server/actions/guest-pass-email", () => ({ emailGuestPass }));
vi.mock("@repo/ui/copy-text", () => ({ copyText }));

import { GuestPassesSection } from "@/components/gifts/billing/guest-passes-section";
import { reads, renderWithReads, resetReads } from "../../settings/billing-rpc-fake";

const MONTH = "2026-11";

/** A pass this month, overridden by `over`. */
function pass(id: string, over: Partial<SenderPassView> = {}): SenderPassView {
	return {
		id,
		state: "issued",
		allowanceMonth: MONTH,
		createdAt: "2026-11-24T10:00:00.000Z",
		expiresAt: "2026-12-24T10:00:00.000Z",
		redeemedAt: null,
		...over,
	};
}

/** A paying Pro org's allowance with `issued` passes given. */
function proAllowance(issued: number) {
	return { eligible: true, plan: "pro", month: MONTH, allowance: 3, issued, remaining: 3 - issued };
}

beforeEach(() => {
	resetReads();
	issueGuestPassCode.mockReset();
	revokeGuestPassCode.mockReset();
	emailGuestPass.mockReset();
	copyText.mockClear();
});

describe("GuestPassesSection", () => {
	it("an organization that cannot give passes has no section at all", async () => {
		const { container } = renderWithReads(<GuestPassesSection pastDue={false} />);
		await waitFor(() => expect(reads.passAllowance).toHaveBeenCalled());
		await waitFor(() => expect(container.textContent).toBe(""));
		expect(screen.queryByText(/Guest passes come with/)).toBeNull();
	});

	it("says the count once and lists only the passes given", async () => {
		reads.passAllowance.mockResolvedValue(proAllowance(2));
		reads.passes.mockResolvedValue({
			passes: [
				pass("a"),
				pass("b", { state: "redeemed", createdAt: "2026-11-25T10:00:00.000Z", redeemedAt: "2026-11-26T00:00:00.000Z" }),
			],
			nextBefore: null,
		});
		renderWithReads(<GuestPassesSection pastDue={false} />);
		expect(await screen.findByTestId("guest-passes-left")).toHaveTextContent(
			"1 of 3 passes left this month. New passes on 1 Dec 2026. Each gives someone new 14 days of Pro.",
		);
		expect(screen.getByText("The link works until 24 Dec 2026")).toBeInTheDocument();
		expect(screen.getByText("Pro until 10 Dec 2026")).toBeInTheDocument();
		expect(screen.queryByText("Unused")).toBeNull();
		// Only the sent pass has a row menu, and its one item cancels it.
		expect(screen.getByRole("button", { name: "Actions for the pass given 24 Nov 2026" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Actions for the pass given 25 Nov 2026" })).toBeNull();
	});

	it("shows an empty state, not a table, when no pass was given this month", async () => {
		reads.passAllowance.mockResolvedValue(proAllowance(0));
		renderWithReads(<GuestPassesSection pastDue={false} />);
		expect(await screen.findByText("No passes given this month")).toBeInTheDocument();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("Give a pass is disabled with the reason once every pass is given", async () => {
		reads.passAllowance.mockResolvedValue(proAllowance(3));
		renderWithReads(<GuestPassesSection pastDue={false} />);
		const give = await screen.findByRole("button", { name: "Give a pass" });
		expect(give).toBeDisabled();
		expect(give).toHaveAccessibleDescription(/given every pass this month/i);
	});

	it("emails a pass in one step: the link is never shown", async () => {
		reads.passAllowance.mockResolvedValue(proAllowance(0));
		emailGuestPass.mockResolvedValue({ ok: true });
		renderWithReads(<GuestPassesSection pastDue={false} />);
		fireEvent.click(await screen.findByRole("button", { name: "Give a pass" }));
		const dialog = await screen.findByRole("dialog", { name: "Give a guest pass" });
		expect(within(dialog).getByRole("radio", { name: /Email it/ })).toBeChecked();
		fireEvent.change(within(dialog).getByLabelText("Email address"), { target: { value: "ana@example.com" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Send pass" }));
		await waitFor(() => expect(emailGuestPass).toHaveBeenCalledWith({ email: "ana@example.com", note: undefined }));
		expect(issueGuestPassCode).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("Copy a link issues the pass and shows its link once, in the dialog", async () => {
		reads.passAllowance.mockResolvedValue(proAllowance(0));
		issueGuestPassCode.mockResolvedValue({ ok: true, code: "CODE-1", pass: pass("n", { expiresAt: "2026-12-30T10:00:00.000Z" }) });
		renderWithReads(<GuestPassesSection pastDue={false} />);
		fireEvent.click(await screen.findByRole("button", { name: "Give a pass" }));
		const dialog = await screen.findByRole("dialog", { name: "Give a guest pass" });
		fireEvent.click(within(dialog).getByRole("radio", { name: /Copy a link/ }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Create the link" }));
		expect(await within(dialog).findByText(/\/pass\/CODE-1$/)).toBeInTheDocument();
		expect(within(dialog).getByText(/only time the link is shown/)).toBeInTheDocument();
		expect(issueGuestPassCode).toHaveBeenCalledTimes(1);
		expect(emailGuestPass).not.toHaveBeenCalled();
	});

	it("a refused issue closes the dialog and says why above the list", async () => {
		reads.passAllowance.mockResolvedValue(proAllowance(0));
		issueGuestPassCode.mockResolvedValue({ ok: false, reason: "rate_limited" });
		renderWithReads(<GuestPassesSection pastDue={false} />);
		fireEvent.click(await screen.findByRole("button", { name: "Give a pass" }));
		const dialog = await screen.findByRole("dialog", { name: "Give a guest pass" });
		fireEvent.click(within(dialog).getByRole("radio", { name: /Copy a link/ }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Create the link" }));
		expect(await screen.findByText(/a lot of passes in the last hour/)).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("while a payment is due the section stays, paused", async () => {
		reads.passAllowance.mockResolvedValue({ eligible: false, plan: "pro", month: MONTH, allowance: 0, issued: 1, remaining: 0 });
		reads.passes.mockResolvedValue({ passes: [pass("a")], nextBefore: null });
		renderWithReads(<GuestPassesSection pastDue />);
		expect(await screen.findByTestId("guest-passes-left")).toHaveTextContent("Guest passes are paused while a payment is due.");
		expect(screen.getByRole("button", { name: "Give a pass" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Actions for the pass given 24 Nov 2026" })).toBeDisabled();
	});
});
