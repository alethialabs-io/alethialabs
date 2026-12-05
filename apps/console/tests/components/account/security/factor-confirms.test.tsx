// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E9-UI (#8656) — the three destructive confirms of Sign-in security, the registry's
// `account.second-factor.regenerate-codes`, `account.second-factor.remove-app` and
// `account.passkey.remove` (apps/console/destructive-actions.yaml). Their fixtures cannot be seeded
// for the live audit (e2e/audit/fixtures-destructive.ts UNSEEDABLE), so this file is what holds each
// to its confirmation: nothing is called before the confirm button, the button needs what the module
// needs, a refusal stays in the dialog under the field in the module's words, and a removal that
// leaves the person short of an organization's requirement says so first.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	regenerateRecoveryCodes: vi.fn(),
	removeTotpFactor: vi.fn(),
	deletePasskey: vi.fn(),
	toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@/app/server/actions/second-factor", () => ({
	regenerateRecoveryCodes: h.regenerateRecoveryCodes,
	removeTotpFactor: h.removeTotpFactor,
}));
vi.mock("@/lib/auth/client", () => ({ authClient: { passkey: { deletePasskey: h.deletePasskey } } }));
vi.mock("sonner", () => ({ toast: h.toast }));

import { RegenerateCodesConfirm, RemoveAppConfirm, RemovePasskeyConfirm } from "@/components/account/security/factor-confirms";

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const acme = { orgId: "o1", name: "acme", slug: "acme", passkeyOnly: false };
const vault = { orgId: "o2", name: "vault", slug: "vault", passkeyOnly: true };

beforeEach(() => {
	h.regenerateRecoveryCodes.mockReset();
	h.removeTotpFactor.mockReset();
	h.deletePasskey.mockReset();
	h.toast.success.mockReset();
});

describe("Regenerate recovery codes?", () => {
	it("names the codes that stop working, needs a code before it can run, and hands over the new set", async () => {
		const onRegenerated = vi.fn();
		const codes = Array.from({ length: 10 }, (_, i) => `aaaa${i}-bbbbb`);
		h.regenerateRecoveryCodes.mockResolvedValue({ ok: true, data: { recoveryCodes: codes } });
		render(<RegenerateCodesConfirm open onOpenChange={() => {}} codesLeft={8} onRegenerated={onRegenerated} />, { wrapper });

		expect(screen.getByRole("alertdialog", { name: "Regenerate recovery codes?" })).toBeInTheDocument();
		expect(screen.getByText(/Your 8 unused codes stop working now/)).toBeInTheDocument();
		expect(screen.getByText("A recovery code is not accepted here.")).toBeInTheDocument();
		const confirm = screen.getByRole("button", { name: "Regenerate codes" });
		expect(confirm).toBeDisabled();

		await userEvent.type(screen.getByLabelText("Code from your authenticator app"), "123456");
		expect(confirm).toBeEnabled();
		await userEvent.click(confirm);
		await waitFor(() => expect(onRegenerated).toHaveBeenCalledWith(codes));
		expect(h.regenerateRecoveryCodes).toHaveBeenCalledWith({ code: "123456" });
	});

	it("keeps the dialog open with the module's sentence under the field, and locks the field when locked", async () => {
		const onRegenerated = vi.fn();
		h.regenerateRecoveryCodes.mockResolvedValueOnce({
			ok: false,
			error: { kind: "conflict", message: "That code is not valid.", code: "INVALID_CODE" },
		});
		render(<RegenerateCodesConfirm open onOpenChange={() => {}} codesLeft={8} onRegenerated={onRegenerated} />, { wrapper });
		const field = screen.getByLabelText("Code from your authenticator app");
		await userEvent.type(field, "000000");
		await userEvent.click(screen.getByRole("button", { name: "Regenerate codes" }));
		expect(await screen.findByText("That code is not valid.")).toBeInTheDocument();
		expect(onRegenerated).not.toHaveBeenCalled();

		h.regenerateRecoveryCodes.mockResolvedValueOnce({
			ok: false,
			error: { kind: "conflict", message: "Too many wrong codes. Try again in 15 minutes.", code: "FACTOR_LOCKED" },
		});
		await userEvent.click(screen.getByRole("button", { name: "Regenerate codes" }));
		expect(await screen.findByText("Too many wrong codes. Try again in 15 minutes.")).toBeInTheDocument();
		expect(field).toBeDisabled();
		expect(screen.getByRole("button", { name: "Regenerate codes" })).toBeDisabled();
	});
});

