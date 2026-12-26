// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6125 — the alerts route decides its gates on the server and paints the page with its data.
//
//   · F021: an org without alerting gets the upsell, a member without `view_alerts` the no-access
//     notice — and NEITHER is shown a hub skeleton first or has any read prefetched for it.
//   · RUBRIC B1: past the gates, every key the page asks for on first paint is prefetched in-process
//     through the read router — the settings, the PRISTINE rule and destination lists the routing map
//     draws, the routing map's live facts, and Open now's first page, pristine and for the link's
//     filters (#4980, the audit's F8) — under EXACTLY the keys the browser's hooks build, compared
//     with the hooks rather than with a literal. The old sections' delivery ledger is not read.
//   · Only this route's reads are serialized: the `[org]` layout shares the request's QueryClient.
//
// The route is called as a plain async function. Its `<Suspense>` child (the prefetching component)
// is an async function component, called the same way to read the `HydrationBoundary` it returns.

import { QueryClient, type DehydratedState } from "@tanstack/react-query";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	client: null as QueryClient | null,
	canView: true,
	alerting: true,
}));

vi.mock("@/lib/rpc/server", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { serverOrpc: () => fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc({}).orpc };
});
vi.mock("@/lib/query/client", () => ({
	getQueryClient: () => {
		if (!h.client) throw new Error("no client");
		return h.client;
	},
}));
vi.mock("@/lib/authz/guard", () => ({
	currentActor: vi.fn(async () => ({
		userId: "u1",
		orgId: "org-1",
		entitlements: { alerting: h.alerting, advancedAlerting: false },
	})),
}));
vi.mock("@/lib/authz", () => ({
	getPdp: () => ({ can: vi.fn(async () => ({ allowed: h.canView })) }),
}));
vi.mock("@/components/alerts/alerts-page", () => ({ AlertsPage: () => null }));
vi.mock("@/components/settings/upgrade/feature-upsell", () => ({
	FeatureUpsell: (props: { feature: string }) => props.feature,
}));

const { default: AlertsRoute } = await import("@/app/(private)/[org]/~/alerts/page");
const { AlertsSkeleton } = await import("@/components/alerts/alerts-skeleton");
const { FeatureUpsell } = await import("@/components/settings/upgrade/feature-upsell");
const { orpc } = await import("@/lib/rpc/client");

type SearchParams = Record<string, string | string[] | undefined>;

/** Answers each list with the query it was asked, so the dehydrated data names it. */
function answerEverything() {
	h.handlers = {
		"alerts.settings": async () => ({ alerting: true }),
		"alerts.policies": async (input) => ({ query: input, rows: [], total: 0 }),
		"alerts.channels": async (input) => ({ query: input, rows: [], total: 0 }),
		"alerts.routing": async () => ({ openBySignal: [], failing: [], noisyRuleIds: [] }),
		"alerts.ruleStats": async () => [],
		"alerts.open": async (input) => ({ query: input, rows: [], nextCursor: null, facets: null, universeEmpty: true }),
		"workspace.projects": async () => [],
	};
}

/** The browser's key for an alerts read, built the way the hooks build it. */
function clientKey(procedure: string, input?: unknown): string {
	const node: unknown = Reflect.get(Reflect.get(Object(orpc), "alerts"), procedure);
	const queryKey: unknown = Reflect.get(Object(node), "queryKey");
	if (typeof queryKey !== "function") throw new Error(`no ${procedure}`);
	return JSON.stringify(queryKey(input === undefined ? undefined : { input }));
}

/**
 * The browser's key for Open now, an INFINITE query — built the way `useKeysetList` builds it (the
 * cursor is the page param, so the key is the filter alone).
 */
function openKey(input: Record<string, unknown>): string {
	const node: unknown = Reflect.get(Reflect.get(Object(orpc), "alerts"), "open");
	const infiniteOptions: unknown = Reflect.get(Object(node), "infiniteOptions");
	if (typeof infiniteOptions !== "function") throw new Error("no open");
	const options: unknown = infiniteOptions({
		input: (cursor: string | null | undefined) => (cursor == null ? input : { ...input, cursor }),
		initialPageParam: null,
	});
	return JSON.stringify(Reflect.get(Object(options), "queryKey"));
}

/** The route's output for one link. */
function route(searchParams: SearchParams): Promise<ReactNode> {
	return AlertsRoute({ searchParams: Promise.resolve(searchParams) });
}

