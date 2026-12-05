// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656) — the three step-up screens' bodies, as the signed-off design draws them: confirm
// (passkey and code, recovery code, locked), passkeys only (no code form), the SSO-without-MFA hint,
// enrolment (any factor: the two choices; passkeys only: the passkey, the app said not to count), and
// sign in again (the limit in words, sign-out then sign-in returning to `next`). Each keeps the way
// out to the personal organization; "Sign out" is AuthShell's header, not drawn here.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	hardNavigate: vi.fn(),
	signOut: vi.fn(),
	verifySecondFactor: vi.fn(),
	toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock("@/components/shell/hard-navigate", () => ({ hardNavigate: h.hardNavigate }));
vi.mock("@/lib/auth/client", () => ({
	authClient: { signOut: h.signOut, signIn: { passkey: vi.fn() }, passkey: { addPasskey: vi.fn() } },
}));
vi.mock("@/app/server/actions/second-factor", () => ({
	verifySecondFactor: h.verifySecondFactor,
	startTotpEnrolment: vi.fn(),
	confirmTotpEnrolment: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import {
	StepUpEnrol,
	StepUpReauthenticate,
	StepUpSecondFactor,
} from "@/components/account/security/step-up/step-up-screens";

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const base = {
	org: { id: "o1", name: "acme" },
	back: "/acme/~/projects",
	personalHref: "/~",
};

beforeEach(() => {
	h.hardNavigate.mockReset();
	h.signOut.mockReset();
	h.verifySecondFactor.mockReset();
});

describe("/step-up/second-factor", () => {
	it("offers the passkey and the code, says the gate's sentence, and continues to next once proved", async () => {
		h.verifySecondFactor.mockResolvedValue({ ok: true, data: { kind: "totp", recoveryCodesLeft: null } });
		render(
			<StepUpSecondFactor
				{...base}
				message="This organization requires a second factor. Confirm yours to continue."
				factors={{ passkey: true, app: true, locked: false }}
				passkeyOnly={false}
				ssoWithoutMfa={null}
			/>,
			{ wrapper },
		);
		expect(screen.getByRole("heading", { level: 1, name: "Confirm it is you" })).toBeInTheDocument();
		expect(screen.getByText("Sign-in policy · acme")).toBeInTheDocument();
		expect(screen.getByText("This organization requires a second factor. Confirm yours to continue.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Use your passkey" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Go to your personal organization" })).toHaveAttribute("href", "/~");

		await userEvent.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
		await userEvent.type(screen.getByLabelText("Recovery code"), "123456");
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		await waitFor(() => expect(h.hardNavigate).toHaveBeenCalledWith("/acme/~/projects"));
	});

	it("passkeys only: no code form, and why codes do not count", () => {
		render(
			<StepUpSecondFactor
				{...base}
				message="This organization requires a passkey or security key. Use yours to continue."
				factors={{ passkey: true, app: true, locked: false }}
				passkeyOnly
				ssoWithoutMfa={null}
			/>,
			{ wrapper },
		);
		expect(screen.getByRole("heading", { level: 1, name: "Use your passkey" })).toBeInTheDocument();
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		expect(screen.getByText(/acme does not accept codes from an authenticator app or recovery codes/)).toBeInTheDocument();
	});

	it("an SSO sign-in without the provider's MFA is told why it is asked; a locked app says where to turn", () => {
		render(
			<StepUpSecondFactor
				{...base}
				message="This organization requires a second factor. Confirm yours to continue."
				factors={{ passkey: false, app: true, locked: true }}
				passkeyOnly={false}
				ssoWithoutMfa="okta"
			/>,
			{ wrapper },
		);
		expect(screen.getByText(/You signed in through/)).toHaveTextContent("You signed in through okta, which did not tell Alethia");
		expect(screen.getByText("Too many wrong codes. Try again in 15 minutes.")).toBeInTheDocument();
		expect(screen.getByRole("textbox")).toBeDisabled();
		expect(screen.getByText(/Ask an owner of acme; they cannot see or reset your factors/)).toBeInTheDocument();
	});
});

describe("/step-up/enrol", () => {
	it("any factor: the passkey (recommended) first, then the authenticator app", async () => {
		render(
			<StepUpEnrol
				{...base}
				message="This organization requires a second factor. Set one up to continue."
				email="mira@acme.com"
				passkeyOnly={false}
				holdsApp={false}
				appLocked={false}
			/>,
			{ wrapper },
		);
		expect(screen.getByRole("heading", { level: 1, name: "Set up a second factor" })).toBeInTheDocument();
		const choices = screen.getAllByRole("button").map((b) => b.textContent ?? "");
		expect(choices[0]).toContain("Passkey or security key");
		expect(choices[0]).toContain("Recommended");
		expect(choices[1]).toContain("Authenticator app");
		await userEvent.click(screen.getByRole("button", { name: /Passkey or security key/ }));
		expect(screen.getByLabelText("Name")).toBeInTheDocument();
	});

	it("passkeys only: the passkey alone, and the app said not to count here", () => {
		render(
			<StepUpEnrol
				{...base}
				message="This organization requires a passkey or security key. Add one to continue."
				email="mira@acme.com"
				passkeyOnly
				holdsApp
				appLocked={false}
			/>,
			{ wrapper },
		);
		expect(screen.getByRole("heading", { level: 1, name: "Add a passkey" })).toBeInTheDocument();
		expect(screen.getByText("Your authenticator app does not count for acme. You keep it for other organizations.")).toBeInTheDocument();
		expect(screen.queryByText("Authenticator app")).not.toBeInTheDocument();
	});
});

describe("/step-up/reauthenticate", () => {
	it("says the limit in words, then signs out and opens sign-in returning to next", async () => {
		h.signOut.mockResolvedValue({ data: { success: true }, error: null });
		render(
			<StepUpReauthenticate
				{...base}
				message="You were inactive for longer than this organization allows. Sign in again to continue."
				limit={{ kind: "idle", minutes: 60 }}
				next="/acme/~/projects/web"
			/>,
			{ wrapper },
		);
		expect(screen.getByText(/acme ends sessions after 1 hour without activity./)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));
		await waitFor(() =>
			expect(h.hardNavigate).toHaveBeenCalledWith(`/login?${new URLSearchParams({ next: "/acme/~/projects/web" }).toString()}`),
		);
	});

	it("a sign-out the server refused leaves the person here and says so", async () => {
		h.signOut.mockResolvedValue({ data: null, error: { status: 500 } });
		render(
			<StepUpReauthenticate
				{...base}
				message="This organization limits how long a session lasts. Sign in again to continue."
				limit={{ kind: "absolute", minutes: 720 }}
				next={null}
			/>,
			{ wrapper },
		);
		expect(screen.getByText(/acme ends sessions after 12 hours\./)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));
		expect(await screen.findByText("Couldn't sign you out. You are still signed in. Try again.")).toBeInTheDocument();
		expect(h.hardNavigate).not.toHaveBeenCalled();
	});
});
