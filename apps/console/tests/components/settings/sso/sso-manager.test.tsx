// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › Single Sign-On › Identity providers, as the signed-off design draws it (org settings
// design 2026-12-31, Δ1): one bounded table — Provider, Protocol, Email domain, Status — with a row
// menu for a viewer who manages providers, Verify domain on a pending row, the stored details in the
// provider modal (read-only for anyone else), Connect provider in the section heading or, with no
// provider, in the empty state with its link to the CLI docs. The remove confirmation names the provider, asks
// for its name, and blocks removing the last verified provider while single sign-on is enforced.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SsoBootstrap, SsoProviderRow } from "@/app/server/actions/sso";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/sso",
	useSearchParams: () => new URLSearchParams(window.location.search),
}));
const rpc = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler>, calls: [] as FakeCall[] }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	rpc.handlers["sso.bootstrap"] = () => new Promise(() => {});
	return { orpc: fakeOrpc(rpc.handlers, rpc.calls).orpc };
});
const providers = vi.hoisted((): { rows: SsoProviderRow[] | undefined; failed: boolean } => ({ rows: [], failed: false }));
vi.mock("@/lib/query/use-sso-query", () => ({
	useSsoProvidersQuery: () => ({
		data: providers.rows,
		isFetching: false,
		isPlaceholderData: false,
		isPending: providers.rows === undefined && !providers.failed,
		isLoading: providers.rows === undefined && !providers.failed,
		isError: providers.failed,
		error: providers.failed ? new Error("down") : null,
		refetch: vi.fn(),
	}),
	ssoReadKeys: () => [],
}));
vi.mock("@/app/server/actions/sso", () => ({
	deleteSsoProvider: vi.fn(async () => ({ ok: true, data: { id: "" } })),
	requestSsoDomainVerification: vi.fn(),
	testSsoProvider: vi.fn(),
	verifySsoDomain: vi.fn(),
}));
// The three modals the table opens are tested on their own; here, which one opens, for which row.
const opened = vi.hoisted(() => ({
	editor: null as null | { open: boolean; provider: SsoProviderRow | null; canManage: boolean },
	verify: null as SsoProviderRow | null,
	test: null as SsoProviderRow | null,
}));
vi.mock("@/components/settings/sso/provider-dialog", () => ({
	ProviderDialog: (props: { open: boolean; provider: SsoProviderRow | null; canManage: boolean }) => {
		opened.editor = { open: props.open, provider: props.provider, canManage: props.canManage };
		return null;
	},
}));
vi.mock("@/components/settings/sso/verify-domain-dialog", () => ({
	VerifyDomainDialog: (props: { provider: SsoProviderRow | null }) => {
		opened.verify = props.provider;
		return null;
	},
}));
vi.mock("@/components/settings/sso/test-connection-dialog", () => ({
	TestConnectionDialog: (props: { provider: SsoProviderRow | null }) => {
		opened.test = props.provider;
		return null;
	},
}));

import { SsoManager } from "@/components/settings/sso/sso-manager";
import { useSsoVerifyTarget } from "@/components/settings/sso/verify-target";
import { LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE } from "@/lib/validations/sso-enforcement";

/** One provider: SAML unless said otherwise, verified unless said otherwise. */
function provider(id: string, providerId: string, over: Partial<SsoProviderRow> = {}): SsoProviderRow {
	return {
		id,
		providerId,
		domain: `${providerId}.example`,
		issuer: `https://${providerId}.example`,
		type: "saml",
		domainVerified: true,
		ssoUrl: null,
		certFingerprint: null,
		clientId: null,
		idpEntityId: null,
		cert: null,
		linkedAccounts: 0,
		...over,
	};
}

/** The bootstrap the route hands the page. */
function bootstrap(canManage: boolean): SsoBootstrap {
	return {
		sso: true,
		canManage,
		orgId: "org-acme",
		slug: "acme",
		origin: "https://console.example",
		orgName: "Acme Cloud",
		viewerIsOwner: canManage,
		owners: null,
		managers: null,
	};
}

