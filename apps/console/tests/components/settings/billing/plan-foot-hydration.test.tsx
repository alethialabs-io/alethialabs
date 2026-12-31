// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The plan card's foot hydrates the server's HTML (org-settings design 2026-12-31, billing Δ2).
//
// The route awaits `billing.summary` and STREAMS `billing.salesOpen` (#7756): the server renders a
// Hobby card while the on-sale read is pending (a skeleton in the foot), and by the time the browser
// hydrates, the read has usually resolved. The release gate's resilience sweep caught the first build
// of Δ2 drawing "Start Pro" in the hydrating render over the server's skeleton — React #418, which
// throws the page's server HTML away. This renders the REAL panel on the "server" with the read
// pending, then hydrates that HTML with the answer already in the browser's cache.

import {
	dehydrate,
	HydrationBoundary,
	QueryClient,
	QueryClientProvider,
	type DehydratedState,
} from "@tanstack/react-query";
import { money } from "@repo/format";
import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/rpc/procedures/billing";

vi.mock("@/lib/rpc/client", async () => ({ orpc: (await import("../billing-rpc-fake")).fakeOrpc }));
vi.mock("@/app/server/actions/billing", () => ({
	cancelPlan: vi.fn(),
	resumePlan: vi.fn(),
	makeDefaultCard: vi.fn(),
	saveBackupCards: vi.fn(),
	removeCard: vi.fn(),
	startAddCard: vi.fn(),
	saveAiSpendLimits: vi.fn(),
	getLivePlanPrices: vi.fn(() => Promise.reject(new Error("offline"))),
}));
vi.mock("@/app/server/actions/checkout", () => ({
	cancelSubscriptionPlan: vi.fn(),
	resumeSubscriptionPlan: vi.fn(),
	openBillingPortal: vi.fn(),
}));
vi.mock("@/app/server/actions/enterprise", () => ({ sendContactSalesRequest: vi.fn() }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	useParams: () => ({ org: "acme" }),
	usePathname: () => "/acme/~/settings/billing",
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/server/actions/gifts", () => ({ issueGuestPassCode: vi.fn(), revokeGuestPassCode: vi.fn() }));
vi.mock("@/app/server/actions/guest-pass-email", () => ({ emailGuestPass: vi.fn() }));
vi.mock("@/lib/stores/use-workspace-store", () => ({
	useActiveOrgSlug: () => "acme",
	useWorkspaceStore: (select: (s: { fetchWorkspace: () => void }) => unknown) => select({ fetchWorkspace: vi.fn() }),
}));
vi.mock("@/components/org/upgrade-sheet-provider", () => ({ useUpgradeSheet: () => ({ openUpgrade: vi.fn() }) }));
vi.mock("@/components/org/create-org-sheet", () => ({ CreateOrgSheet: () => null }));
vi.mock("@/components/billing/upgrade-ai-sheet", () => ({ UpgradeAiSheet: () => null }));
vi.mock("@/components/billing/credit-pack-dialog", () => ({ CreditPackDialog: () => null }));
vi.mock("@/components/billing/stripe-elements", () => ({ StripeElementsProvider: () => null }));
vi.mock("@/components/billing/payment-form", () => ({ PaymentForm: () => null }));

import { BillingPanel } from "@/components/settings/billing/billing-panel";
import { fakeOrpc, resetReads } from "../billing-rpc-fake";

/** A Hobby org's summary, as the billing admin who can start Pro reads it. */
const HOBBY: BillingSummary = {
	hosted: true,
	hasOrg: true,
	plan: "community",
	status: "none",
	state: "none",
	currentPeriodEnd: null,
	canManage: false,
	canManageBilling: true,
	cancelAtPeriodEnd: false,
	seats: 1,
	memberCount: 1,
	unitAmount: money(0, "usd"),
	provider: "stripe",
	pastDueGraceEndsAt: null,
};

/** The route's state: the summary awaited, the on-sale read started with `void` and still pending. */
function serverState(): DehydratedState {
	const server = new QueryClient({
		defaultOptions: {
			dehydrate: { shouldDehydrateQuery: (q) => q.state.status === "pending" || q.state.status === "success" },
		},
	});
	server.setQueryData(fakeOrpc.billing.summary.queryKey(), HOBBY);
	void server.prefetchQuery({ queryKey: fakeOrpc.billing.salesOpen.queryKey(), queryFn: () => new Promise<never>(() => {}) });
	return dehydrate(server);
}

/** A client that never asks again on its own, so the only data is what the test puts there. */
function quietClient(): QueryClient {
	return new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
}

/** The panel under `client`, hydrated from the server's streamed `state`. */
function tree(state: DehydratedState, client: QueryClient): ReactNode {
	return (
		<QueryClientProvider client={client}>
			<HydrationBoundary state={state}>
				<BillingPanel />
			</HydrationBoundary>
		</QueryClientProvider>
	);
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
	resetReads();
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
});

describe("the plan card's foot hydrates the server's skeleton (billing Δ2)", () => {
	it("the on-sale read resolved before hydration: no #418, then Start Pro", async () => {
		const state = serverState();
		const serverHtml = renderToString(tree(state, quietClient()));
		// The fixture is doing its job only if the server drew the foot WITHOUT its answer.
		expect(serverHtml).toContain("Hobby");
		expect(serverHtml).not.toContain("Start Pro");

		const browser = quietClient();
		browser.setQueryData(fakeOrpc.billing.summary.queryKey(), HOBBY);
		browser.setQueryData(fakeOrpc.billing.salesOpen.queryKey(), { open: true, currency: "usd", currencyLocked: false });

		const host = document.createElement("div");
		container = host;
		host.innerHTML = serverHtml;
		document.body.appendChild(host);
		const recoverable: unknown[] = [];
		await act(async () => {
			root = hydrateRoot(host, tree(state, browser), {
				onRecoverableError: (error) => recoverable.push(error),
			});
		});

		expect(recoverable.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
		expect(host.textContent).toContain("Start Pro");
	});
});