/** The hub's dehydrated state: the Suspense child, rendered, and its HydrationBoundary's `state`. */
async function dehydrated(node: ReactNode): Promise<DehydratedState> {
	if (!isValidElement<{ children: ReactElement; fallback: ReactNode }>(node)) throw new Error("not an element");
	const child = node.props.children;
	const render: unknown = child.type;
	if (typeof render !== "function") throw new Error("the Suspense child is not a component");
	const rendered: unknown = await render(child.props);
	if (!isValidElement<{ state?: DehydratedState }>(rendered) || rendered.props.state === undefined) {
		throw new Error("the hub did not render a HydrationBoundary with a state");
	}
	return rendered.props.state;
}

/** Every dehydrated key, JSON-encoded. */
function keysOf(state: DehydratedState): string[] {
	return state.queries.map((q) => JSON.stringify(q.queryKey));
}

beforeEach(() => {
	h.calls.length = 0;
	h.client = new QueryClient();
	h.canView = true;
	h.alerting = true;
	answerEverything();
});

describe("the gates are decided on the server (F021)", () => {
	it("a member without view_alerts gets the no-access notice, and nothing is read", async () => {
		h.canView = false;
		const node = await route({});
		// The console's one refused render (CON-SM4), naming what was asked for.
		const notice = JSON.stringify(node);
		expect(notice).toContain('"refusal":"forbidden"');
		expect(notice).toContain('"subject":"alerts"');
		expect(h.calls).toEqual([]);
	});

	it("an org without alerting gets the upsell — not a hub skeleton — and nothing is read", async () => {
		h.alerting = false;
		const node = await route({});
		expect(isValidElement(node) && node.type).toBe(FeatureUpsell);
		expect(h.calls).toEqual([]);
	});

	it("past both gates, the fallback is the hub's own skeleton", async () => {
		const node = await route({});
		expect(isValidElement<{ fallback: ReactNode }>(node) && isValidElement(node.props.fallback)).toBe(true);
		if (isValidElement<{ fallback: ReactElement }>(node)) expect(node.props.fallback.type).toBe(AlertsSkeleton);
	});
});

describe("the first paint carries the page's reads (B1)", () => {
	it("prefetches the settings, the pristine lists, the routing facts and Open now under the browser's keys", async () => {
		const keys = keysOf(await dehydrated(await route({})));
		expect(keys).toEqual(
			expect.arrayContaining([
				clientKey("settings"),
				clientKey("policies", {}),
				clientKey("channels", {}),
				clientKey("routing"),
				clientKey("ruleStats"),
				openKey({ view: "open" }),
			]),
		);
		// The old Activity section's ledger is gone, and so is its prefetch.
		expect(h.calls.map((c) => c.path)).not.toContain("alerts.deliveries");
	});

	it("a filtered link also prefetches the FILTERED Open now key the list settles on, with that answer", async () => {
		const state = await dehydrated(await route({ severity: "critical", search: "db" }));
		const at = (key: string) => state.queries.find((q) => JSON.stringify(q.queryKey) === key)?.state.data;
		expect(at(openKey({ view: "open", search: "db", severity: ["critical"] }))).toBeDefined();
		// And the pristine page beside it, for the hydration render.
		expect(keysOf(state)).toContain(openKey({ view: "open" }));
	});

	it("a stale link to an old section's filters prefetches only the pristine lists", async () => {
		await dehydrated(await route({ policyStatus: "off", channelType: "slack", activityStatus: "failed" }));
		const inputs = (path: string) => h.calls.filter((c) => c.path === path).map((c) => c.input);
		expect(inputs("alerts.policies")).toEqual([{}]);
		expect(inputs("alerts.channels")).toEqual([{}]);
	});

	it("serializes only this route's answered reads — not the layout's, not a failed one", async () => {
		// A shell read the [org] layout put in the shared request client.
		await h.client?.prefetchQuery({ queryKey: [["workspace", "projects"], { type: "query" }], queryFn: async () => [] });
		h.handlers["alerts.routing"] = async () => {
			throw new Error("boom");
		};
		const keys = keysOf(await dehydrated(await route({})));
		expect(keys.some((k) => k.includes("workspace"))).toBe(false);
		expect(keys).not.toContain(clientKey("routing"));
		expect(keys).toContain(clientKey("policies", {}));
	});
});
