// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · General (organization) HYDRATES WITHOUT A MISMATCH in each of its main states
// (settings General freeze, 2026-12-31).
//
// Everything that decides this page's layout comes from a read the route awaits on the server and
// dehydrates — the org's settings, the exception limit (a form or a value), the member list (whether
// Leave is open to an owner) — and from the workspace context the org layout hydrates (who the caller
// is: the form, or values and one sentence). Nothing is formatted from the renderer's clock or
// timezone. So the server's HTML and the hydrating browser's first render must be the same markup,
// whatever that browser's timezone and clock are.
//
// This renders the REAL page on the "server" under one clock and timezone, from the route's seed,
// then hydrates that HTML under a different clock and timezone, and asserts that the markup is
// identical and that React reported no recoverable (hydration) error. One case per state the design
// draws as a page: the owner's form, a viewer's read-only page, an admin a custom role lets change the
// limit, and the personal workspace.

import {
	dehydrate,
	HydrationBoundary,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/server/actions/org-settings", () => ({
	saveOrgGeneral: vi.fn(),
	deleteOrganization: vi.fn(),
}));
vi.mock("@/app/server/actions/exception-policy", () => ({
	setExceptionPolicyAction: vi.fn(),
}));

import type { MemberRow } from "@/app/server/actions/members";
import { OrgGeneral } from "@/components/settings/general/org-general";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { orpc } from "@/lib/rpc/client";
import type { ExceptionPolicyRead } from "@/lib/rpc/procedures/evidence";
import type { OrgGeneralRead } from "@/lib/rpc/procedures/settings";
import type { WorkspaceContext } from "@/lib/rpc/procedures/workspace";
import { ACME } from "../../support/general-settings";

/** One `members.list` row. */
function member(id: string, role: string): MemberRow {
	return {
		id,
		userId: `u-${id}`,
		name: id,
		username: null,
		email: `${id}@acme.test`,
		image: null,
		role,
		joinedAt: "2026-01-01T00:00:00.000Z",
		teams: [],
		status: "active",
		lastActiveAt: "2026-12-30T23:59:00.000Z",
	};
}

/** What the route and the org layout put in the cache for one state. */
interface Seed {
	read: OrgGeneralRead;
	role: string;
	policy: ExceptionPolicyRead;
	members: MemberRow[];
}

const POLICY: ExceptionPolicyRead = { maxHours: 72, capHours: 72, updatedAt: "2026-12-30T23:30:00.000Z", canManage: true };

const STATES: Array<[string, Seed, string]> = [
	[
		"the owner's form",
		{ read: { scope: "organization", settings: { ...ACME, description: "Payments and data." } }, role: "owner", policy: POLICY, members: [member("me", "owner")] },
		"Save changes",
	],
	[
		"a viewer's read-only page",
		{ read: { scope: "organization", settings: ACME }, role: "viewer", policy: { ...POLICY, canManage: false }, members: [] },
		"You can see these settings but not change them.",
	],
	[
		"an admin who may change the limit",
		{ read: { scope: "organization", settings: ACME }, role: "admin", policy: POLICY, members: [] },
		"You can see the profile but not change it.",
	],
	[
		"the personal workspace",
		{ read: { scope: "personal" }, role: "owner", policy: POLICY, members: [] },
		"No organization settings here",
	],
];

/** The route's seed, as `page.tsx` and the org layout build it: prefetched, then dehydrated. */
function dehydratedSeed(seed: Seed) {
	const server = new QueryClient();
	const context: WorkspaceContext = {
		activeOrgId: "org-1",
		organizations: [{ id: "org-1", name: "Acme", slug: "acme", logo: null, role: seed.role, plan: "pro", status: "active" }],
		entitlements: COMMUNITY_ENTITLEMENTS,
		isHosted: true,
	};
	server.setQueryData(orpc.workspace.context.queryKey(), context);
	server.setQueryData(orpc.settings.org.queryKey(), seed.read);
	server.setQueryData(orpc.evidence.exceptionPolicy.queryKey(), seed.policy);
	server.setQueryData(orpc.members.list.queryKey({ input: undefined }), seed.members);
	return dehydrate(server);
}

/** The page under a FRESH client cache, hydrated from the route's dehydrated state. */
function tree(state: ReturnType<typeof dehydratedSeed>): ReactNode {
	const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
	return (
		<QueryClientProvider client={qc}>
			<HydrationBoundary state={state}>
				<OrgGeneral />
			</HydrationBoundary>
		</QueryClientProvider>
	);
}

/** The instant the server rendered the page. */
const SERVER_AT = Date.parse("2026-12-31T00:00:10.000Z");
const ORIGINAL_TZ = process.env.TZ;
const ORIGINAL_APP_URL = process.env.NEXT_PUBLIC_APP_URL;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	process.env.NEXT_PUBLIC_APP_URL = "https://alethialabs.io";
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
	vi.useRealTimers();
	process.env.TZ = ORIGINAL_TZ;
	process.env.NEXT_PUBLIC_APP_URL = ORIGINAL_APP_URL;
});

describe("Settings · General renders the same markup on the server and the hydrating client", () => {
	it.each(STATES)("%s: the server's HTML equals the client's first render", (_name, seed, marker) => {
		const state = dehydratedSeed(seed);
		vi.setSystemTime(SERVER_AT);
		process.env.TZ = "UTC";
		const serverHtml = renderToString(tree(state));
		// The fixture is doing its job only if the server render is the state under test.
		expect(serverHtml).toContain(marker.replace(/'/g, "&#x27;"));

		// A browser in a timezone a day away, whose clock has crossed midnight UTC.
		vi.setSystemTime(SERVER_AT + 26 * 60 * 60 * 1000);
		process.env.TZ = "Pacific/Kiritimati";
		expect(renderToString(tree(state))).toBe(serverHtml);
	});

	it.each(STATES)("%s: hydrating the server's HTML reports no mismatch", (_name, seed, marker) => {
		const state = dehydratedSeed(seed);
		vi.setSystemTime(SERVER_AT);
		process.env.TZ = "UTC";
		const serverHtml = renderToString(tree(state));

		vi.setSystemTime(SERVER_AT + 26 * 60 * 60 * 1000);
		process.env.TZ = "America/Los_Angeles";
		container = document.createElement("div");
		container.innerHTML = serverHtml;
		document.body.appendChild(container);
		const recoverable: unknown[] = [];
		act(() => {
			root = hydrateRoot(container as HTMLDivElement, tree(state), {
				onRecoverableError: (error) => recoverable.push(error),
			});
		});

		expect(recoverable.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
		expect(container.textContent).toContain(marker);
	});
});
