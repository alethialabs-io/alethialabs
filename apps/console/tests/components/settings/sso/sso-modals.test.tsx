// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The two small modals the provider table opens (org settings design 2026-12-31, Δ1), and the page's
// one access notice (Δ3), state by state.
//
// Verify domain: the DNS TXT record (Record, Value, each with Copy) and "Opening this again shows the
// same record while it is valid."; the commonest answer — the record is not visible yet — in the
// problem tone directly above the button it answers; a verified domain closes the modal.
// Test connection: each check with its detail, and a verdict that says only what was checked —
// "reached" for a fetched OIDC discovery document, the stored details for SAML (no network call).
// The notice: nothing for an owner, the owner-only settings and their owners for an admin, and for a
// viewer without Manage members who holds it and who the owners are.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SsoBootstrap, SsoProviderRow } from "@/app/server/actions/sso";

const h = vi.hoisted(() => ({
	requestSsoDomainVerification: vi.fn(),
	verifySsoDomain: vi.fn(),
	testSsoProvider: vi.fn(),
}));
vi.mock("@/app/server/actions/sso", () => ({
	requestSsoDomainVerification: (...a: unknown[]) => h.requestSsoDomainVerification(...a),
	verifySsoDomain: (...a: unknown[]) => h.verifySsoDomain(...a),
	testSsoProvider: (...a: unknown[]) => h.testSsoProvider(...a),
}));
vi.mock("@/lib/rpc/client", () => ({
	orpc: { sso: { key: () => [["sso"]] }, ssoEnforcement: { key: () => [["ssoEnforcement"]] } },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

import { SsoAccessNotice } from "@/components/settings/sso/sso-access-notice";
import { TestConnectionDialog } from "@/components/settings/sso/test-connection-dialog";
import { VerifyDomainDialog } from "@/components/settings/sso/verify-domain-dialog";

const ENTRA: SsoProviderRow = {
	id: "row-entra",
	providerId: "entra",
	domain: "eu.acme.example",
	issuer: "https://login.microsoftonline.com/t/v2.0",
	type: "oidc",
	domainVerified: false,
	ssoUrl: null,
	certFingerprint: null,
	clientId: "client",
	idpEntityId: null,
	cert: null,
	linkedAccounts: 0,
};

/** Renders under a fresh QueryClient, which the mutation contract reads. */
function render(ui: ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
	vi.clearAllMocks();
	h.requestSsoDomainVerification.mockResolvedValue({
		ok: true,
		data: { record: "_alethia-sso-entra.eu.acme.example", token: "alethia-verification=abc123" },
	});
});

describe("Verify domain", () => {
	it("shows the record to publish, each value with Copy, and that it stays the same while valid", async () => {
		render(<VerifyDomainDialog provider={ENTRA} onClose={vi.fn()} />);
		const dialog = await screen.findByRole("dialog", { name: "Verify eu.acme.example" });
		expect(within(dialog).getByText(/Sign-in through entra stays off until you prove you control the domain/)).toBeInTheDocument();
		expect(await within(dialog).findByText("_alethia-sso-entra.eu.acme.example")).toBeInTheDocument();
		expect(within(dialog).getByText("alethia-verification=abc123")).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Copy the record name" })).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Copy the record value" })).toBeInTheDocument();
		expect(within(dialog).getByText("Opening this again shows the same record while it is valid.")).toBeInTheDocument();
		expect(h.requestSsoDomainVerification).toHaveBeenCalledTimes(1);
		expect(h.requestSsoDomainVerification).toHaveBeenCalledWith({ id: "row-entra" });
	});

	it("a record not visible yet is the server's sentence, in the problem tone, above Verify domain; the modal stays", async () => {
		h.verifySsoDomain.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "The TXT record was not found yet. DNS can take a few minutes." },
		});
		const onClose = vi.fn();
		const user = userEvent.setup();
		render(<VerifyDomainDialog provider={ENTRA} onClose={onClose} />);
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("_alethia-sso-entra.eu.acme.example");
		await user.click(within(dialog).getByRole("button", { name: "Verify domain" }));
		const alert = await within(dialog).findByRole("alert");
		expect(alert).toHaveTextContent("The TXT record was not found yet.");
		// Directly above the button it answers.
		const verify = within(dialog).getByRole("button", { name: "Verify domain" });
		expect(alert.compareDocumentPosition(verify) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(onClose).not.toHaveBeenCalled();
	});

	it("a verified domain closes the modal onto the row", async () => {
		h.verifySsoDomain.mockResolvedValue({ ok: true, data: { verified: true } });
		const onClose = vi.fn();
		const user = userEvent.setup();
		render(<VerifyDomainDialog provider={ENTRA} onClose={onClose} />);
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("_alethia-sso-entra.eu.acme.example");
		await user.click(within(dialog).getByRole("button", { name: "Verify domain" }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(h.verifySsoDomain).toHaveBeenCalledWith({ id: "row-entra" });
	});

	it("draws nothing while closed, and reads nothing", () => {
		render(<VerifyDomainDialog provider={null} onClose={vi.fn()} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(h.requestSsoDomainVerification).not.toHaveBeenCalled();
	});
});

const OKTA_SAML: SsoProviderRow = { ...ENTRA, id: "row-okta", providerId: "okta", type: "saml", domain: "acme.example" };

describe("Test connection says only what was checked", () => {
	it("SAML: the stored details are well-formed, and Alethia says it did not contact the provider", async () => {
		h.testSsoProvider.mockResolvedValue({
			ok: true,
			data: {
				ok: true,
				checks: [
					{ id: "cert", label: "Signing certificate", ok: true, detail: "valid until 2027-01-31" },
					{ id: "entrypoint", label: "IdP sign-on URL", ok: true, detail: "https://idp.example.com/saml/sso" },
				],
			},
		});
		render(<TestConnectionDialog provider={OKTA_SAML} onClose={vi.fn()} />);
		const dialog = await screen.findByRole("dialog", { name: "Test connection to okta" });
		expect(await within(dialog).findByText("The stored details are well-formed.")).toBeInTheDocument();
		expect(within(dialog).getByText("Well-formed")).toBeInTheDocument();
		expect(within(dialog).getByText("valid until 2027-01-31")).toBeInTheDocument();
		expect(within(dialog).getByText("https://idp.example.com/saml/sso")).toBeInTheDocument();
		expect(within(dialog).getByText(/Alethia did not contact the provider\. Sign in once at the Start URL/)).toBeInTheDocument();
		expect(dialog.textContent ?? "").not.toMatch(/reached|Passed\b/);
	});

	it("SAML: an expired certificate is a problem, in the reader's words", async () => {
		h.testSsoProvider.mockResolvedValue({
			ok: true,
			data: {
				ok: false,
				checks: [
					{ id: "cert", label: "Signing certificate", ok: false, detail: "EXPIRED on 2026-05-01" },
					{ id: "entrypoint", label: "IdP sign-on URL", ok: false, detail: "must be an https:// URL" },
				],
			},
		});
		render(<TestConnectionDialog provider={OKTA_SAML} onClose={vi.fn()} />);
		const dialog = await screen.findByRole("dialog");
		expect(await within(dialog).findByText("A stored detail has a problem.")).toBeInTheDocument();
		expect(within(dialog).getByText("Problem found")).toBeInTheDocument();
		expect(within(dialog).getByText("expired on 2026-05-01")).toBeInTheDocument();
		expect(within(dialog).getByText("not an https:// URL")).toBeInTheDocument();
		expect(within(dialog).getAllByText("Problem:")).toHaveLength(2);
	});

	it("OIDC: reached, when the discovery document was fetched and matches", async () => {
		h.testSsoProvider.mockResolvedValue({
			ok: true,
			data: {
				ok: true,
				checks: [
					{ id: "discovery", label: "Discovery document", ok: true, detail: "HTTP 200" },
					{ id: "issuer", label: "Issuer matches", ok: true, detail: "https://login.example/t/v2.0" },
				],
			},
		});
		render(<TestConnectionDialog provider={ENTRA} onClose={vi.fn()} />);
		const dialog = await screen.findByRole("dialog", { name: "Test connection to entra" });
		expect(await within(dialog).findByText("Reached")).toBeInTheDocument();
		expect(within(dialog).getByText(/Alethia reached the provider's discovery document, and it matches/)).toBeInTheDocument();
		expect(within(dialog).getByText(/Sign-in itself was not tested/)).toBeInTheDocument();
		expect(h.testSsoProvider).toHaveBeenCalledWith({ id: "row-entra" });
	});

	it("OIDC: not reached, when the discovery fetch failed; never a bare Failed", async () => {
		h.testSsoProvider.mockResolvedValue({
			ok: true,
			data: {
				ok: false,
				checks: [{ id: "discovery", label: "Discovery document", ok: false, detail: "This destination isn't publicly reachable over HTTPS." }],
			},
		});
		render(<TestConnectionDialog provider={ENTRA} onClose={vi.fn()} />);
		const dialog = await screen.findByRole("dialog");
		expect(await within(dialog).findByText("Not reached")).toBeInTheDocument();
		expect(within(dialog).getByText("Alethia could not reach the provider's discovery document.")).toBeInTheDocument();
		expect(within(dialog).getByText("This destination isn't publicly reachable over HTTPS.")).toBeInTheDocument();
		expect(within(dialog).queryByText("Failed")).toBeNull();
	});

	it("OIDC: reached but mismatched says both halves", async () => {
		h.testSsoProvider.mockResolvedValue({
			ok: true,
			data: {
				ok: false,
				checks: [
					{ id: "discovery", label: "Discovery document", ok: true, detail: "HTTP 200" },
					{ id: "jwks_uri", label: "JWKS URI", ok: false, detail: "missing from the discovery document" },
				],
			},
		});
		render(<TestConnectionDialog provider={ENTRA} onClose={vi.fn()} />);
		const dialog = await screen.findByRole("dialog");
		expect(await within(dialog).findByText(/Alethia reached the provider, but its discovery document does not match/)).toBeInTheDocument();
		expect(within(dialog).getByText("missing from the discovery document")).toBeInTheDocument();
	});
});

/** The bootstrap's "who can change what" half. */
function who(over: Partial<SsoBootstrap>): Pick<SsoBootstrap, "canManage" | "viewerIsOwner" | "owners" | "managers"> {
	return { canManage: true, viewerIsOwner: true, owners: null, managers: null, ...over };
}

describe("the page's access notice (Δ3)", () => {
	it("says nothing to an owner who manages members", () => {
		const { container } = render(<SsoAccessNotice bootstrap={who({})} ownerScope="both" manageScope="all" />);
		expect(container.querySelector("[data-slot='sso-access-notice']")).toBeNull();
	});

	it("names the owners to an admin, for the owner-only settings", () => {
		render(
			<SsoAccessNotice
				bootstrap={who({ viewerIsOwner: false, owners: { names: ["Dana Okoye"], more: 0 } })}
				ownerScope="both"
				manageScope="all"
			/>,
		);
		const notice = document.querySelector("[data-slot='sso-access-notice']");
		expect(notice).toHaveTextContent("Sign-in requirements and enforcement are owner-only. Dana Okoye can change them.");
	});

	it("tells a viewer what they cannot change and who can, by name", () => {
		render(
			<SsoAccessNotice
				bootstrap={who({
					canManage: false,
					viewerIsOwner: false,
					owners: { names: ["Dana Okoye"], more: 0 },
					managers: { names: ["Dana Okoye", "Rafael Costa"], more: 0 },
				})}
				ownerScope="both"
				manageScope="all"
			/>,
		);
		const notice = document.querySelector("[data-slot='sso-access-notice']");
		expect(notice).toHaveTextContent(
			"You can see these settings but not change them. Identity providers, group mapping and SCIM need the Manage members permission, which Dana Okoye and Rafael Costa have. Sign-in requirements and enforcement are owner-only: Dana Okoye.",
		);
	});

	it("says the rule without names when the viewer may not see them", () => {
		render(
			<SsoAccessNotice
				bootstrap={who({ canManage: false, viewerIsOwner: false })}
				ownerScope="both"
				manageScope="all"
			/>,
		);
		const notice = document.querySelector("[data-slot='sso-access-notice']");
		expect(notice).toHaveTextContent("the Manage members permission. Ask an owner or admin.");
		expect(notice).toHaveTextContent("Sign-in requirements and enforcement are owner-only.");
	});
});
