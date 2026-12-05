// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8363 — the SAML half of the provider sheet, as signed off on 2026-12-04. SAML has no field called
// "issuer": Alethia's own values (ACS URL, SP entity ID, SP metadata URL — each carrying the provider
// id) are shown read-only to copy, and the admin gives the IdP's entity id, sign-on URL and signing
// certificate, by hand or from its metadata. The registration sends no issuer; an IdP entity id
// equal to our SP entity id is refused before it is sent.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const registerSsoProvider = vi.fn();
const updateSsoProvider = vi.fn();
const readSamlIdpMetadata = vi.fn();

vi.mock("@/app/server/actions/sso", () => ({
	registerSsoProvider: (...a: unknown[]) => registerSsoProvider(...a),
	updateSsoProvider: (...a: unknown[]) => updateSsoProvider(...a),
	readSamlIdpMetadata: (...a: unknown[]) => readSamlIdpMetadata(...a),
	describeSamlCertificate: vi.fn(async () => ({ ok: true, data: null })),
}));
vi.mock("@/lib/rpc/client", () => ({
	orpc: { sso: { key: () => [["sso"]] }, ssoEnforcement: { key: () => [["ssoEnforcement"]] } },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { ProviderSheet } from "@/components/settings/sso/provider-sheet";

const ORIGIN = "https://console.example";
const SP_METADATA = "https://console.example/api/auth/sso/saml2/sp/metadata?providerId=okta";

/** A SAML provider as the settings read returns it. */
const SAML_PROVIDER = {
	id: "5f0c1f3a-2b1e-4c6d-9a8b-7c6d5e4f3a2b",
	providerId: "okta",
	domain: "acme.com",
	issuer: "http://www.okta.com/exk1",
	type: "saml" as const,
	domainVerified: true,
	ssoUrl: "https://acme.okta.com/sso",
	certFingerprint: "AB:CD",
	clientId: null,
	idpEntityId: "http://www.okta.com/exk1",
	cert: { subject: "CN=acme.okta.com", sha256: "AB:CD", notAfter: "2036-12-03T00:00:00.000Z", expired: false },
	linkedAccounts: 3,
};

/** Renders under a fresh QueryClient, which the mutation contract reads. */
function render(ui: ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** Picks SAML and fills the provider section of a new registration. */
async function startSaml(user: ReturnType<typeof userEvent.setup>) {
	await user.click(screen.getByRole("button", { name: /SAML 2\.0/ }));
	await user.click(screen.getByRole("button", { name: /^Provider/i }));
	await user.type(await screen.findByLabelText("Provider id"), "okta");
	await user.type(screen.getByLabelText("Email domain"), "acme.com");
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("ProviderSheet — SAML (#8363)", () => {
	it("shows Alethia's values with the provider id, and asks for no issuer", async () => {
		const user = userEvent.setup();
		render(<ProviderSheet open onOpenChange={vi.fn()} provider={null} canManage origin={ORIGIN} />);
		await startSaml(user);

		await user.click(screen.getByRole("button", { name: /Alethia's details for your IdP/i }));
		expect(await screen.findByText("https://console.example/api/auth/sso/saml2/sp/acs/okta")).toBeInTheDocument();
		// The SP entity id and the SP metadata URL are the same value for a new provider.
		expect(screen.getAllByText(SP_METADATA)).toHaveLength(2);

		await user.click(screen.getByRole("button", { name: /Your IdP's details/i }));
		await user.click(screen.getByRole("button", { name: "Enter manually" }));
		expect(screen.queryByLabelText(/issuer/i)).toBeNull();
		expect(screen.getByLabelText("IdP entity ID")).toBeInTheDocument();
		expect(screen.getByLabelText("IdP single sign-on URL")).toBeInTheDocument();
	});

	it("registers the IdP's details without an issuer", async () => {
		registerSsoProvider.mockResolvedValue({ ok: true, data: { registered: true, providerId: "okta" } });
		const user = userEvent.setup();
		render(<ProviderSheet open onOpenChange={vi.fn()} provider={null} canManage origin={ORIGIN} />);
		await startSaml(user);
		await user.click(screen.getByRole("button", { name: /Your IdP's details/i }));
		await user.click(screen.getByRole("button", { name: "Enter manually" }));
		await user.type(screen.getByLabelText("IdP entity ID"), "http://www.okta.com/exk1");
		await user.type(screen.getByLabelText("IdP single sign-on URL"), "https://acme.okta.com/sso");
		await user.type(screen.getByLabelText("IdP signing certificate (X.509)"), "MIIC");
		await user.click(screen.getByRole("button", { name: "Register provider" }));

		await vi.waitFor(() => expect(registerSsoProvider).toHaveBeenCalledTimes(1));
		const sent: unknown = registerSsoProvider.mock.calls[0]?.[0];
		expect(sent).toEqual({
			providerId: "okta",
			domain: "acme.com",
			settings: {
				type: "saml",
				entryPoint: "https://acme.okta.com/sso",
				cert: "MIIC",
				idpEntityId: "http://www.okta.com/exk1",
				mapping: undefined,
			},
		});
	});

	it("refuses our SP entity id typed as the IdP's, before sending anything", async () => {
		const user = userEvent.setup();
		render(<ProviderSheet open onOpenChange={vi.fn()} provider={null} canManage origin={ORIGIN} />);
		await startSaml(user);
		await user.click(screen.getByRole("button", { name: /Your IdP's details/i }));
		await user.click(screen.getByRole("button", { name: "Enter manually" }));
		await user.type(screen.getByLabelText("IdP entity ID"), SP_METADATA);
		await user.type(screen.getByLabelText("IdP single sign-on URL"), "https://acme.okta.com/sso");
		await user.type(screen.getByLabelText("IdP signing certificate (X.509)"), "MIIC");
		await user.click(screen.getByRole("button", { name: "Register provider" }));

		expect(await screen.findByText(/That is Alethia's SP entity ID/)).toBeInTheDocument();
		expect(registerSsoProvider).not.toHaveBeenCalled();
	});

	it("fills the three fields from the IdP's metadata URL", async () => {
		readSamlIdpMetadata.mockResolvedValue({
			ok: true,
			data: {
				entityId: "http://www.okta.com/exk9",
				ssoUrl: "https://acme.okta.com/app/sso",
				cert: "PEM-1",
				certificates: [
					{ pem: "PEM-1", subject: "CN=acme.okta.com", sha256: "AA:BB", notAfter: "2036-12-03T00:00:00.000Z", expired: false },
				],
			},
		});
		const user = userEvent.setup();
		render(<ProviderSheet open onOpenChange={vi.fn()} provider={null} canManage origin={ORIGIN} />);
		await startSaml(user);
		await user.click(screen.getByRole("button", { name: /Your IdP's details/i }));
		await user.type(await screen.findByLabelText("IdP metadata URL"), "https://acme.okta.com/md");
		await user.click(screen.getByRole("button", { name: "Read" }));

		expect(readSamlIdpMetadata).toHaveBeenCalledWith({ url: "https://acme.okta.com/md" });
		expect(await screen.findByDisplayValue("http://www.okta.com/exk9")).toBeInTheDocument();
		expect(screen.getByDisplayValue("https://acme.okta.com/app/sso")).toBeInTheDocument();
		expect(screen.getByText(/Read just now/)).toBeInTheDocument();
	});

	it("keeps a provider registered before the split on its stored SP entity id, and says who would be locked out", async () => {
		const user = userEvent.setup();
		render(<ProviderSheet open onOpenChange={vi.fn()} provider={SAML_PROVIDER} canManage origin={ORIGIN} />);
		await user.click(screen.getByRole("button", { name: /Alethia's details for your IdP/i }));

		expect(await screen.findByText(/SP entity ID is the same as your IdP's entity ID/)).toBeInTheDocument();
		const useStandard = screen.getByRole("button", { name: "Use the standard SP entity ID" });
		expect(useStandard).toBeDisabled();
		expect(screen.getByText(/3 people sign in through okta/)).toBeInTheDocument();
		const panel = useStandard.closest("div")?.parentElement ?? document.body;
		expect(within(panel).getAllByText("http://www.okta.com/exk1").length).toBeGreaterThan(0);
	});

	it("opens read-only for a member who cannot manage providers: nothing to save", () => {
		render(<ProviderSheet open onOpenChange={vi.fn()} provider={SAML_PROVIDER} canManage={false} origin={ORIGIN} />);
		expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
	});
});
