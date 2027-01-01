// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6132 / F021: the SSO route decides its plan gate on the SERVER, as the runners (#6123), alerts
// (#6125) and teams (#6129) routes do. An org without `sso` gets the upsell as the whole body with
// no provider read prefetched, and the route's loading state draws that answer — never the
// toolbar, filter bar and provider panel the page will not render.
//
// #6129 part 2: the route reads over the read router in-process (`sso.bootstrap`, `sso.providers`),
// prefetches the provider list under the key the browser asks for, and renders a viewer the bootstrap
// refuses (`member:view`) as the no-access state — not as an error and not as an empty list (B4).
//
// Org settings design 2026-12-31: the provider list is one bounded table with no filters (Δ1), so a
// link's query prefetches nothing more; the loading state draws all five sections under their real
// headings (Δ5); a plan without SSO gets ONE upsell, in the page's own words (Δ4).

import { type DehydratedState, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	sso: false,
	refuse: false,
	fail: false,
	listed: [] as unknown[],
	enforcementReads: 0,
	scimReads: 0,
	scimConnections: [] as unknown[],
	groupMappingReads: 0,
	policyReads: 0,
	// Whether a sign-in policy gate is loaded. CI builds ee/dist, so the real lib/enterprise would
	// answer one there and none on a laptop without it; the suite decides instead (the no-gate mock).
	gate: false,
}));

vi.mock("@/lib/rpc/server", async () => {
	const { os, createRouterClient } = await import("@orpc/server");
	const { createTanstackQueryUtils } = await import("@orpc/tanstack-query");
	const { z } = await import("zod");
	const base = os.errors({ FORBIDDEN: { status: 403, message: "You don't have permission to see this." } });
	const router = {
		sso: {
			bootstrap: base.handler(async ({ errors }) => {
				if (h.refuse) throw errors.FORBIDDEN();
				if (h.fail) throw new Error("database unavailable");
				return {
					sso: h.sso,
					canManage: true,
					orgId: "o1",
					slug: "acme",
					origin: "https://c.test",
					orgName: "Acme Cloud",
					viewerIsOwner: true,
					owners: null,
					managers: null,
				};
			}),
			providers: base.input(z.record(z.string(), z.unknown())).handler(async ({ input }) => {
				h.listed.push(input);
				return [];
			}),
		},
		// The Enforcement section's read (EDN-E5-UI, #8650), prefetched with the provider list.
		ssoEnforcement: {
			state: base.handler(async () => {
				h.enforcementReads += 1;
				return { enforced: false };
			}),
		},
		// The SCIM section's reads (EDN-E7-UI, #8652), prefetched with them.
		scim: {
			bootstrap: base.handler(async () => {
				h.scimReads += 1;
				return { scim: true, available: true, canManage: true, endpoints: { baseUrl: "b", tokenUrl: "t" } };
			}),
			connections: base.handler(async () => h.scimConnections),
		},
		// The Group mapping section's reads (EDN-E6-UI, #8651), prefetched with it.
		ssoGroupMapping: {
			bootstrap: base.handler(async () => {
				h.groupMappingReads += 1;
				return { groupMapping: true, canManage: true, groupSource: "none", groupClaim: "groups", providers: [] };
			}),
			mappings: base.handler(async () => {
				h.groupMappingReads += 1;
				return [];
			}),
		},
		// The Sign-in requirements section's read (EDN-E9-UI, #8656), prefetched where a gate enforces it.
		signInPolicy: {
			policy: base.input(z.unknown()).handler(async () => {
				h.policyReads += 1;
				return { organizationId: "o1" };
			}),
		},
	};
	const utils = createTanstackQueryUtils(createRouterClient(router));
	return { serverOrpc: () => utils };
});
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	getSignInPolicyGate: () => (h.gate ? async () => ({ kind: "ok" }) : null),
}));
vi.mock("@/components/settings/sign-in-policy/sign-in-requirements-section", () => ({
	SignInRequirementsSection: () => <div data-sign-in-requirements />,
}));
vi.mock("@/lib/authz/guard", () => ({ currentActor: async () => ({ userId: "u1", orgId: "o1" }) }));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: () => ({ sso: h.sso }) }));
vi.mock("@/lib/query/client", () => ({ getQueryClient: () => new QueryClient() }));
vi.mock("@/components/settings/sso/sso-manager", () => ({ SsoManager: () => null }));
vi.mock("@/components/settings/sso-policy/enforcement-section", () => ({ EnforcementSection: () => null }));
vi.mock("@/components/settings/scim/scim-section", () => ({ ScimSection: () => null }));
vi.mock("@/components/settings/sso-group-mapping/group-mapping-section", () => ({ GroupMappingSection: () => null }));
vi.mock("@/components/settings/upgrade/feature-upsell", () => ({
	FeatureUpsell: ({ feature, title }: { feature: string; title?: string }) => (
		<div data-upsell={feature}>{title ?? "upsell"}</div>
	),
}));

