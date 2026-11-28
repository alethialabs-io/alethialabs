// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8038: after an email-OTP sign-in on a login page the OAuth provider redirected to, the form
// follows the URL the server's after-sign-in hook answered. It used to navigate to
// /api/auth/mcp/authorize, the old mcp() plugin's endpoint, which Better Auth 1.7 removed — so the
// authorization never completed.

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	search: "",
	push: vi.fn(),
	emailOtp: vi.fn(),
	social: vi.fn(),
	sendVerificationOtp: vi.fn(),
	requestEmailCode: vi.fn(),
	hardNavigate: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(h.search),
	useRouter: () => ({ push: h.push, replace: vi.fn() }),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		signIn: { social: h.social, emailOtp: h.emailOtp },
		emailOtp: { sendVerificationOtp: h.sendVerificationOtp },
	},
}));
vi.mock("@/app/server/actions/auth", () => ({ requestEmailCode: h.requestEmailCode }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("@/components/shell/hard-navigate", () => ({ hardNavigate: h.hardNavigate }));

import { AuthForm } from "@/components/auth/auth-form";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

/** The provider's signed-out redirect to /login (placeholder values). */
const SIGNED =
	"response_type=code&client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s" +
	"&exp=1&ba_iat=1&ba_param=client_id&sig=abc&email=ada%40example.com";

beforeEach(() => {
	document.elementFromPoint = () => null;
	localStorage.clear();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	h.search = SIGNED;
	window.history.replaceState(null, "", `/login?${SIGNED}`);
	for (const fn of [h.push, h.emailOtp, h.social, h.sendVerificationOtp, h.requestEmailCode, h.hardNavigate]) {
		fn.mockReset();
	}
	h.requestEmailCode.mockResolvedValue({ outcome: "send-otp" });
	h.sendVerificationOtp.mockResolvedValue({ data: { success: true }, error: null });
});

/** Sends the code, then pastes a full one, which verifies it. */
async function signInWithCode(): Promise<void> {
	render(<AuthForm mode="login" />);
	fireEvent.click(screen.getByRole("button", { name: /continue with email/i }));
	await waitFor(() => expect(screen.getByText(/we sent a 6-digit code/i)).toBeTruthy());
	const paste = new Event("paste", { bubbles: true, cancelable: true });
	Object.assign(paste, { clipboardData: { getData: () => "123456" } });
	window.dispatchEvent(paste);
	await waitFor(() => expect(h.emailOtp).toHaveBeenCalled());
}

describe("email-OTP sign-in on an OAuth resume", () => {
	it("follows the server's continuation to the client, never /mcp/authorize", async () => {
		h.emailOtp.mockResolvedValue({ data: { redirect: true, url: "https://claude.ai/cb?code=x&state=s" }, error: null });
		await signInWithCode();
		await waitFor(() => expect(h.hardNavigate).toHaveBeenCalledWith("https://claude.ai/cb?code=x&state=s"));
		for (const [href] of h.hardNavigate.mock.calls) expect(String(href)).not.toContain("/mcp/authorize");
		expect(h.push).not.toHaveBeenCalled();
	});

	it("leaves the signed query in the address bar for the auth client to send", async () => {
		h.emailOtp.mockResolvedValue({ data: { redirect: true, url: "https://claude.ai/cb?code=x" }, error: null });
		await signInWithCode();
		expect(new URLSearchParams(window.location.search).get("sig")).toBe("abc");
		expect(new URLSearchParams(window.location.search).has("step")).toBe(false);
	});

	it("says so, and goes nowhere, when the server did not continue", async () => {
		h.emailOtp.mockResolvedValue({ data: { token: "t", user: { id: "u" } }, error: null });
		await signInWithCode();
		await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/didn’t continue/));
		expect(h.hardNavigate).not.toHaveBeenCalled();
		expect(h.push).not.toHaveBeenCalled();
	});
});

describe("social sign-in on an OAuth resume", () => {
	it("hands no /mcp/authorize URL to the provider; the server resumes on the callback", async () => {
		h.social.mockResolvedValue({ data: { url: "https://github.com/login/oauth/authorize?x=1", redirect: true }, error: null });
		// No prefilled address, so the form opens on the provider tiles.
		const params = new URLSearchParams(SIGNED);
		params.delete("email");
		h.search = params.toString();
		window.history.replaceState(null, "", `/login?${h.search}`);
		render(<AuthForm mode="login" />);
		fireEvent.click(screen.getByRole("button", { name: "GitHub" }));
		await waitFor(() => expect(h.social).toHaveBeenCalled());
		const [args] = h.social.mock.calls[0];
		expect(JSON.stringify(args)).not.toContain("/mcp/authorize");
	});
});
