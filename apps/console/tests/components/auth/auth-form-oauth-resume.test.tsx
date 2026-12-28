// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8038: after an email-OTP sign-in on a login page the OAuth provider redirected to, the form
// follows the URL the server's after-sign-in hook answered. It used to navigate to
// /api/auth/mcp/authorize, the old mcp() plugin's endpoint, which Better Auth 1.7 removed — so the
// authorization never completed.
//
// #8042: SSO sign-in (`/sso/<slug>`) is a navigation, so the form hands the route the signed query
// the auth client would have sent; and once the signed link has expired, the form says to start the
// connection again from the app instead of a generic send error.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
	useSearchParams: () => new URLSearchParams(window.location.search),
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
import { clearSentCode } from "@/components/auth/sent-code";
import { signedOAuthQuery } from "@/lib/auth/oauth-resume";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

/** A signature expiry far in the future (2100-01-01), in seconds. */
const LIVE_EXP = "4102444800";

/** The provider's signed-out redirect to /login (placeholder values). */
const SIGNED =
	"response_type=code&client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s" +
	`&exp=${LIVE_EXP}&ba_iat=1&ba_param=client_id&ba_param=exp&sig=abc&email=ada%40example.com`;

/** Points the page at `search`, for both the router hook and the address bar. */
function visit(search: string): void {
	h.search = search;
	window.history.replaceState(null, "", `/login?${search}`);
}

/** SIGNED with its expiry in the past. */
function expired(): string {
	const params = new URLSearchParams(SIGNED);
	params.set("exp", "1");
	return params.toString();
}

/** `search` without the prefilled address, so the form opens on the sign-in options (SSO among them). */
function withoutEmail(search: string): string {
	const params = new URLSearchParams(search);
	params.delete("email");
	return params.toString();
}

beforeEach(() => {
	document.elementFromPoint = () => null;
	localStorage.clear();
	sessionStorage.clear();
	clearSentCode();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	visit(SIGNED);
	for (const fn of [h.push, h.emailOtp, h.social, h.sendVerificationOtp, h.requestEmailCode, h.hardNavigate]) {
		fn.mockReset();
	}
	h.requestEmailCode.mockResolvedValue({ outcome: "send-otp" });
	h.sendVerificationOtp.mockResolvedValue({ data: { success: true }, error: null });
});

/** Lets the wizard engine finish booting: it asks the email step's gate before it moves anywhere. */
async function booted(): Promise<void> {
	await act(async () => {});
}

/** Sends the code, then pastes a full one, which verifies it. */
async function signInWithCode(): Promise<void> {
	render(<AuthForm mode="login" />);
	await booted();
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

	it("leaves the signed query the auth client sends exactly as the provider wrote it", async () => {
		// The step now lives in the URL (#6953), beside the provider's query. What the auth client
		// and the SSO route send is only the SIGNED part (`ba_param`'s names, `ba_param`, `sig`), and
		// neither `step` nor `email` is ever one of those names, so that part must not move.
		const before = signedOAuthQuery(window.location.search);
		h.emailOtp.mockResolvedValue({ data: { redirect: true, url: "https://claude.ai/cb?code=x" }, error: null });
		await signInWithCode();
		expect(new URLSearchParams(window.location.search).get("step")).toBe("code");
		expect(before).not.toBeNull();
		expect(signedOAuthQuery(window.location.search)).toBe(before);
	});

	it("says so, and goes nowhere, when the server did not continue", async () => {
		h.emailOtp.mockResolvedValue({ data: { token: "t", user: { id: "u" } }, error: null });
		await signInWithCode();
		await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/didn't continue/));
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
		await booted();
		fireEvent.click(screen.getByRole("button", { name: "GitHub" }));
		await waitFor(() => expect(h.social).toHaveBeenCalled());
		const [args] = h.social.mock.calls[0];
		expect(JSON.stringify(args)).not.toContain("/mcp/authorize");
	});
});

describe("SSO sign-in on an OAuth resume (#8042)", () => {
	it("hands the route the provider's signed query, and only its signed parameters", async () => {
		visit(withoutEmail(SIGNED));
		const user = userEvent.setup();
		render(<AuthForm mode="login" />);
		await user.click(screen.getByRole("button", { name: /continue with sso/i }));
		await user.type(screen.getByLabelText("Organization"), "acme");
		await user.click(screen.getByRole("button", { name: /^continue$/i }));
		await waitFor(() => expect(h.hardNavigate).toHaveBeenCalledTimes(1));
		const href = new URL(String(h.hardNavigate.mock.calls[0][0]), "https://c.test");
		expect(href.pathname).toBe("/sso/acme");
		const oauthQuery = new URLSearchParams(href.searchParams.get("oauth_query") ?? "");
		expect(oauthQuery.get("sig")).toBe("abc");
		expect(oauthQuery.get("client_id")).toBe("c1");
		expect(oauthQuery.get("exp")).toBe(LIVE_EXP);
		// Not named by `ba_param`, so not part of what was signed.
		expect(oauthQuery.has("response_type")).toBe(false);
		expect(oauthQuery.has("state")).toBe(false);
	});

	it("carries no oauth_query on an ordinary sign-in", async () => {
		visit("");
		const user = userEvent.setup();
		render(<AuthForm mode="login" />);
		await user.click(screen.getByRole("button", { name: /continue with sso/i }));
		await user.type(screen.getByLabelText("Organization"), "acme");
		await user.click(screen.getByRole("button", { name: /^continue$/i }));
		await waitFor(() => expect(h.hardNavigate).toHaveBeenCalledWith("/sso/acme"));
	});

	it("says to start again from the app, and goes nowhere, once the link has expired", async () => {
		visit(withoutEmail(expired()));
		const user = userEvent.setup();
		render(<AuthForm mode="login" />);
		await user.click(screen.getByRole("button", { name: /continue with sso/i }));
		await user.type(screen.getByLabelText("Organization"), "acme");
		await user.click(screen.getByRole("button", { name: /^continue$/i }));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/start the connection again from your app/i));
		expect(h.hardNavigate).not.toHaveBeenCalled();
	});

	it("renders the route's connection_expired refusal as the same sentence", () => {
		visit(`${SIGNED}&sso_error=connection_expired`);
		render(<AuthForm mode="login" />);
		expect(screen.getByText(/start the connection again from your app/i)).toBeTruthy();
	});
});

describe("an expired signed link (#8042)", () => {
	it("says to start again from the app instead of the generic send error, and sends nothing", async () => {
		visit(expired());
		render(<AuthForm mode="login" />);
		await booted();
		fireEvent.click(screen.getByRole("button", { name: /continue with email/i }));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/start the connection again from your app/i));
		expect(screen.getByRole("alert").textContent).not.toMatch(/couldn't send the code/i);
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();
	});
});
