// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E7-UI (#8652) — Settings › Single sign-on › SCIM provisioning, state by state, as the signed-off
// design (management design/scim-2026-12-05) draws it: the three empty states, connections with the
// JIT-off note, a member's view, a lapsed plan (revoke and disconnect stay live, Q20/Q10), an expiry
// banner, setting up (name, mode radio cards) into the show-once dialog, the connection sheet's
// credentials (two live disable Issue with the reason), Revoke's question, Disconnect's typed
// confirm naming how many members stay (Q11), and the reads pending and failed.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssuedScimCredential } from "@/app/server/actions/scim";
import type { ScimBootstrap, ScimConnectionRow, ScimCredentialRow } from "@/lib/rpc/procedures/scim";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	createScimConnection: vi.fn(),
	issueScimCredential: vi.fn(),
	revokeScimCredential: vi.fn(),
	decommissionScimConnection: vi.fn(),
	toast: { success: vi.fn(), error: vi.fn() },
	handlers: {} as Record<string, FakeHandler>,
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/sso",
	useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("@/app/server/actions/scim", () => ({
	createScimConnection: h.createScimConnection,
	issueScimCredential: h.issueScimCredential,
	revokeScimCredential: h.revokeScimCredential,
	decommissionScimConnection: h.decommissionScimConnection,
}));
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="talk-to-sales" /> : null),
}));
vi.mock("sonner", () => ({ toast: h.toast }));

import { ScimBody, ScimSection } from "@/components/settings/scim/scim-section";
import { SCIM_ADMINS_ONLY, SCIM_TWO_LIVE_REASON, SCIM_UPSELL } from "@/lib/validations/scim";

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const ENDPOINTS = { baseUrl: "https://alethialabs.io/api/auth/scim/v2", tokenUrl: "https://alethialabs.io/api/auth/scim/oauth/token" };

/** An entitled admin on an instance that serves SCIM; `over` applied. */
function boot(over: Partial<ScimBootstrap> = {}): ScimBootstrap {
	return { scim: true, available: true, canManage: true, endpoints: ENDPOINTS, ...over };
}

/** A live credential a year out; `over` applied. */
function credential(over: Partial<ScimCredentialRow> = {}): ScimCredentialRow {
	return {
		credentialId: "ba_scim_credential_Hk29fPz0aLwe",
		status: "active",
		live: true,
		scopes: ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"],
		expiresAt: inDays(365),
		createdAt: inDays(-3),
		lastUsedAt: inDays(-0.01),
		revokedAt: null,
		...over,
	};
}

/** Okta, a bearer connection with one live credential; `over` applied. */
function okta(over: Partial<ScimConnectionRow> = {}): ScimConnectionRow {
	return {
		connectionId: "ba_scim_connection_q3Lr8vXo2NcT",
		name: "Okta",
		authMode: "bearer",
		status: "active",
		createdAt: inDays(-3),
		createdByName: "Maya Petrova",
		provisionedMembers: 214,
		decommissionedAt: null,
		credentials: [credential()],
		...over,
	};
}

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The section's body for one answer of the reads. */
function renderBody(bootstrap: ScimBootstrap, connections: ScimConnectionRow[], verifiedDomains: string[] = ["acme.com"]) {
	return render(
		<ScimBody
			bootstrap={bootstrap}
			connections={connections}
			orgName="acme"
			verifiedDomains={verifiedDomains}
			description="Your identity provider adds, updates and removes acme's members for you."
		/>,
		{ wrapper },
	);
}

/** The issued answer of a create. */
function issued(over: Partial<IssuedScimCredential> = {}): IssuedScimCredential {
	return {
		connectionId: "ba_scim_connection_W8eNc4Tq1sYa",
		name: "Entra ID",
		authMode: "oauth",
		credentialId: "ba_scim_credential_Vn7cT1mQe4Rb",
		expiresAt: inDays(365),
		scopes: ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"],
		token: "ba_scim_credential_Vn7cT1mQe4Rb.secret-value",
		endpoints: ENDPOINTS,
		...over,
	};
}

beforeEach(() => {
	for (const fn of [h.createScimConnection, h.issueScimCredential, h.revokeScimCredential, h.decommissionScimConnection]) fn.mockReset();
	h.toast.success.mockReset();
	h.toast.error.mockReset();
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
	window.history.replaceState(null, "", "/acme/~/settings/sso");
});