import SsoLoading from "@/app/(private)/[org]/~/settings/sso/loading";
import SsoPage from "@/app/(private)/[org]/~/settings/sso/page";
import { SsoNoAccess } from "@/components/settings/sso/sso-no-access";
import { SsoReadFailed } from "@/components/settings/sso/sso-read-failed";
import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";

/** Renders the route for org `org` (default `acme`). */
function route(org = "acme"): Promise<ReactNode> {
	return SsoPage({ params: Promise.resolve({ org }) });
}

/** Every dehydrated query key the route handed the browser, JSON-encoded. */
function dehydratedKeys(node: ReactNode): string[] {
	if (!isValidElement<{ state?: DehydratedState }>(node) || node.props.state === undefined) {
		throw new Error("the route did not render a HydrationBoundary with a state");
	}
	return node.props.state.queries.map((q) => JSON.stringify(q.queryKey));
}

/** The browser's key for the provider list read with `input` (`orpc.sso.providers`). */
function providersKey(input: unknown): string {
	return JSON.stringify([["sso", "providers"], { input, type: "query" }]);
}

beforeEach(() => {
	h.listed = [];
	h.enforcementReads = 0;
	h.scimReads = 0;
	h.scimConnections = [];
	h.groupMappingReads = 0;
	h.policyReads = 0;
	h.gate = false;
	h.refuse = false;
	h.fail = false;
});

