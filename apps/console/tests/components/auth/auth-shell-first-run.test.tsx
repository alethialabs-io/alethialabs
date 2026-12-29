// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The out-of-shell frame and /login as the first-run design of 2026-12-29 draws them:
//   · Frame Δ1 — the footer's status link says "System status" and claims nothing (it said "All
//     systems operational", a fixed string, beside a pulsing dot that read from nothing);
//   · sign-in Δ1 — /login has no sub-line ("Your clusters are where you left them." was said to
//     every visitor); /signup keeps its own;
//   · sign-in Δ2 — the email field is "Email", not "Work email": personal addresses are accepted.

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ statusUrl: "https://status.example" as string | undefined }));

vi.mock("next-runtime-env", () => ({
	env: (name: string) => (name === "NEXT_PUBLIC_STATUS_URL" ? h.statusUrl : undefined),
}));
vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(""),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		signIn: { social: vi.fn(), emailOtp: vi.fn() },
		emailOtp: { sendVerificationOtp: vi.fn() },
	},
}));
vi.mock("@/app/server/actions/auth", () => ({ requestEmailCode: vi.fn() }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn() }));

import { AuthForm } from "@/components/auth/auth-form";
import { AuthShell } from "@/components/auth/auth-shell";
import { useAuthPrefsStore } from "@/lib/stores/use-auth-prefs-store";

beforeEach(() => {
	localStorage.clear();
	useAuthPrefsStore.setState({ lastMethod: null, lastEmail: null });
	h.statusUrl = "https://status.example";
});

describe("the out-of-shell frame's footer (Frame Δ1)", () => {
	it("links the status page as System status, and claims no state", () => {
		const { container } = render(
			<AuthShell switchPrompt="New to Alethia?" switchHref="/signup" switchLabel="Create an account">
				<p>card</p>
			</AuthShell>,
		);
		expect(screen.getByRole("link", { name: "System status" })).toHaveAttribute("href", "https://status.example");
		expect(screen.queryByText(/operational/i)).toBeNull();
		expect(container.querySelector(".ah-pulse")).toBeNull();
	});

	it("draws no status link where no status page is configured", () => {
		h.statusUrl = undefined;
		render(
			<AuthShell switchPrompt="New to Alethia?" switchHref="/signup" switchLabel="Create an account">
				<p>card</p>
			</AuthShell>,
		);
		expect(screen.queryByRole("link", { name: "System status" })).toBeNull();
	});
});

describe("/login and /signup (sign-in Δ1, Δ2)", () => {
	it("/login has its eyebrow and title and no sub-line", () => {
		render(<AuthForm mode="login" />);
		expect(screen.getByRole("heading", { level: 1, name: "Sign in to Alethia" })).toBeInTheDocument();
		expect(screen.queryByText("Your clusters are where you left them.")).toBeNull();
	});

	it("/signup keeps its sub-line", () => {
		render(<AuthForm mode="signup" />);
		expect(screen.getByText("Your first cluster, on any cloud.")).toBeInTheDocument();
	});

	it("labels the email field Email", () => {
		render(<AuthForm mode="login" />);
		fireEvent.click(screen.getByRole("button", { name: /continue with email/i }));
		expect(screen.getByLabelText("Email")).toHaveAttribute("type", "email");
		expect(screen.queryByLabelText("Work email")).toBeNull();
	});
});
