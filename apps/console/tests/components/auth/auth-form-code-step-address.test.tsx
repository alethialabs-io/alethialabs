// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The code step always names the address the code went to (prod regression, 2026-12-21: on /login a
// returning user read "We sent a 6-digit code to ."). The address shown is the watched value, else
// the form's own value, else this tab's record of the send — on /login and /signup, entered directly
// (typed, or the remembered address left as it was) and after a refresh.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	/** The page's query: written to the address bar, which the form's steps read and write. */
	set search(value: string) {
		window.history.replaceState(null, "", value ? `/login?${value}` : "/login");
	},
	sendVerificationOtp: vi.fn(),
	requestEmailCode: vi.fn(),
	signInEmailOtp: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(window.location.search),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		signIn: { social: vi.fn(), emailOtp: h.signInEmailOtp },
		emailOtp: { sendVerificationOtp: h.sendVerificationOtp },
	},
}));
vi.mock("@/app/server/actions/auth", () => ({ requestEmailCode: h.requestEmailCode }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("@/components/shell/hard-navigate", () => ({ hardNavigate: vi.fn() }));

import { AuthForm, shownAddress } from "@/components/auth/auth-form";
import { clearPrefillEmail } from "@/components/auth/prefill-email";
import { clearSentCode, writeSentCode } from "@/components/auth/sent-code";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

const MODES = ["login", "signup"] as const;

beforeEach(() => {
	document.elementFromPoint = () => null;
	localStorage.clear();
	sessionStorage.clear();
	clearSentCode();
	clearPrefillEmail();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	h.search = "";
	for (const fn of [h.requestEmailCode, h.sendVerificationOtp, h.signInEmailOtp]) fn.mockReset();
	h.requestEmailCode.mockResolvedValue({ outcome: "send-otp" });
	h.sendVerificationOtp.mockResolvedValue({ data: { success: true }, error: null });
	h.signInEmailOtp.mockResolvedValue({ data: null, error: { status: 400, code: "INVALID_OTP" } });
});

/** Lets the wizard engine finish booting. */
async function booted(): Promise<void> {
	await act(async () => {});
}

/** Waits for the code step, and returns the sentence that names the address. */
async function sentToSentence(): Promise<string> {
	await screen.findByRole("heading", { name: /enter your code/i });
	const sentence = screen.getByText(/we sent a 6-digit code/i);
	return sentence.textContent ?? "";
}

describe.each(MODES)("the code step on /%s names the address", (mode) => {
	it("when it was typed", async () => {
		h.search = "step=email";
		render(<AuthForm mode={mode} />);
		await booted();
		fireEvent.change(await screen.findByLabelText("Work email"), { target: { value: "ada@example.com" } });
		fireEvent.click(screen.getByRole("button", { name: /^continue with email/i }));

		// The address is the sentence's own: "…code to ada@example.com.", never "…code to ."
		expect(await sentToSentence()).toMatch(/code to ada@example\.com\./);
	});

	it("when it was the remembered address, left as it was", async () => {
		useAuthPrefsStore.setState({ lastMethod: "email", lastEmail: "ada@example.com" });
		h.search = "step=email";
		render(<AuthForm mode={mode} />);
		await booted();
		await waitFor(() => expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com"));
		fireEvent.click(screen.getByRole("button", { name: /^continue with email/i }));

		expect(await sentToSentence()).toMatch(/code to ada@example\.com\./);
	});

	it("after a refresh, with no address in the URL", async () => {
		writeSentCode(mode, "ada@example.com", "code");
		h.search = "step=code";
		render(<AuthForm mode={mode} />);
		await booted();

		expect(await sentToSentence()).toMatch(/code to ada@example\.com\./);
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();
	});

	it("when the email is submitted with Enter, and still after the router remounts the form", async () => {
		h.search = "step=email";
		const { unmount } = render(<AuthForm mode={mode} />);
		await booted();
		const field = await screen.findByLabelText("Work email");
		fireEvent.change(field, { target: { value: "borislav+beta@example.com" } });
		// Enter in the field submits its form (implicit submission); jsdom does not do that for a key
		// press, so the submit is fired on the form itself, which is what the browser does.
		const form = field.closest("form");
		if (form === null) throw new Error("the email field is not inside a form");
		fireEvent.submit(form);

		expect(await sentToSentence()).toMatch(/code to borislav\+beta@example\.com\./);
		expect(window.location.search).toBe("?step=code");

		// The router remounting the page between steps: a fresh form, no state, the same tab.
		unmount();
		render(<AuthForm mode={mode} />);
		await booted();

		expect(await sentToSentence()).toMatch(/code to borislav\+beta@example\.com\./);
		expect(h.sendVerificationOtp).toHaveBeenCalledTimes(1);
	});

	it("verifies the address it names", async () => {
		writeSentCode(mode, "ada@example.com", "code");
		h.search = "step=code";
		render(<AuthForm mode={mode} />);
		await booted();
		await sentToSentence();

		fireEvent.paste(window, { clipboardData: { getData: () => "123456" } });

		await waitFor(() => expect(h.signInEmailOtp).toHaveBeenCalled());
		expect(h.signInEmailOtp.mock.calls[0]?.[0]).toMatchObject({ email: "ada@example.com", otp: "123456" });
	});
});

describe("shownAddress", () => {
	it("takes the first address that is not blank: watched, then the form's, then the record", () => {
		expect(shownAddress("a@x.io", "b@x.io", "c@x.io")).toBe("a@x.io");
		expect(shownAddress("", "b@x.io", "c@x.io")).toBe("b@x.io");
		expect(shownAddress(undefined, "  ", "c@x.io")).toBe("c@x.io");
		expect(shownAddress(" ", undefined, null)).toBe("");
	});
});