afterEach(() => {
	window.history.replaceState(null, "", "/acme/~/settings/sso");
});

describe("before a connection", () => {
	it("SSO without SCIM: the Enterprise empty state, and Talk to sales", async () => {
		renderBody(boot({ scim: false }), []);
		expect(screen.getByText("SCIM provisioning comes with the Enterprise plan")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Talk to sales" }));
		expect(screen.getByTestId("talk-to-sales")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Set up SCIM/ })).toBeNull();
	});

	it("an instance without the digest secret: how its operator turns SCIM on", () => {
		renderBody(boot({ available: false }), []);
		expect(screen.getByText("SCIM is not set up on this Alethia instance")).toBeTruthy();
		expect(screen.getByText("SCIM_CREDENTIAL_HASH_SECRET")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Set up SCIM/ })).toBeNull();
	});

	it("no connection yet: the empty state names the verified domain it can add people on", () => {
		renderBody(boot(), []);
		expect(screen.getByText("No identity provider is connected")).toBeTruthy();
		expect(screen.getByText(/It can add people only on a verified domain: acme\.com\./)).toBeTruthy();
		expect(screen.getByRole("button", { name: /Set up SCIM/ })).toBeEnabled();
	});

	it("no verified domain yet: says so, and Set up stays enabled", () => {
		renderBody(boot(), [], []);
		expect(screen.getByText(/Verify a domain on an SSO provider first/)).toBeTruthy();
		expect(screen.getByRole("button", { name: /Set up SCIM/ })).toBeEnabled();
	});
});

describe("with connections", () => {
	it("lists each with its name, mode and state, and says JIT is off", () => {
		renderBody(boot(), [okta()]);
		const list = screen.getByRole("list", { name: "SCIM connections" });
		const row = within(list).getAllByRole("listitem")[0];
		if (!row) throw new Error("no row");
		expect(row).toHaveAttribute("data-list-item");
		expect(within(row).getByText("Okta")).toBeTruthy();
		expect(within(row).getByText("Bearer token")).toBeTruthy();
		expect(within(row).getByText("Provisioning")).toBeTruthy();
		expect(within(row).getByRole("button", { name: "Manage Okta" })).toBeTruthy();
		expect(screen.getByText("Signing in with SSO no longer adds members.")).toBeTruthy();
	});

	it("a member sees View, and no Set up SCIM: the page's notice names who holds Manage members (org settings design 2026-12-31, Δ3)", () => {
		renderBody(boot({ canManage: false }), [okta()]);
		expect(screen.queryByRole("button", { name: /Set up SCIM/ })).toBeNull();
		expect(screen.queryByText(SCIM_ADMINS_ONLY)).toBeNull();
		expect(screen.getByRole("button", { name: "View Okta" })).toBeTruthy();
	});

	it("a lapsed plan: not the upsell — Offboarding only, what still works, and Set up disabled (Q20)", () => {
		renderBody(boot({ scim: false }), [okta()]);
		expect(screen.queryByText("SCIM provisioning comes with the Enterprise plan")).toBeNull();
		expect(screen.getByText("Offboarding only")).toBeTruthy();
		expect(screen.getByText("Your plan no longer includes SCIM provisioning.")).toBeTruthy();
		expect(screen.getByRole("button", { name: /Set up SCIM/ })).toBeDisabled();
		expect(screen.getAllByText(SCIM_UPSELL).length).toBeGreaterThan(0);
	});

	it("an expiring credential raises the banner with Issue, at the second notice", async () => {
		renderBody(boot(), [okta({ credentials: [credential({ expiresAt: inDays(5.5) })] })]);
		const banner = screen.getByText(/^Okta stops provisioning in 6 days/).closest("[data-slot='scim-notice']");
		if (!(banner instanceof HTMLElement)) throw new Error("no banner");
		expect(banner).toHaveAttribute("role", "status");
		expect(screen.getByText("Expires in 6 days")).toBeTruthy();
		await userEvent.click(within(banner).getByRole("button", { name: "Issue a new credential" }));
		expect(screen.getByRole("dialog", { name: "Issue a new credential for Okta" })).toBeTruthy();
	});

	it("Manage writes the connection into the URL", async () => {
		renderBody(boot(), [okta()]);
		await userEvent.click(screen.getByRole("button", { name: "Manage Okta" }));
		expect(new URLSearchParams(window.location.search).get("scim")).toBe("ba_scim_connection_q3Lr8vXo2NcT");
	});
});