/** The section under a fresh query client. */
function renderPage(canManage: boolean) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return render(<SsoManager bootstrap={bootstrap(canManage)} />, { wrapper });
}

/** The Enforcement section's read, as the removal dialog asks it (#8650). */
function enforcement(enforced: boolean, verifiedProviders: number) {
	return async () => ({ enforced, verifiedProviders, verifiedDomains: ["okta.example"], wouldLockOut: null });
}

/** Opens `name`'s row menu and picks `item`. */
async function fromMenu(user: ReturnType<typeof userEvent.setup>, name: string, item: string) {
	await user.click(within(screen.getByRole("table")).getByRole("button", { name: `Actions for ${name}` }));
	await user.click(await screen.findByRole("menuitem", { name: item }));
}

beforeEach(() => {
	providers.rows = [provider("p1", "okta"), provider("p2", "entra", { type: "oidc", domainVerified: false })];
	providers.failed = false;
	opened.editor = null;
	opened.verify = null;
	opened.test = null;
	rpc.handlers["ssoEnforcement.state"] = enforcement(false, 1);
	useSsoVerifyTarget.setState({ id: null });
});

describe("the provider table (Δ1)", () => {
	it("draws one row per provider: the id in mono, the protocol as people say it, the domain, one status word", () => {
		renderPage(true);
		const table = screen.getByRole("table");
		const headers = within(table).getAllByRole("columnheader").map((h) => h.textContent);
		expect(headers.slice(0, 4)).toEqual(["Provider", "Protocol", "Email domain", "Status"]);
		const [okta, entra] = within(table).getAllByRole("row").slice(1);
		expect(okta).toHaveTextContent("okta");
		expect(okta).toHaveTextContent("SAML");
		expect(okta).toHaveTextContent("okta.example");
		expect(okta).toHaveTextContent("Connected");
		expect(entra).toHaveTextContent("OIDC");
		expect(entra).toHaveTextContent("Pending domain");
		// No filter bar, no search, no paging: the list is bounded at 20.
		expect(screen.queryByRole("searchbox")).toBeNull();
		expect(screen.queryByPlaceholderText(/search/i)).toBeNull();
	});

	it("puts Connect provider in the section heading for a manager, once", () => {
		renderPage(true);
		const heading = screen.getByRole("heading", { level: 2, name: "Identity providers" });
		expect(heading).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: /connect provider/i })).toHaveLength(1);
	});

	it("offers Verify domain on a pending row only, and it opens that provider's modal", async () => {
		renderPage(true);
		const user = userEvent.setup();
		expect(screen.queryByRole("button", { name: "Verify domain for okta" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Verify domain for entra" }));
		expect(opened.verify?.providerId).toBe("entra");
	});

	it("the row menu holds Test connection, Edit provider and, after a rule, Remove provider in the destructive style", async () => {
		renderPage(true);
		const user = userEvent.setup();
		await user.click(within(screen.getByRole("table")).getByRole("button", { name: "Actions for okta" }));
		const items = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
		expect(items).toEqual(["Test connection", "Edit provider", "Remove provider"]);
		expect(screen.getByRole("menuitem", { name: "Remove provider" })).toHaveAttribute("data-variant", "destructive");
		expect(screen.getByRole("separator")).toBeInTheDocument();
	});

	it("Edit provider opens the provider modal for that row, editable", async () => {
		renderPage(true);
		await fromMenu(userEvent.setup(), "okta", "Edit provider");
		await waitFor(() => expect(opened.editor?.open).toBe(true));
		expect(opened.editor?.provider?.providerId).toBe("okta");
		expect(opened.editor?.canManage).toBe(true);
	});

	it("Test connection opens its result modal for that row", async () => {
		renderPage(true);
		await fromMenu(userEvent.setup(), "okta", "Test connection");
		await waitFor(() => expect(opened.test?.providerId).toBe("okta"));
	});

	it("a viewer without Manage members gets no menu, no Verify and no Connect; a row opens the modal read-only", async () => {
		renderPage(false);
		expect(screen.queryByRole("button", { name: /actions for/i })).toBeNull();
		expect(screen.queryByRole("button", { name: /verify domain/i })).toBeNull();
		expect(screen.queryByRole("button", { name: /connect provider/i })).toBeNull();
		// No disabled control explains itself in a tooltip: the page's notice names who can.
		expect(document.querySelector("button[disabled]")).toBeNull();
		const [okta] = within(screen.getByRole("table")).getAllByRole("row").slice(1);
		await userEvent.setup().click(okta);
		await waitFor(() => expect(opened.editor?.open).toBe(true));
		expect(opened.editor?.provider?.providerId).toBe("okta");
		expect(opened.editor?.canManage).toBe(false);
	});

	it("opens Verify domain when Enforcement asks for a pending provider", async () => {
		renderPage(true);
		act(() => useSsoVerifyTarget.getState().request("p2"));
		await waitFor(() => expect(opened.verify?.providerId).toBe("entra"));
	});
});

describe("empty and failed", () => {
	it("with no provider, the empty state carries Connect provider and the CLI line, and the heading carries nothing", () => {
		providers.rows = [];
		renderPage(true);
		expect(screen.getByText("No identity provider connected")).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: /connect provider/i })).toHaveLength(1);
		// The terminal form is a docs link: a console page does not quote a command (#10094).
		expect(screen.getByRole("link", { name: /register a provider from a terminal/i })).toHaveAttribute(
			"href",
			"/docs/reference/cli/access#alethia-sso-create",
		);
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("a viewer's empty state has neither the button nor the CLI line", () => {
		providers.rows = [];
		renderPage(false);
		expect(screen.getByText("No identity provider connected")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /connect provider/i })).toBeNull();
		expect(screen.queryByRole("link", { name: /register a provider from a terminal/i })).toBeNull();
	});

	it("a failed read is its region error with a retry, never an empty list (B4)", () => {
		providers.rows = undefined;
		providers.failed = true;
		renderPage(true);
		expect(screen.getByText("Couldn't load identity providers")).toBeInTheDocument();
		expect(screen.queryByText("No identity provider connected")).toBeNull();
	});
});

