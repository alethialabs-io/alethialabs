// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The account dialog's "Release emails" switch. What must hold: it asks nothing while the dialog is
// closed; it is absent where release emails are not offered; it shows the SES contact list's answer (off by
// default, opt-in); and flipping it sends exactly `{ subscribed }` for the signed-in user. The read
// router and the server action are the mock; the switch, the oRPC query utils and `useActionMutation`
// are real.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	getReleaseEmails: vi.fn<() => Promise<unknown>>(),
	setReleaseEmails: vi.fn(),
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
}));
vi.mock("@/app/server/actions/release-emails", () => ({ setReleaseEmails: h.setReleaseEmails }));
vi.mock("@/lib/rpc/client", async () => {
	const { createTanstackQueryUtils } = await import("@orpc/tanstack-query");
	return { orpc: createTanstackQueryUtils({ account: { releaseEmails: () => h.getReleaseEmails() } }) };
});
vi.mock("sonner", () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

import { ReleaseEmailsSetting, withSubscribed } from "@/components/shell/release-emails-setting";

/** Renders the setting, with the dialog `open` or not. */
function renderSetting(open = true) {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<ReleaseEmailsSetting open={open} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	h.getReleaseEmails.mockReset();
	h.setReleaseEmails.mockReset();
	h.toastSuccess.mockReset();
	h.toastError.mockReset();
});

describe("ReleaseEmailsSetting", () => {
	it("asks nothing while the dialog is closed", async () => {
		h.getReleaseEmails.mockResolvedValue({ available: true, subscribed: false });
		renderSetting(false);
		await new Promise((r) => setTimeout(r, 0));
		expect(h.getReleaseEmails).not.toHaveBeenCalled();
		expect(screen.queryByRole("switch")).toBeNull();
	});

	it("renders nothing where release emails are not offered", async () => {
		h.getReleaseEmails.mockResolvedValue({ available: false });
		renderSetting();
		await waitFor(() => expect(h.getReleaseEmails).toHaveBeenCalled());
		expect(screen.queryByRole("switch", { name: "Release emails" })).toBeNull();
	});

	it("is off until the person turns it on, and sends only `{ subscribed: true }`", async () => {
		h.getReleaseEmails.mockResolvedValue({ available: true, subscribed: false });
		h.setReleaseEmails.mockImplementation(async () => {
			// The server now answers with the new state, so the refetch after the write agrees with the switch.
			h.getReleaseEmails.mockResolvedValue({ available: true, subscribed: true });
			return { ok: true, data: { subscribed: true } };
		});
		renderSetting();
		const toggle = await screen.findByRole("switch", { name: "Release emails" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		await waitFor(() => expect(h.setReleaseEmails).toHaveBeenCalledWith({ subscribed: true }));
		await waitFor(() => expect(toggle).toBeChecked());
		expect(h.toastSuccess).not.toHaveBeenCalled(); // the switch is the confirmation (#10094)
	});

	it("shows on for a subscriber, and turning it off sends `{ subscribed: false }`", async () => {
		h.getReleaseEmails.mockResolvedValue({ available: true, subscribed: true });
		h.setReleaseEmails.mockResolvedValue({ ok: true, data: { subscribed: false } });
		renderSetting();
		const toggle = await screen.findByRole("switch", { name: "Release emails" });
		expect(toggle).toBeChecked();
		await userEvent.click(toggle);
		await waitFor(() => expect(h.setReleaseEmails).toHaveBeenCalledWith({ subscribed: false }));
	});
});

describe("withSubscribed (the optimistic patch)", () => {
	it("flips an offered state and leaves anything else alone", () => {
		expect(withSubscribed({ available: true, subscribed: false }, true)).toEqual({ available: true, subscribed: true });
		expect(withSubscribed({ available: false }, true)).toEqual({ available: false });
		expect(withSubscribed(undefined, true)).toBeUndefined();
	});
});