describe("setting up", () => {
	it("creates with a name and the chosen mode, then shows the secret once with Entra's four values", async () => {
		h.createScimConnection.mockResolvedValue({ ok: true, data: issued() });
		renderBody(boot(), []);
		await userEvent.click(screen.getByRole("button", { name: /Set up SCIM/ }));
		expect(screen.getByText(/Signing in with SSO stops adding new members to acme/)).toBeTruthy();
		await userEvent.type(screen.getByLabelText("Name"), "Entra ID");
		await userEvent.click(screen.getByRole("radio", { name: /OAuth client credentials/ }));
		await userEvent.click(screen.getByRole("button", { name: "Create connection" }));
		await waitFor(() => expect(h.createScimConnection).toHaveBeenCalled());
		expect(h.createScimConnection.mock.calls[0]?.[0]).toEqual({
			name: "Entra ID",
			authMode: "oauth",
			expiresInDays: 365,
			scopes: ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"],
		});
		const dialog = await screen.findByRole("dialog", { name: "Copy your client secret" });
		for (const label of ["Tenant URL", "Token endpoint", "Client identifier", "Client secret"]) {
			expect(within(dialog).getByLabelText(label)).toBeTruthy();
		}
		expect(within(dialog).getAllByText("ba_scim_credential_Vn7cT1mQe4Rb.secret-value")).toHaveLength(1);
		await userEvent.click(within(dialog).getByRole("button", { name: "I've copied it" }));
		await waitFor(() => expect(screen.queryByText("ba_scim_credential_Vn7cT1mQe4Rb.secret-value")).toBeNull());
		expect(h.toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Entra ID is connected\. It starts provisioning when you turn it on in /));
	});

	it("refuses an empty name in the form, and says the server's refusal inside the sheet", async () => {
		renderBody(boot(), []);
		await userEvent.click(screen.getByRole("button", { name: /Set up SCIM/ }));
		await userEvent.click(screen.getByRole("button", { name: "Create connection" }));
		expect(await screen.findByText("Give the connection a name, such as Okta")).toBeTruthy();
		expect(h.createScimConnection).not.toHaveBeenCalled();

		h.createScimConnection.mockResolvedValue({
			ok: false,
			error: { kind: "entitlement", message: SCIM_UPSELL, feature: "scim" },
		});
		await userEvent.type(screen.getByLabelText("Name"), "Okta");
		await userEvent.click(screen.getByRole("button", { name: "Create connection" }));
		// One sentence in one raised Notice: what did not happen, then the server's reason.
		expect(await screen.findByText(`The connection wasn't created. ${SCIM_UPSELL}`)).toBeTruthy();
	});

	it("shows a bearer connection Okta's values, not OAuth's", async () => {
		h.createScimConnection.mockResolvedValue({ ok: true, data: issued({ name: "Okta", authMode: "bearer" }) });
		renderBody(boot(), []);
		await userEvent.click(screen.getByRole("button", { name: /Set up SCIM/ }));
		await userEvent.type(screen.getByLabelText("Name"), "Okta");
		await userEvent.click(screen.getByRole("button", { name: "Create connection" }));
		const dialog = await screen.findByRole("dialog", { name: "Copy your bearer token" });
		expect(within(dialog).getByLabelText("SCIM connector base URL")).toBeTruthy();
		expect(within(dialog).getByLabelText("Bearer token")).toBeTruthy();
		expect(within(dialog).getByText("userName")).toBeTruthy();
		expect(within(dialog).queryByText(ENDPOINTS.tokenUrl)).toBeNull();
	});
});

