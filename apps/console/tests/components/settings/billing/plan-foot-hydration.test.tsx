// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Billing page hydrates the server's HTML in every plan state (org-settings design 2026-12-31).
//
// The route awaits what decides the page's shape — `billing.summary` and `billing.enterprise` (the
// org's name, whether its Enterprise standing draws its own card) — and STREAMS every other read
// (#7756): on the server they are pending, and by the time the browser hydrates they have usually
// resolved. Anything the panel draws from a streamed read in its hydrating render, or any date it
// formats in the viewer's own time zone, makes the browser's first render differ from the server's
// HTML: React #418, which throws the page's server HTML away (the release gate's console log caught
// it on every Billing load). This renders the REAL panel on the "server" in UTC with the streamed
// reads pending, then hydrates that HTML in a browser fourteen hours ahead (Pacific/Kiritimati) with
// every streamed read already answered — the worst case for both kinds of divergence — once per state:
// Hobby, a Pro trial, an active Pro, a canceling Pro, granted Enterprise and a read-only member.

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
import { RECENT_INVOICES_INPUT } from "@/components/settings/billing/invoices-filters";
import type { EnterpriseView } from "@/lib/rpc/procedures/billing";
import { fakeOrpc, resetReads } from "../billing-rpc-fake";

/** A billing admin's active, subscribed Pro; each state below overrides what makes it that state. */
const PRO: BillingSummary = {
	hosted: true,
	hasOrg: true,
	plan: "pro",
	status: "active",
	state: "active",
	// Late on the 31st in UTC: already 1 February fourteen hours east, so a date formatted in the
	// viewer's zone cannot hide.
	currentPeriodEnd: "2027-01-31T23:30:00.000Z",
	canManage: true,
	canManageBilling: true,
	cancelAtPeriodEnd: false,
	seats: 2,
	memberCount: 3,
	unitAmount: money(2000, "usd"),
	provider: "stripe",
	pastDueGraceEndsAt: null,
	subscribed: true,
	canRedeem: true,
	seatHolders: { names: ["Dana Okoye", "Rafael Costa"], total: 2 },
	failedCharge: null,
};

/** The Enterprise read with no standing of its own: the page's own plan card. */
const PLAIN_ENTERPRISE: EnterpriseView = {
	hosted: true,
	standing: { kind: "none" },
	canManageBilling: true,
	orgName: "Acme Cloud",
	requester: { email: "dana@acme.test", name: "Dana Okoye", emailVerified: true },
};

interface Case {
	name: string;
	summary: BillingSummary;
	enterprise: EnterpriseView;
	/** Text the hydrated page must show once the streamed reads are in. */
	shows: string;
}

const CASES: Case[] = [
	{
		name: "Hobby",
		summary: { ...PRO, plan: "community", status: "none", state: "none", currentPeriodEnd: null, canManage: false, subscribed: false, seats: 1, unitAmount: money(0, "usd"), seatHolders: { names: [], total: 0 } },
		enterprise: PLAIN_ENTERPRISE,
		shows: "Start Pro",
	},
	{
		name: "a Pro trial with no card",
		summary: { ...PRO, status: "trialing", state: "trialing", canManage: false },
		enterprise: PLAIN_ENTERPRISE,
		shows: "Add one before 31 Jan 2027 to keep Pro.",
	},
	{
		name: "an active Pro",
		summary: PRO,
		enterprise: PLAIN_ENTERPRISE,
		shows: "on 31 Jan 2027",
	},
	{
		name: "a canceling Pro",
		summary: { ...PRO, state: "canceling", cancelAtPeriodEnd: true },
		enterprise: PLAIN_ENTERPRISE,
		shows: "31 Jan 2027. Then Acme Cloud moves to Hobby.",
	},
	{
		name: "granted Enterprise",
		summary: { ...PRO, plan: "enterprise", currentPeriodEnd: null, subscribed: false, seats: null, unitAmount: null, canManage: false },
		enterprise: PLAIN_ENTERPRISE,
		shows: "Granted · no contract",
	},
	{
		name: "a read-only member",
		summary: { ...PRO, canManage: false, canManageBilling: false, canRedeem: false },
		enterprise: { ...PLAIN_ENTERPRISE, canManageBilling: false },
		shows: "Dana Okoye and Rafael Costa",
	},
];

