// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656) — passkey sign-in on /login: "Sign in with a passkey" below the other options
// where the instance offers passkeys (never on sign-up, never where it does not), the remembered
// passkey leading with "Last used" (Q8), a successful passkey sign-in landing where any sign-in does
// and being remembered, and a failed one saying so in the form's banner.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ push: vi.fn(), passkey: vi.fn() }));

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(""),
	useRouter: () => ({ push: h.push, replace: vi.fn() }),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		signIn: { social: vi.fn(), emailOtp: vi.fn(), passkey: h.passkey },
		emailOtp: { sendVerificationOtp: vi.fn() },
	},
}));
vi.mock("@/app/server/actions/auth", () => ({ requestEmailCode: vi.fn() }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));

import { PASSKEY_SIGN_IN_FAILED } from "@/components/auth/passkey/passkey-sign-in";
import { AuthForm } from "@/components/auth/auth-form";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

beforeEach(() => {
	localStorage.clear();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	h.push.mockReset();
	h.passkey.mockReset();
});

describe("AuthForm — passkey sign-in", () => {
	it("offers it below the other options where the instance offers passkeys, and only on sign-in", () => {
		const { unmount } = render(<AuthForm mode="login" passkeys />);
		expect(screen.getByRole("button", { name: "Sign in with a passkey" })).toBeInTheDocument();
		unmount();
		const signup = render(<AuthForm mode="signup" passkeys />);
		expect(screen.queryByRole("button", { name: /passkey/i })).not.toBeInTheDocument();
		signup.unmount();
		render(<AuthForm mode="login" />);
		expect(screen.queryByRole("button", { name: /passkey/i })).not.toBeInTheDocument();
	});

	it("leads with a remembered passkey, marked last used, and offers it once", () => {
		useAuthPrefsStore.setState({ lastMethod: "passkey", lastEmail: null });
		render(<AuthForm mode="login" passkeys />);
		expect(screen.getByRole("button", { name: "Sign in with a passkey (last used)" })).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: /passkey/i })).toHaveLength(1);
	});

	it("signs in, remembers the passkey, and lands where a sign-in does", async () => {
		h.passkey.mockResolvedValue({ data: { session: {} }, error: null });
		render(<AuthForm mode="login" passkeys />);
		await userEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
		await waitFor(() => expect(h.push).toHaveBeenCalledWith("/dashboard"));
		expect(h.passkey).toHaveBeenCalledWith({ autoFill: false });
		expect(useAuthPrefsStore.getState().lastMethod).toBe("passkey");
	});

	it("says a passkey sign-in that did not complete, and remembers nothing", async () => {
		h.passkey.mockResolvedValue({ data: null, error: { code: "AUTH_CANCELLED", status: 400 } });
		render(<AuthForm mode="login" passkeys />);
		await userEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(PASSKEY_SIGN_IN_FAILED);
		expect(h.push).not.toHaveBeenCalled();
		expect(useAuthPrefsStore.getState().lastMethod).toBeNull();
	});
});
