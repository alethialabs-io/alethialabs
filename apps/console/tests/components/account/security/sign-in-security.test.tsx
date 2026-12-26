// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656) — Account settings › Sign-in security, state by state as the signed-off design
// draws it: no factor (with an org's notice), an authenticator app, passkeys only, both with the app
// locked and the codes low, a build without the module (nothing drawn), loading and a failed read; and
// the steps that replace the dialog's body: "Confirm it is you" before a change the module asks a
// proof for, then the step it was asked for.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	status: null as unknown,
	statusError: null as { status: number } | null,
	passkeys: [] as unknown[],
	handlers: {} as Record<string, FakeHandler>,
	toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
	verifySecondFactor: vi.fn(),
}));

vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("@/lib/auth/client", () => ({
	authClient: {
		$fetch: vi.fn(async () => (h.statusError ? { data: null, error: h.statusError } : { data: h.status, error: null })),
		passkey: {
			listUserPasskeys: vi.fn(async () => ({ data: h.passkeys, error: null })),
			deletePasskey: vi.fn(async () => ({ data: { status: true }, error: null })),
			updatePasskey: vi.fn(async () => ({ data: {}, error: null })),
			addPasskey: vi.fn(),
		},
		signIn: { passkey: vi.fn() },
	},
}));
vi.mock("@/app/server/actions/second-factor", () => ({
	verifySecondFactor: h.verifySecondFactor,
	regenerateRecoveryCodes: vi.fn(),
	removeTotpFactor: vi.fn(),
	startTotpEnrolment: vi.fn(async () => ({ ok: true, data: { secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/Alethia:a@b.c?secret=JBSWY3DPEHPK3PXP" } })),
	confirmTotpEnrolment: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { type SecurityStep, SecurityStepView, SignInSecuritySection } from "@/components/account/security/sign-in-security";

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The section, open, for user `u1`; returns the step spy. */
function renderSection() {
	const onStep = vi.fn();
	render(<SignInSecuritySection userId="u1" open onStep={onStep} />, { wrapper });
	return onStep;
}

/** One passkey row as the plugin lists it. */
function key(id: string, name: string, deviceType = "multiDevice") {
	return { id, name, createdAt: "2026-12-03T10:00:00.000Z", deviceType };
}

beforeEach(() => {
	h.status = { totp: null, passkey: false };
	h.statusError = null;
	h.passkeys = [];
	h.handlers["account.secondFactorRequirements"] = async () => ({ requirements: [] });
	h.verifySecondFactor.mockReset();
	h.toast.success.mockReset();
});

describe("Sign-in security, by what the person holds", () => {
	it("no factor: the empty state with both ways to add one, passkey first, and each requiring org's notice", async () => {
		h.handlers["account.secondFactorRequirements"] = async () => ({
			requirements: [{ orgId: "o1", name: "acme", slug: "acme", passkeyOnly: false }],
		});
		const onStep = renderSection();
		expect(await screen.findByText("No second factor yet")).toBeInTheDocument();
		const buttons = screen.getAllByRole("button").map((b) => b.textContent);
		expect(buttons.indexOf("Add a passkey")).toBeLessThan(buttons.indexOf("Set up an authenticator app"));
		expect(await screen.findByText("acme requires a second factor.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Set up an authenticator app" }));
		expect(onStep).toHaveBeenCalledWith({ kind: "setup-app" });
	});

	it("an authenticator app: On, the codes left as a count, Remove and Regenerate, and passkeys still offered", async () => {
		h.status = { totp: { verified: true, recoveryCodesLeft: 8, locked: false }, passkey: false };
		renderSection();
		expect(await screen.findByText("Authenticator app")).toBeInTheDocument();
		expect(screen.getByText("On")).toBeInTheDocument();
		expect(screen.getByText(/8 of 10 left/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Regenerate" })).toBeEnabled();
		expect(screen.getByText(/None yet. A passkey signs you in without an email code/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Set up" })).not.toBeInTheDocument();
	});

	it("passkeys only: the keys with their date and kind, the app offered, and the no-recovery-codes notice", async () => {
		h.status = { totp: null, passkey: true };
		h.passkeys = [key("k1", "MacBook Pro · Touch ID"), key("k2", "YubiKey 5C", "singleDevice")];
		renderSection();
		expect(await screen.findByText("MacBook Pro · Touch ID")).toBeInTheDocument();
		expect(screen.getByText("Added 3 Dec 2026 · synced passkey")).toBeInTheDocument();
		expect(screen.getByText("Added 3 Dec 2026 · this device only")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Set up" })).toBeInTheDocument();
		expect(screen.getByText(/Without an authenticator app you have no recovery codes/)).toBeInTheDocument();
	});

	it("both, the app locked and the codes low: Locked with the module's sentence, its controls disabled, passkeys usable", async () => {
		h.status = { totp: { verified: true, recoveryCodesLeft: 2, locked: true }, passkey: true };
		h.passkeys = [key("k1", "MacBook Pro · Touch ID")];
		renderSection();
		expect(await screen.findByText("Locked")).toBeInTheDocument();
		expect(screen.getByText("Too many wrong codes. Try again in 15 minutes.")).toBeInTheDocument();
		expect(screen.getByText(/2 of 10 left. Regenerate them before you run out./)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Regenerate" })).toBeDisabled();
		const passkeyRow = screen.getByText("MacBook Pro · Touch ID").closest<HTMLElement>("[data-list-item]");
		expect(within(passkeyRow ?? document.body).getAllByRole("button", { name: "Remove" })[0]).toBeEnabled();
		expect(passkeyRow).not.toBeNull();
	});

	it("a build without the module: nothing at all, and no upsell", async () => {
		h.statusError = { status: 404 };
		const { container } = render(<SignInSecuritySection userId="u1" open onStep={vi.fn()} />, { wrapper });
		await waitFor(() => expect(container.querySelector("[aria-busy]")).toBeNull());
		expect(container).toBeEmptyDOMElement();
	});

	it("a failed read says so with a retry, never as no factors", async () => {
		h.statusError = { status: 500 };
		renderSection();
		expect(await screen.findByText("Couldn't load your second factors")).toBeInTheDocument();
		expect(screen.queryByText("No second factor yet")).not.toBeInTheDocument();
	});

	it("while it loads: a skeleton of the rows", () => {
		renderSection();
		expect(document.querySelector("[data-slot='sign-in-security-skeleton']")).not.toBeNull();
	});
});

describe("the steps in place of the dialog's body", () => {
	it("Confirm it is you, then the step it was asked for", async () => {
		h.status = { totp: { verified: true, recoveryCodesLeft: 9, locked: false }, passkey: false };
		h.verifySecondFactor.mockResolvedValue({ ok: true, data: { kind: "recovery_code", recoveryCodesLeft: 2 } });
		const onStep = vi.fn();
		const step: SecurityStep = { kind: "prove", then: { kind: "add-passkey" } };
		render(<SecurityStepView step={step} userId="u1" email="mira@acme.com" onStep={onStep} onCodesSaved={vi.fn()} />, { wrapper });
		expect(await screen.findByText("Confirm a second factor you already have before you change your factors.")).toBeInTheDocument();
		const field = await screen.findByLabelText("Code from your authenticator app or a recovery code");
		expect(screen.queryByRole("button", { name: "Use your passkey" })).not.toBeInTheDocument();
		await userEvent.type(field, "k7m2p-x9qrt");
		await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(onStep).toHaveBeenCalledWith({ kind: "add-passkey" }));
		// Few left is a problem that stays until read (#10094); the test bridge says it with toast.error.
		expect(h.toast.error).toHaveBeenCalledWith("Recovery code used. 2 left. Regenerate them in Account settings.");
	});

	it("the recovery codes, shown once: Done waits for the box, and says when they are saved", async () => {
		const codes = Array.from({ length: 10 }, (_, i) => `abcd${i}-efghi`);
		const onStep = vi.fn();
		const onCodesSaved = vi.fn();
		render(
			<SecurityStepView
				step={{ kind: "codes", codes, after: "app" }}
				userId="u1"
				email="mira@acme.com"
				onStep={onStep}
				onCodesSaved={onCodesSaved}
			/>,
			{ wrapper },
		);
		expect(screen.getByText("You will not see these again.")).toBeInTheDocument();
		expect(within(screen.getByRole("list", { name: "Recovery codes" })).getAllByRole("listitem")).toHaveLength(10);
		const done = screen.getByRole("button", { name: "Done" });
		expect(done).toBeDisabled();
		await userEvent.click(screen.getByRole("checkbox"));
		expect(onCodesSaved).toHaveBeenLastCalledWith(true);
		await userEvent.click(done);
		expect(onStep).toHaveBeenCalledWith(null);
	});
});