/** The streamed reads' answers, as the browser holds them by the time it hydrates. */
function streamedAnswers(summary: BillingSummary): [readonly unknown[], unknown][] {
	const trialing = summary.state === "trialing";
	return [
		[fakeOrpc.billing.salesOpen.queryKey(), { open: true, currency: "usd", currencyLocked: false }],
		[
			fakeOrpc.billing.paymentMethods.queryKey(),
			trialing ? [] : [{ id: "pm_1", brand: "visa", last4: "4242", expMonth: 8, expYear: 2028, isDefault: true, backupRank: null }],
		],
		[fakeOrpc.billing.planHistory.queryKey(), [{ when: "2026-09-02T10:00:00.000Z", title: "Pro", detail: "Started", current: true }]],
		[
			fakeOrpc.billing.invoices.queryKey({ input: RECENT_INVOICES_INPUT }),
			{ rows: [], nextCursor: null, facets: null, universeEmpty: true },
		],
		[
			fakeOrpc.usage.ai.queryKey(),
			{
				enabled: true,
				tier: "ai_plus",
				sessionUsed: 40,
				sessionBudget: 200,
				sessionResetAt: null,
				weeklyUsed: 100,
				weeklyBudget: 1500,
				weeklyResetAt: "2027-02-01T00:00:00.000Z",
				purchasedBalance: 0,
				paidTiersEnabled: true,
				orgWeeklyCapCredits: null,
				perUserWeeklyCapCredits: null,
				canManageCaps: true,
			},
		],
	];
}

/** The route's state: summary and Enterprise awaited, every other read started with `void` and pending. */
function serverState(c: Case): DehydratedState {
	const server = new QueryClient({
		defaultOptions: {
			dehydrate: { shouldDehydrateQuery: (q) => q.state.status === "pending" || q.state.status === "success" },
		},
	});
	server.setQueryData(fakeOrpc.billing.summary.queryKey(), c.summary);
	server.setQueryData(fakeOrpc.billing.enterprise.queryKey(), c.enterprise);
	for (const [queryKey] of streamedAnswers(c.summary)) {
		void server.prefetchQuery({ queryKey, queryFn: () => new Promise<never>(() => {}) });
	}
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
const startTz = process.env.TZ;

beforeEach(() => {
	resetReads();
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
	process.env.TZ = startTz;
});

describe("the Billing page hydrates the server's HTML in every plan state", () => {
	it("the fixture's two zones disagree about the period's day (else the test proves nothing)", () => {
		process.env.TZ = "UTC";
		const utcDay = new Date(PRO.currentPeriodEnd ?? "").getDate();
		process.env.TZ = "Pacific/Kiritimati";
		expect(new Date(PRO.currentPeriodEnd ?? "").getDate()).not.toBe(utcDay);
	});

	it.each(CASES)("$name: no recoverable error, then the streamed facts", async (c) => {
		process.env.TZ = "UTC";
		const state = serverState(c);
		const serverHtml = renderToString(tree(state, quietClient()));
		// The fixture is doing its job only if the server drew the page WITHOUT the streamed answers.
		expect(serverHtml).not.toContain("Start Pro");
		expect(serverHtml).not.toContain("•••• 4242");

		process.env.TZ = "Pacific/Kiritimati";
		const browser = quietClient();
		browser.setQueryData(fakeOrpc.billing.summary.queryKey(), c.summary);
		browser.setQueryData(fakeOrpc.billing.enterprise.queryKey(), c.enterprise);
		for (const [queryKey, data] of streamedAnswers(c.summary)) browser.setQueryData(queryKey, data);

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
		expect(host.textContent).toContain(c.shows);
	});

	it("a read-only member is offered nothing she cannot do", async () => {
		const c = CASES[5];
		const state = serverState(c);
		const browser = quietClient();
		browser.setQueryData(fakeOrpc.billing.summary.queryKey(), c.summary);
		browser.setQueryData(fakeOrpc.billing.enterprise.queryKey(), c.enterprise);
		const host = document.createElement("div");
		container = host;
		host.innerHTML = renderToString(tree(state, quietClient()));
		document.body.appendChild(host);
		await act(async () => {
			root = hydrateRoot(host, tree(state, browser));
		});
		expect(host.textContent).not.toContain("Redeem a code");
		expect(host.textContent).not.toContain("SSO, custom roles and a contract");
		expect(host.textContent).not.toContain("Cancel plan");
	});
});