describe("a connection's sheet", () => {
	/** Renders with the sheet of `connection` open. */
	function openSheet(connection: ScimConnectionRow, bootstrap: ScimBootstrap = boot()) {
		window.history.replaceState(null, "", `/acme/~/settings/sso?scim=${connection.connectionId}`);
		renderBody(bootstrap, [connection]);
		return screen.getByRole("dialog", { name: connection.name ?? connection.connectionId });
	}

	it("shows only the mode's non-secret values, and who connected it", () => {
		const sheet = openSheet(okta());
		expect(within(sheet).getByText(/Connected .* by Maya Petrova/)).toBeTruthy();
		expect(within(sheet).getByText(ENDPOINTS.baseUrl)).toBeTruthy();
		expect(within(sheet).queryByText(ENDPOINTS.tokenUrl)).toBeNull();
		expect(within(sheet).getByText(/Shown once, when a credential is issued/)).toBeTruthy();
	});

	it("disables Issue at two live credentials with the reason, and says whether the IdP moved", () => {
		const sheet = openSheet(
			okta({
				credentials: [
					credential({ credentialId: "ba_scim_credential_new", createdAt: inDays(-0.1), lastUsedAt: null }),
					credential({ credentialId: "ba_scim_credential_old", createdAt: inDays(-300) }),
				],
			}),
		);
		const issue = within(sheet).getAllByRole("button", { name: "Issue a new credential" });
		for (const button of issue) expect(button).toBeDisabled();
		expect(within(sheet).getAllByText(SCIM_TWO_LIVE_REASON).length).toBeGreaterThan(0);
		expect(within(sheet).getByText("Okta hasn't used the new credential yet.")).toBeTruthy();
	});

	it("asks before revoking, and says when it is the only live credential", async () => {
		h.revokeScimCredential.mockResolvedValue({ ok: true, data: { revoked: true } });
		const sheet = openSheet(okta());
		await userEvent.click(within(sheet).getByRole("button", { name: "Revoke ba_scim_credential_Hk29fPz0aLwe" }));
		const question = await screen.findByRole("alertdialog", { name: "Revoke this credential?" });
		expect(within(question).getByText(/This is Okta's only live credential/)).toBeTruthy();
		await userEvent.click(within(question).getByRole("button", { name: "Revoke credential" }));
		await waitFor(() =>
			expect(h.revokeScimCredential).toHaveBeenCalledWith({
				connectionId: "ba_scim_connection_q3Lr8vXo2NcT",
				credentialId: "ba_scim_credential_Hk29fPz0aLwe",
			}),
		);
	});

	it("Disconnect is typed, and names how many members Okta added (Q11)", async () => {
		const sheet = openSheet(okta());
		await userEvent.click(within(sheet).getByRole("button", { name: "Disconnect" }));
		const confirm = await screen.findByRole("alertdialog", { name: "Disconnect Okta?" });
		expect(within(confirm).getByText("The 214 members Okta added stay in acme. You manage them by hand from now on.")).toBeTruthy();
		expect(within(confirm).getByRole("button", { name: "Disconnect connection" })).toBeDisabled();
	});

	it("a lapsed plan keeps Revoke and Disconnect, and disables Issue with the plan's sentence", () => {
		const sheet = openSheet(okta(), boot({ scim: false }));
		expect(within(sheet).getByRole("button", { name: "Revoke ba_scim_credential_Hk29fPz0aLwe" })).toBeEnabled();
		expect(within(sheet).getByRole("button", { name: "Disconnect" })).toBeEnabled();
		expect(within(sheet).getByRole("button", { name: "Issue a new credential" })).toBeDisabled();
	});

	it("a member can read it, and every write is disabled", () => {
		const sheet = openSheet(okta(), boot({ canManage: false }));
		expect(within(sheet).getByRole("button", { name: "Revoke ba_scim_credential_Hk29fPz0aLwe" })).toBeDisabled();
		expect(within(sheet).getByRole("button", { name: "Disconnect" })).toBeDisabled();
	});
});

describe("the reads", () => {
	it("draws the heading over skeleton rows while they load, and a region error when they fail", async () => {
		let fail = false;
		h.handlers["scim.bootstrap"] = () => (fail ? Promise.reject(new Error("down")) : new Promise(() => {}));
		h.handlers["scim.connections"] = () => (fail ? Promise.reject(new Error("down")) : new Promise(() => {}));
		h.handlers["sso.providers"] = async () => [];
		const { unmount } = render(<ScimSection orgName="acme" />, { wrapper });
		expect(screen.getByText("SCIM provisioning")).toBeTruthy();
		expect(document.querySelector("[data-slot='scim-skeleton']")).not.toBeNull();
		unmount();
		fail = true;
		render(<ScimSection orgName="acme" />, { wrapper });
		expect(await screen.findByText("Couldn't load your SCIM connections")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});
});
