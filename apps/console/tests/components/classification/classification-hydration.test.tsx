// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Classification HYDRATES WITHOUT A MISMATCH in each of its main states: the taxonomy an
// editor sees, the same page read-only with the holders named and unnamed, and both blank slates (org
// settings design 2026-12-31).
//
// Everything the page draws comes from reads the route awaits on the server (`page.tsx`): the rail's
// first page, the edit decision, who can edit, and the opening dimension's per-kind breakdown. Nothing
// is read from a browser-only store, a clock or the time zone. This renders the REAL manager on the
// "server" from that dehydrated seed, then hydrates the HTML under a different clock and time zone,
// and asserts the two renders' markup is identical and React reported no recoverable (hydration) error.

import { dehydrate, HydrationBoundary, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/classification",
	useSearchParams: () => new URLSearchParams(),
}));
// On the client every read stays in flight, so what renders is exactly the route's dehydrated seed.
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	const pending = () => new Promise<never>(() => {});
	return {
		orpc: fakeOrpc({
			"classification.dimensionsPage": pending,
			"classification.canEdit": pending,
			"classification.editors": pending,
			"classification.dimensionBreakdown": pending,
		}).orpc,
	};
});
vi.mock("@/app/server/actions/classification/dimensions", () => ({
	createDimension: vi.fn(),
	createDimensionWithValues: vi.fn(),
	updateDimension: vi.fn(),
	deleteDimension: vi.fn(),
	reorderDimensions: vi.fn(),
	createValue: vi.fn(),
	updateValue: vi.fn(),
	deleteValue: vi.fn(),
	reorderValues: vi.fn(),
}));

import { ClassificationManager } from "@/components/classification/classification-manager";

/** The instant the server read the page — and rendered it. */
const READ_AT = Date.parse("2026-12-31T10:00:00.000Z");

/** A value of `dim` carried by `count` resources. */
function value(dim: string, slug: string, label: string, count: number) {
	return { id: `${dim}-${slug}`, dimension_id: dim, value: slug, label, color: null, enforcement: null, position: 0, assignmentCount: count };
}

/** The design's fixture: Data classification (single) and Cost center (several). */
const TAXONOMY = [
	{
		id: "data_classification",
		key: "data_classification",
		label: "Data classification",
		description: "Sensitivity tier for the data a resource stores or processes.",
		multi: false,
		position: 0,
		appliesTo: [],
		resourceCount: 7,
		values: [
			value("data_classification", "public", "Public", 0),
			value("data_classification", "internal", "Internal", 3),
			value("data_classification", "confidential", "Confidential", 3),
			value("data_classification", "restricted", "Restricted", 1),
		],
	},
	{
		id: "cost_center",
		key: "cost_center",
		label: "Cost center",
		description: null,
		multi: true,
		position: 1,
		appliesTo: ["project", "project_environment"],
		resourceCount: 5,
		values: [value("cost_center", "payments", "Payments", 3), value("cost_center", "platform", "Platform", 2)],
	},
];

/** One state: the rail's rows, the edit decision, who can edit, and a string only that state draws. */
interface State {
	rows: typeof TAXONOMY;
	canEdit: boolean;
	editors: PermissionHolders | null;
	marker: string;
}

const STATES: Array<[string, State]> = [
	["editor", { rows: TAXONOMY, canEdit: true, editors: null, marker: "7 resources: 4 environments, 3 projects" }],
	[
		"read-only, holders named",
		{ rows: TAXONOMY, canEdit: false, editors: { names: ["Dana Okoye", "Rafael Costa"], more: 0 }, marker: "Dana Okoye and Rafael Costa can change it." },
	],
	[
		"read-only, nobody named",
		{ rows: TAXONOMY, canEdit: false, editors: { names: [], more: 0 }, marker: "which your role doesn&#x27;t include." },
	],
	["blank, editor", { rows: [], canEdit: true, editors: null, marker: "Start your taxonomy" }],
	["blank, viewer", { rows: [], canEdit: false, editors: { names: ["Dana Okoye"], more: 0 }, marker: "No classification yet" }],
];

/** The route's seed, as `page.tsx` builds it: each read prefetched, then dehydrated. */
function dehydratedSeed(s: State) {
	const server = new QueryClient();
	server.setQueryData([["classification", "dimensionsPage"], { input: {}, type: "infinite" }], {
		pages: [{ rows: s.rows, nextCursor: null, facets: null, universeEmpty: s.rows.length === 0 }],
		pageParams: [null],
	});
	server.setQueryData([["classification", "canEdit"], { input: undefined, type: "query" }], s.canEdit);
	server.setQueryData([["classification", "editors"], { input: undefined, type: "query" }], s.editors);
	if (s.rows[0]) {
		server.setQueryData([["classification", "dimensionBreakdown"], { input: { dimensionId: s.rows[0].id }, type: "query" }], [
			{ resource_kind: "project_environment", count: 4 },
			{ resource_kind: "project", count: 3 },
		]);
	}
	return dehydrate(server);
}

/** The manager under a FRESH client cache, hydrated from the route's dehydrated state. */
function tree(state: ReturnType<typeof dehydratedSeed>): ReactNode {
	const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
	return (
		<QueryClientProvider client={qc}>
			<HydrationBoundary state={state}>
				<ClassificationManager />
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

describe("Settings · Classification renders the same markup on the server and the hydrating client", () => {
	it.each(STATES)("%s: the server's HTML hydrates with no mismatch", (_name, s) => {
		const state = dehydratedSeed(s);
		vi.setSystemTime(READ_AT);
		process.env.TZ = "UTC";
		const serverHtml = renderToString(tree(state));
		expect(serverHtml).toContain(s.marker);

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
	});
});
