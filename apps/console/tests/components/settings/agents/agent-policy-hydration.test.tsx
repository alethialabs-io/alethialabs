// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Agents HYDRATES WITHOUT A MISMATCH in each of its main states: on, off, Pro, Enterprise
// and read-only (org-settings design 2026-12-31).
//
// Before this design the page read two things per RENDERER rather than from the route's read: the
// org's name and the edition, both from the workspace store, which is `idle` on the server and
// settled in the browser. So the server drew "Let agents work in this organization" and no Enterprise
// answer, and a browser whose workspace had loaded drew "Let agents work in Acme Cloud" and the
// upsell. Both now come from `agents.policy`, which the route awaits on the server.
//
// This renders the REAL page on the "server" from the route's dehydrated seed, then hydrates that
// HTML under a different clock and timezone, and asserts the two renders' markup is identical and
// React reported no recoverable (hydration) error.

import { dehydrate, HydrationBoundary, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentPolicySettings } from "@/lib/agents/policy";
import type { AgentPolicyRead } from "@/lib/rpc/procedures/agents";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/acme/~/settings/agents",
	useSearchParams: () => new URLSearchParams(),
}));
// On the client the read stays in flight, so what renders is exactly the route's dehydrated seed.
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc({ "agents.policy": () => new Promise(() => {}) }).orpc };
});
vi.mock("@/app/server/actions/agents/policy", () => ({ updateAgentPolicy: vi.fn() }));
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesButton: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));

import { AgentPolicyPage } from "@/components/settings/agents/agent-policy-page";

/** The instant the server read the page — and rendered it. */
const READ_AT = Date.parse("2026-12-31T10:00:00.000Z");

/** The stored settings: Dana changed them two days before the read. */
function settings(extra: Partial<AgentPolicySettings> = {}): AgentPolicySettings {
	return {
		agentAccessEnabled: true,
		agentsMayNotApplyToProduction: true,
		approvalTtlMinutes: 60,
		requireDifferentApprover: false,
		allowedOauthClientIds: null,
		updatedBy: { id: "u-dana", name: "Dana Okoye" },
		updatedAt: new Date(READ_AT - 2 * 86_400_000).toISOString(),
		...extra,
	};
}

/** The read in each state, and a string only that state draws. */
const STATES: Array<[string, AgentPolicyRead, string]> = [
	[
		"on, Enterprise",
		{ settings: settings(), canManage: true, ttlPresets: [15, 30, 60, 240, 1440], orgName: "Acme Cloud", entitled: true, managers: null },
		"Every deploy and destroy waits for a person.",
	],
	[
		"off",
		{
			settings: settings({ agentAccessEnabled: false }),
			canManage: true,
			ttlPresets: [15, 30, 60, 240, 1440],
			orgName: "Acme Cloud",
			entitled: true,
			managers: null,
		},
		"Turn agent access on to change this.",
	],
	[
		"Pro",
		{ settings: settings(), canManage: true, ttlPresets: [15, 30, 60, 240, 1440], orgName: "Acme Cloud", entitled: false, managers: null },
		"Enterprise adds two controls",
	],
	[
		"Enterprise",
		{ settings: settings({ requireDifferentApprover: true }), canManage: true, ttlPresets: [15, 30, 60, 240, 1440], orgName: "Acme Cloud", entitled: true, managers: null },
		"Let agents work in Acme Cloud",
	],
	[
		"read-only",
		{
			settings: settings(),
			canManage: false,
			ttlPresets: [15, 30, 60, 240, 1440],
			orgName: "Acme Cloud",
			entitled: true,
			managers: { names: ["Dana Okoye"], more: 0 },
		},
		"which Dana Okoye has.",
	],
];

/** The route's seed, as `page.tsx` builds it: the policy read prefetched, then dehydrated. */
function dehydratedSeed(read: AgentPolicyRead) {
	const server = new QueryClient();
	server.setQueryData([["agents", "policy"], { input: undefined, type: "query" }], read);
	return dehydrate(server);
}

/** The page under a FRESH client cache, hydrated from the route's dehydrated state. */
function tree(state: ReturnType<typeof dehydratedSeed>): ReactNode {
	const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
	return (
		<QueryClientProvider client={qc}>
			<HydrationBoundary state={state}>
				<AgentPolicyPage />
			</HydrationBoundary>
		</QueryClientProvider>
	);
}

const ORIGINAL_TZ = process.env.TZ;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
	vi.useRealTimers();
	process.env.TZ = ORIGINAL_TZ;
});

describe("Settings · Agents renders the same markup on the server and the hydrating client", () => {
	it.each(STATES)("%s: the server's HTML hydrates with no mismatch", (_name, read, marker) => {
		const state = dehydratedSeed(read);
		vi.setSystemTime(READ_AT);
		process.env.TZ = "UTC";
		const serverHtml = renderToString(tree(state));
		expect(serverHtml).toContain(marker);

		// A browser far from UTC, a minute and a half later.
		vi.setSystemTime(READ_AT + 90_000);
		process.env.TZ = "Pacific/Auckland";
		expect(renderToString(tree(state))).toBe(serverHtml);

		const host = document.createElement("div");
		container = host;
		host.innerHTML = serverHtml;
		document.body.appendChild(host);
		const recoverable: unknown[] = [];
		act(() => {
			root = hydrateRoot(host, tree(state), {
				onRecoverableError: (error) => recoverable.push(error),
			});
		});
		expect(recoverable.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
		expect(host.textContent).toContain(marker);
	});
});
