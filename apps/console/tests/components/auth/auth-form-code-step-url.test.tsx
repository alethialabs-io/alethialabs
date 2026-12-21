// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// CON-PB1 (#6951): two of the sign-in form's P3 findings.
//
//   A-21  the login heading says "Sign in", the verb the rest of the product uses — not "Log in";
//   A-25  a refresh on "Enter your code" used to drop the person back on the provider grid. Sending
//         the code now records `?step=code`, and a form opened on it in the tab that sent the code
//         starts on the code step. Since #6953 the step is the wizard engine's, and the code step is
//         behind the email step's gate: a tab that sent that address nothing lands on the email step
//         with the address filled in, and sends nothing until asked.
//
//   The address is NOT in the code step's URL (2026-12-21): an email in a URL reaches server logs,
//   analytics page views and `Referer` headers. The tab's record of the send (`sent-code.ts`) holds
//   it, and a refresh reads it back from there, so "We sent a code to <address>" and Change work.

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	/** The page's query: written to the address bar, which the form's steps read and write. */
	set search(value: string) {
		window.history.replaceState(null, "", value ? `/login?${value}` : "/login");
	},
	get search(): string {
		return window.location.search.replace(/^\?/, "");
	},
	sendVerificationOtp: vi.fn(),
	requestEmailCode: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(window.location.search),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		signIn: { social: vi.fn(), emailOtp: vi.fn() },
		emailOtp: { sendVerificationOtp: h.sendVerificationOtp },
	},
}));
vi.mock("@/app/server/actions/auth", () => ({ requestEmailCode: h.requestEmailCode }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));
vi.mock("@/components/shell/hard-navigate", () => ({ hardNavigate: vi.fn() }));

import { AuthForm } from "@/components/auth/auth-form";
import { clearSentCode, writeSentCode } from "@/components/auth/sent-code";
import { STEP_PARAM } from "@/lib/query/view-url-params";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

beforeEach(() => {
	document.elementFromPoint = () => null;
	localStorage.clear();
	sessionStorage.clear();
	clearSentCode();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	h.search = "";
	h.requestEmailCode.mockReset();
	h.requestEmailCode.mockResolvedValue({ outcome: "send-otp" });
	h.sendVerificationOtp.mockReset();
	h.sendVerificationOtp.mockResolvedValue({ data: { success: true }, error: null });
});

/** Lets the wizard engine finish booting: it asks the email step's gate before it moves anywhere. */
async function booted(): Promise<void> {
	await act(async () => {});
}

describe("the login heading (A-21)", () => {
	it("says Sign in, never Log in", () => {
		render(<AuthForm mode="login" />);
		expect(screen.getByRole("heading", { name: "Sign in to Alethia" })).toBeInTheDocument();
		expect(screen.queryByText(/log in/i)).toBeNull();
	});
});

describe("the code step survives a refresh (A-25)", () => {
	it("sending the code writes the step into the address bar", async () => {
		h.search = "email=ada@example.com";
		render(<AuthForm mode="login" />);
		await booted();
		fireEvent.click(screen.getByRole("button", { name: /continue with email/i }));
		await waitFor(() => expect(screen.getByText(/we sent a 6-digit code/i)).toBeTruthy());
		const params = new URLSearchParams(window.location.search);
		expect(params.get(STEP_PARAM)).toBe("code");
		expect(params.get("email")).toBeNull();
		expect(window.location.search).not.toContain("example.com");
		expect(window.location.pathname).toBe("/login");
	});

	it("a refresh of the code step, with no address in the URL, still says where the code went", async () => {
		writeSentCode("signup", "ada@example.com", "code");
		h.search = "step=code";
		render(<AuthForm mode="signup" />);
		await booted();
		await waitFor(() => expect(screen.getByRole("heading", { name: /enter your code/i })).toBeInTheDocument());
		expect(screen.getByText("ada@example.com")).toBeInTheDocument();
		expect(window.location.search).not.toContain("example.com");
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();
	});

	it("Change, after that refresh, opens the email step with the address filled in", async () => {
		writeSentCode("signup", "ada@example.com", "code");
		h.search = "step=code";
		render(<AuthForm mode="signup" />);
		await booted();
		await waitFor(() => expect(screen.getByRole("heading", { name: /enter your code/i })).toBeInTheDocument());
		fireEvent.click(screen.getByRole("button", { name: "Change" }));
		await waitFor(() => expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com"));
		expect(new URLSearchParams(window.location.search).get(STEP_PARAM)).toBe("email");
		expect(window.location.search).not.toContain("example.com");
	});

	it("a record for the other page never stands in for this one's address", async () => {
		writeSentCode("login", "ada@example.com", "code");
		h.search = "step=code";
		render(<AuthForm mode="signup" />);
		await booted();
		expect(screen.queryByText(/we sent a 6-digit code/i)).toBeNull();
	});

	it("an address carrying the step opens on the code field once this tab sent that address a code", async () => {
		writeSentCode("login", "ada@example.com", "code");
		h.search = "email=ada@example.com&step=code";
		render(<AuthForm mode="login" />);
		await booted();
		expect(screen.getByRole("heading", { name: /enter your code/i })).toBeInTheDocument();
		expect(screen.getByText(/we sent a 6-digit code/i)).toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "Sign in to Alethia" })).toBeNull();
	});

	it("the same address in a tab that sent nothing opens on the email step, filled in, and sends nothing", async () => {
		h.search = "email=ada@example.com&step=code";
		render(<AuthForm mode="login" />);
		await booted();
		await waitFor(() => expect(screen.getByRole("heading", { name: "Sign in with email" })).toBeInTheDocument());
		expect(screen.getByLabelText("Work email")).toHaveValue("ada@example.com");
		expect(new URLSearchParams(window.location.search).get(STEP_PARAM)).toBe("email");
		expect(h.sendVerificationOtp).not.toHaveBeenCalled();
	});

	it("the step alone, with no address to send to, never opens the code field", async () => {
		h.search = "step=code";
		render(<AuthForm mode="login" />);
		await booted();
		expect(screen.queryByText(/we sent a 6-digit code/i)).toBeNull();
	});
});