describe("the SSO route's plan gate (F021)", () => {
	it("renders the upsell, and prefetches no provider read, for an org without SSO", async () => {
		h.sso = false;
		const node = await route();
		expect(isValidElement(node) && node.type === FeatureUpsell).toBe(true);
		expect(isValidElement<{ feature: string }>(node) && node.props.feature).toBe("sso");
		// The page's one upsell, in its own words (Δ4): it says session limits come with it too.
		expect(isValidElement<{ title?: string }>(node) && node.props.title).toBe("Single sign-on comes with Enterprise");
		expect(h.listed).toEqual([]);
	});

	it("prefetches the provider list and hands it to the browser for an entitled org", async () => {
		h.sso = true;
		const node = await route();
		expect(isValidElement(node) && node.type === FeatureUpsell).toBe(false);
		expect(h.listed).toEqual([{}]);
		expect(dehydratedKeys(node)).toContain(providersKey({}));
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["sso", "bootstrap"], { type: "query" }]));
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["ssoEnforcement", "state"], { type: "query" }]));
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["ssoGroupMapping", "bootstrap"], { type: "query" }]));
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["ssoGroupMapping", "mappings"], { type: "query" }]));
	});

	it("puts Sign-in requirements above the SSO upsell on a plan without SSO, where a gate enforces it (#8656 Q1)", async () => {
		h.sso = false;
		h.gate = true;
		const node = await route();
		expect(isValidElement(node) && node.type === FeatureUpsell).toBe(false);
		expect(h.listed).toEqual([]);
		expect(h.policyReads).toBe(1);
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["signInPolicy", "policy"], { type: "query" }]));
		const { container } = render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
		const requirements = container.querySelector("[data-sign-in-requirements]");
		const upsell = container.querySelector("[data-upsell='sso']");
		expect(requirements).not.toBeNull();
		expect(upsell).not.toBeNull();
		if (requirements && upsell) {
			expect(requirements.compareDocumentPosition(upsell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		}
	});

	it("reads the sign-in policy with the providers for an entitled org, and never for the personal workspace", async () => {
		h.sso = true;
		h.gate = true;
		const node = await route();
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["signInPolicy", "policy"], { type: "query" }]));
		h.policyReads = 0;
		await route("~");
		expect(h.policyReads).toBe(0);
	});

	it("reads no sign-in policy for the personal workspace, which has none (#8650)", async () => {
		h.sso = true;
		const node = await route("~");
		expect(h.enforcementReads).toBe(0);
		expect(h.groupMappingReads).toBe(0);
		expect(dehydratedKeys(node)).not.toContain(JSON.stringify([["ssoEnforcement", "state"], { type: "query" }]));
		// Nor any member to provision over SCIM (#8652).
		expect(h.scimReads).toBe(0);
	});

	it("prefetches the SCIM section's reads with the page's for an entitled org (#8652)", async () => {
		h.sso = true;
		const node = await route();
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["scim", "bootstrap"], { type: "query" }]));
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["scim", "connections"], { type: "query" }]));
	});

	it("keeps a lapsed org's SCIM connections reachable under the upsell (#8652 Q10)", async () => {
		h.sso = false;
		h.scimConnections = [{ connectionId: "ba_scim_connection_c1" }];
		const node = await route();
		// Not the bare upsell: the upsell AND the SCIM section, with its reads handed over.
		expect(isValidElement(node) && node.type === FeatureUpsell).toBe(false);
		expect(dehydratedKeys(node)).toContain(JSON.stringify([["scim", "connections"], { type: "query" }]));
		expect(h.listed).toEqual([]);
	});

	it("prefetches the one provider list, whatever the link carries: the table has no filters (Δ1)", async () => {
		h.sso = true;
		const node = await route();
		expect(h.listed).toEqual([{}]);
		expect(dehydratedKeys(node).filter((k) => k.startsWith('[["sso","providers"]'))).toEqual([providersKey({})]);
	});

	it("renders the no-access state, and prefetches nothing, for a viewer the bootstrap refuses", async () => {
		h.sso = true;
		h.refuse = true;
		const node = await route();
		expect(isValidElement(node) && node.type === SsoNoAccess).toBe(true);
		expect(h.listed).toEqual([]);
	});

	// R6 E-21: a FAILED bootstrap (not a refusal) is the page's own region error with a retry, as
	// every other people & access page renders a failed read — not a throw to the route boundary.
	it("renders its own read-failed state, and prefetches nothing, when the bootstrap fails", async () => {
		h.sso = true;
		h.fail = true;
		const node = await route();
		expect(isValidElement(node) && node.type === SsoReadFailed).toBe(true);
		expect(h.listed).toEqual([]);
	});

	// Δ5: the entitled skeleton draws every section under the heading the page will give it.
	it("loading draws all five sections under their real headings for an entitled org", () => {
		act(() => useWorkspaceStore.setState({ entitlements: { ...COMMUNITY_ENTITLEMENTS, sso: true } }));
		const { container } = render(<SsoLoading />);
		const root = container.querySelector('[data-slot="skeleton-root"]');
		const headings = [...(root?.querySelectorAll("h2") ?? [])].map((h) => h.textContent);
		expect(headings).toEqual([
			"Sign-in requirements",
			"Identity providers",
			"Enforcement",
			"Group mapping",
			"SCIM provisioning",
		]);
		expect(root?.querySelector('[data-slot="sso-scim-skeleton"]')).not.toBeNull();
		expect(root?.querySelector('[data-slot="sso-enforcement-skeleton"]')).not.toBeNull();
	});

	// The loading state is SYNCHRONOUS (CON-M4): it keys on the workspace store's plan, and while that
	// is not yet known it draws the entitled shape rather than wait for the actor.
	it("loading draws sign-in requirements and the upsell's box for an org known not to have SSO", () => {
		act(() => useWorkspaceStore.setState({ entitlements: { ...COMMUNITY_ENTITLEMENTS, sso: false } }));
		const { container } = render(<SsoLoading />);
		const headings = [...container.querySelectorAll("h2")].map((h) => h.textContent);
		expect(headings).toEqual(["Sign-in requirements", "Single sign-on"]);
		expect(container.querySelector('[data-slot="sso-upsell-skeleton"]')).not.toBeNull();
		expect(container.querySelector('[data-slot="sso-providers-skeleton"]')).toBeNull();
	});

	it.each([
		["an entitled org", true],
		["an org whose plan is not known yet", null],
	] as const)("loading draws the providers table for %s", (_label, sso) => {
		act(() =>
			useWorkspaceStore.setState({
				entitlements: sso === null ? null : { ...COMMUNITY_ENTITLEMENTS, sso },
			}),
		);
		const { container } = render(<SsoLoading />);
		expect(container.querySelector('[data-slot="sso-upsell-skeleton"]')).toBeNull();
		expect(container.querySelector('[data-slot="sso-providers-skeleton"]')).not.toBeNull();
	});
});
