// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8817 — `/{org}/~/new` prefetches what the create form's first paint reads, and NEVER what a scan
// found. The import screen reads one proposal for every added repository (`proposals.fromScans`),
// whose first read runs a model inference per repository and meters it; the screen asks it once every
// scan has finished. The route used to also prefetch the old single-scan read (`projects.scanProposal`)
// for a finished `?scan=` link — an inference nothing on the screen reads.
//
// The route is called as a plain async function; its Suspense child (the form step, an async server
// component) is called with its own props and the `HydrationBoundary` state read off what it returns.
// The read router is faked at `serverOrpc()`, so every read the route issues is in `h.calls`.

import { type DehydratedState, QueryClient } from "@tanstack/react-query";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	client: undefined as unknown,
}));
vi.mock("@/lib/rpc/server", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	const { orpc } = fakeOrpc(h.handlers, h.calls);
	return { serverOrpc: () => orpc };
});
vi.mock("@/lib/query/client", () => ({ getQueryClient: () => h.client }));
vi.mock("@/components/create-project/create-project-screen", () => ({ CreateProjectScreen: () => null }));
vi.mock("@/components/create-project/create-project-skeletons", () => ({ CreateProjectFormSkeleton: () => null }));
vi.mock("@/components/create-project/create-project.wizard", () => ({
	isCreateSource: (v: string) => ["standard", "blank", "import", "byo-helm", "byo-iac"].includes(v),
}));
vi.mock("@/lib/addons/byo-iac-flag", () => ({ isByoIacEnabled: () => false }));
vi.mock("@/lib/addons/byo-flag", () => ({ isByoHelmEnabled: () => false }));
vi.mock("@/lib/cloud-providers/availability", () => ({ offeredClouds: () => ["aws"] }));
vi.mock("@/lib/connectors/cloud-connect-setup", () => ({
	computePlatformConfigured: () => ({}),
	getCloudConnectSetup: async () => ({ integrations: [], canManage: true, extraSetup: {} }),
}));
vi.mock("@/lib/connectors/git-providers", () => ({ gitProviderAvailability: () => ({}) }));
// No "chose Pro on an old onboarding page" note: the route renders its form.
vi.mock("@/lib/projects/create-gate", () => ({ readCreateGate: async () => ({ kind: "ok" }) }));
vi.mock("@/lib/authz/guard", () => ({ currentActor: async () => ({ userId: "u1", orgId: "org-1" }) }));
vi.mock("@/lib/scanner/scan-limits", () => ({ readScanAllowance: async () => null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import NewProjectPage from "@/app/(private)/[org]/~/new/page";

const SCAN_A = "11111111-1111-4111-8111-111111111111";
const SCAN_B = "22222222-2222-4222-8222-222222222222";

const params = Promise.resolve({ org: "acme" });

/** Runs the route and its form step, as a request would; returns the state the step hands down. */
async function render(searchParams: { scan?: string | string[]; source?: string }): Promise<DehydratedState> {
	const page = await NewProjectPage({ params, searchParams: Promise.resolve(searchParams) });
	if (!isValidElement<{ children: ReactNode }>(page)) throw new Error("the route returned no element");
	const suspense = page.props.children;
	if (!isValidElement<{ children: ReactNode }>(suspense)) throw new Error("no Suspense boundary");
	const step = suspense.props.children;
	if (!isValidElement(step) || typeof step.type !== "function") throw new Error("no form step");
	const boundary: unknown = await Reflect.apply(step.type, undefined, [step.props]);
	if (!isValidElement<{ state: DehydratedState }>(boundary)) throw new Error("the form step returned no element");
	return boundary.props.state;
}

/** Every handed-down key, as `path → input` (an oRPC key is `[path, { input, type }]`). */
function handedDown(state: DehydratedState): Array<[string, unknown]> {
	return state.queries.map((q) => {
		const [path, opts] = q.queryKey;
		if (!Array.isArray(path) || typeof opts !== "object" || opts === null || !("input" in opts)) {
			throw new Error(`not an oRPC key: ${JSON.stringify(q.queryKey)}`);
		}
		return [path.join("."), opts.input];
	});
}

/** The procedures the route READ, in any order. */
function readPaths(): string[] {
	return h.calls.map((c) => c.path).sort();
}

beforeEach(() => {
	h.calls.length = 0;
	for (const k of Object.keys(h.handlers)) delete h.handlers[k];
	h.client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	h.handlers["projects.linkedGitProviders"] = async () => [];
	h.handlers["workspace.projects"] = async () => [];
	h.handlers["projects.scanStatus"] = async () => ({ status: "SCANNED" });
	// Answered, so a regression shows up as a CALL the assertions name rather than a thrown read.
	h.handlers["projects.scanProposal"] = async () => ({ state: "ready" });
	h.handlers["proposals.fromScans"] = async () => ({ state: "ready" });
});

describe("/{org}/~/new — the route's prefetch list", () => {
	it("a finished `?scan=` link prefetches its status and NO proposal (no inference before the user acts)", async () => {
		const keys = handedDown(await render({ scan: SCAN_A }));
		expect(keys).toEqual(
			expect.arrayContaining([
				["projects.linkedGitProviders", undefined],
				["workspace.projects", undefined],
				["projects.scanStatus", { jobId: SCAN_A }],
			]),
		);
		expect(keys).toHaveLength(3);
		expect(readPaths()).toEqual(["projects.linkedGitProviders", "projects.scanStatus", "workspace.projects"]);
	});

	it("a link with several scans prefetches each one's status once, and still no proposal", async () => {
		await render({ scan: [SCAN_A, SCAN_B, SCAN_A] });
		const statuses = h.calls.filter((c) => c.path === "projects.scanStatus").map((c) => c.input);
		expect(statuses).toEqual([{ jobId: SCAN_A }, { jobId: SCAN_B }]);
		expect(readPaths().filter((p) => p.includes("roposal"))).toEqual([]);
	});

	it("a `?scan=` value that cannot be a job id reads no scan at all", async () => {
		await render({ scan: "not-a-job" });
		expect(readPaths()).toEqual(["projects.linkedGitProviders", "workspace.projects"]);
	});

	it("without a scan it prefetches only the git accounts and the org's projects", async () => {
		const keys = handedDown(await render({ source: "blank" }));
		expect(keys.map(([path]) => path).sort()).toEqual(["projects.linkedGitProviders", "workspace.projects"]);
	});
});