describe("removing a provider", () => {
	it("the confirmation names the provider (E-21)", async () => {
		renderPage(true);
		await fromMenu(userEvent.setup(), "okta", "Remove provider");
		const dialog = await screen.findByRole("alertdialog");
		expect(within(dialog).getByText("Remove identity provider “okta”?")).toBeInTheDocument();
	});

	it("blocks removing the last verified provider while single sign-on is enforced, and points at Enforcement (#8650)", async () => {
		rpc.handlers["ssoEnforcement.state"] = enforcement(true, 1);
		renderPage(true);
		const user = userEvent.setup();
		await fromMenu(user, "okta", "Remove provider");
		const dialog = await screen.findByRole("alertdialog");
		expect(await within(dialog).findByText("Can't remove it yet")).toBeInTheDocument();
		expect(within(dialog).getByText(LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE)).toBeInTheDocument();
		expect(within(dialog).getByRole("button", { name: "Remove provider" })).toBeDisabled();
		await user.click(within(dialog).getByRole("button", { name: "Go to Enforcement" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
	});

	it("does not block removal while another verified provider remains; the name is typed first (#10094)", async () => {
		rpc.handlers["ssoEnforcement.state"] = enforcement(true, 2);
		renderPage(true);
		const user = userEvent.setup();
		await fromMenu(user, "okta", "Remove provider");
		const dialog = await screen.findByRole("alertdialog");
		await waitFor(() => expect(within(dialog).getByRole("textbox")).toBeEnabled());
		expect(within(dialog).getByRole("button", { name: "Remove provider" })).toBeDisabled();
		await user.type(within(dialog).getByRole("textbox"), "okta");
		await waitFor(() => expect(within(dialog).getByRole("button", { name: "Remove provider" })).toBeEnabled());
		expect(within(dialog).queryByText("Can't remove it yet")).toBeNull();
	});
});
