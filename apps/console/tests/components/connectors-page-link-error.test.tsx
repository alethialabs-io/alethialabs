// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A git link that fails in the OAuth round trip comes back to the connectors board and SAYS so
// (2026-12-25: a failed Bitbucket link went to Better Auth's own error page, and the board kept
// showing "Not connected" with no word why). The board starts the link with an errorCallbackURL
// pointing at itself, and on return turns `?link_error=&error=` into a toast, then clears the URL.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";

const h = vi.hoisted(() => ({
	board: {} as Record<string, unknown>,
	params: "",
	replace: vi.fn(),
	linkSocial: vi.fn(),
	toastError: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: h.replace, push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/connectors",
	useSearchParams: () => new URLSearchParams(h.params),
	useParams: () => ({ org: "acme" }),
}));
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: vi.fn() } }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"workspace.projects": async () => [],
			"classification.canEdit": async () => false,
			"classification.assignments": async () => [],
			"classification.assignmentsForKind": async () => ({}),
			"classification.dimensions": async () => [],
		}).orpc,
	};
});
vi.mock("@/app/server/actions/classification/assignments", () => ({
	assignClassification: vi.fn(),
	unassignClassification: vi.fn(),
}));
vi.mock("@/app/server/actions/connectors", () => ({
	deleteConnectorCredential: vi.fn(),
	saveConnectorCredential: vi.fn(),
}));
vi.mock("@/app/server/actions/identities", () => ({
	deleteProviderToken: vi.fn(),
	disconnectCloudAccount: vi.fn(),
	renameCloudAccount: vi.fn(),
	verifyCloudAccount: vi.fn(),
	connectCloudAccount: vi.fn(),
	startCloudConnect: vi.fn(),
}));
vi.mock("@/lib/auth/client", () => ({ authClient: { linkSocial: h.linkSocial } }));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn(), captureException: vi.fn() }));
vi.mock("@/lib/query/use-connectors-query", () => ({ useConnectorsQuery: () => h.board }));

import { ConnectorsPage } from "@/components/connectors/connectors-page";

const bitbucket: ConnectorWithConnection = {
	id: "c-bitbucket",
	slug: "bitbucket",
	name: "Bitbucket",
	description: "Bitbucket repositories.",
	category: "git",
	auth_method: "oauth",
	organization: "Atlassian",
	icon_url: "/icons/bitbucket.png",
	docs_url: null,
	support_url: null,
	privacy_url: null,
	status: "active",
	sort_order: 0,
	created_at: null,
	updated_at: null,
	connected: false,
	connection_details: null,
	group: "source",
};

/** Settles the board on the Bitbucket connector, which this instance can link. */
function settle(): void {
	h.board = {
		isPending: false,
		isError: false,
		isRefetching: false,
		error: null,
		refetch: vi.fn(),
		data: {
			integrations: [bitbucket],
			view: { query: {}, rows: [bitbucket], facets: { groups: [], health: [], vendors: [] }, total: 1 },
			canManage: true,
			platformConfigured: { bitbucket: true },
			offeredClouds: [],
		},
	};
}

/** Renders the board under a fresh client. */
function renderBoard() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return render(<ConnectorsPage orgSlug="acme" />, { wrapper });
}

beforeEach(() => {
	h.params = "";
	h.replace.mockReset();
	h.linkSocial.mockReset();
	h.toastError.mockReset();
	settle();
});

describe("ConnectorsPage — a failed git link", () => {
	it("starts the link with an errorCallbackURL that returns to this board", async () => {
		h.linkSocial.mockResolvedValue({ error: null });
		const user = userEvent.setup();
		renderBoard();

		await user.click(await screen.findByRole("button", { name: /connect bitbucket/i }));

		const connectors = `${window.location.origin}/acme/~/connectors`;
		await waitFor(() =>
			expect(h.linkSocial).toHaveBeenCalledWith({
				provider: "bitbucket",
				callbackURL: connectors,
				errorCallbackURL: `${connectors}?link_error=bitbucket`,
			}),
		);
	});

	it("says why when the round trip came back with an error, then clears it from the URL", async () => {
		h.params = "view=table&link_error=bitbucket&error=unable_to_get_user_info&error_description=x";
		renderBoard();

		await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1));
		expect(h.toastError.mock.calls[0]?.[0]).toContain("Bitbucket did not return your account details");
		expect(h.replace).toHaveBeenCalledWith("/acme/~/connectors?view=table", { scroll: false });
	});

	it("says nothing on an ordinary visit", () => {
		h.params = "view=table";
		renderBoard();
		expect(h.toastError).not.toHaveBeenCalled();
	});
});