describe("Remove the authenticator app?", () => {
	it("asks for a code from the app or a recovery code, and warns when it is the only factor an org requires", async () => {
		const onRemoved = vi.fn();
		h.removeTotpFactor.mockResolvedValue({ ok: true, data: { removed: true } });
		render(<RemoveAppConfirm open onOpenChange={() => {}} verified codesLeft={8} shortOf={[acme]} onRemoved={onRemoved} />, { wrapper });

		expect(screen.getByText(/Its codes and your 8 unused recovery codes stop working/)).toBeInTheDocument();
		expect(screen.getByText("This is your only second factor.")).toBeInTheDocument();
		expect(screen.getByText(/acme requires one, so you will be asked to set one up/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove app" })).toBeDisabled();
		await userEvent.type(screen.getByLabelText("Code from the app, or a recovery code"), "k7m2p-x9qrt");
		await userEvent.click(screen.getByRole("button", { name: "Remove app" }));
		await waitFor(() => expect(onRemoved).toHaveBeenCalled());
		expect(h.removeTotpFactor).toHaveBeenCalledWith({ code: "k7m2p-x9qrt" });
	});

	it("removes an app whose set-up was never finished without a code", async () => {
		const onRemoved = vi.fn();
		h.removeTotpFactor.mockResolvedValue({ ok: true, data: { removed: true } });
		render(<RemoveAppConfirm open onOpenChange={() => {}} verified={false} codesLeft={0} shortOf={[]} onRemoved={onRemoved} />, { wrapper });
		expect(screen.queryByLabelText("Code from the app, or a recovery code")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Remove app" }));
		await waitFor(() => expect(h.removeTotpFactor).toHaveBeenCalledWith({ code: "" }));
	});
});

describe("Remove passkey “…”?", () => {
	it("names the key, calls nothing before the confirm, and removes it on confirm", async () => {
		const onRemoved = vi.fn();
		h.deletePasskey.mockResolvedValue({ data: { status: true }, error: null });
		render(
			<RemovePasskeyConfirm
				passkey={{ id: "k1", name: "YubiKey 5C" }}
				onOpenChange={() => {}}
				last={false}
				app
				requirements={[acme]}
				onRemoved={onRemoved}
				onNeedsProof={vi.fn()}
			/>,
			{ wrapper },
		);
		expect(screen.getByRole("alertdialog", { name: "Remove passkey “YubiKey 5C”?" })).toBeInTheDocument();
		expect(screen.queryByText("This is your last passkey.")).not.toBeInTheDocument();
		expect(h.deletePasskey).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Remove passkey" }));
		await waitFor(() => expect(onRemoved).toHaveBeenCalled());
		expect(h.deletePasskey).toHaveBeenCalledWith({ id: "k1" });
	});

	it("warns before removing the last passkey an org counts, and hands over to a proof when the module asks for one", async () => {
		const onNeedsProof = vi.fn();
		const onOpenChange = vi.fn();
		h.deletePasskey.mockResolvedValue({
			data: null,
			error: { code: "SECOND_FACTOR_REQUIRED", message: "Confirm a second factor you already have before you change your factors." },
		});
		render(
			<RemovePasskeyConfirm
				passkey={{ id: "k1", name: "YubiKey 5C" }}
				onOpenChange={onOpenChange}
				last
				app
				requirements={[acme, vault]}
				onRemoved={vi.fn()}
				onNeedsProof={onNeedsProof}
			/>,
			{ wrapper },
		);
		expect(screen.getByText("This is your last passkey.")).toBeInTheDocument();
		expect(screen.getByText(/vault accepts only passkeys and security keys/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Remove passkey" }));
		await waitFor(() => expect(onNeedsProof).toHaveBeenCalledWith({ id: "k1", name: "YubiKey 5C" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
