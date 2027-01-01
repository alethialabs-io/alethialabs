// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › Single Sign-On HYDRATES WITHOUT A MISMATCH, in a browser far from the server's time zone
// (org settings design 2026-12-31).
//
// Before this design three sections read the organization's NAME from the workspace store, which is
// empty during the server render: the server wrote "acme" (the slug) and a browser whose workspace had
// loaded wrote "Acme Cloud", so the page changed under the reader as it hydrated. And Enforcement
// wrote "Turned on by … on <date>" in the RENDERER's time zone, so an enforcement switched on late in
// the UTC day read one date on the server and the next in Auckland. The name now comes from the SSO
// bootstrap the route reads, and dates are written in UTC.
//
// This renders the page's sections on the "server" from the route's dehydrated seed, renders them again
// under another clock and time zone, then hydrates the server's HTML there, and asserts the markup is
// identical and React reported no recoverable (hydration) error.

import { dehydrate, HydrationBoundary, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SsoBootstrap, SsoProviderRow } from "@/app/server/actions/sso";
import type { SignInPolicyBootstrap } from "@/lib/rpc/procedures/sign-in-policy";
import type { SsoEnforcementState } from "@/lib/rpc/procedures/sso-enforcement";

vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/sso",
	useSearchParams: () => new URLSearchParams(),
}));
// On the client every read stays in flight, so what renders is exactly the route's dehydrated seed.
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	const never = () => new Promise(() => {});
	return {
		orpc: fakeOrpc({
			"sso.bootstrap": never,
			"sso.providers": never,
			"ssoEnforcement.state": never,
			"signInPolicy.policy": never,
		}).orpc,
	};
});
vi.mock("@/app/server/actions/sso", () => ({
	deleteSsoProvider: vi.fn(),
	requestSsoDomainVerification: vi.fn(),
	testSsoProvider: vi.fn(),
	verifySsoDomain: vi.fn(),
	registerSsoProvider: vi.fn(),
	updateSsoProvider: vi.fn(),
	readSamlIdpMetadata: vi.fn(),
	describeSamlCertificate: vi.fn(),
}));
vi.mock("@/app/server/actions/sso-enforcement", () => ({ setSsoEnforcement: vi.fn() }));
vi.mock("@/app/server/actions/sign-in-policy", () => ({ updateSignInPolicy: vi.fn() }));
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({ TalkToSalesSheet: () => null }));
vi.mock("@/components/shell/lazy-dialogs", () => ({ LazyAccountSettingsDialog: () => null }));

import { SignInRequirementsSection } from "@/components/settings/sign-in-policy/sign-in-requirements-section";
import { EnforcementSection } from "@/components/settings/sso-policy/enforcement-section";
import { SsoAccessNotice } from "@/components/settings/sso/sso-access-notice";
import { SsoManager } from "@/components/settings/sso/sso-manager";

/** The instant the server read the page — and rendered it. */
const READ_AT = Date.parse("2026-12-31T23:10:00.000Z");

/** The route's bootstrap for a viewer: an owner, an admin, or a member. */
function bootstrap(viewer: "owner" | "admin" | "member"): SsoBootstrap {
	return {
		sso: true,
		canManage: viewer !== "member",
		orgId: "org-acme",
		slug: "acme",
		origin: "https://console.example",
		orgName: "Acme Cloud",
		viewerIsOwner: viewer === "owner",
		owners: viewer === "owner" ? null : { names: ["Dana Okoye"], more: 0 },
		managers: viewer === "member" ? { names: ["Dana Okoye", "Rafael Costa"], more: 0 } : null,
	};
}

/** One provider. */
function provider(providerId: string, domainVerified: boolean): SsoProviderRow {
	return {
		id: `row-${providerId}`,
		providerId,
		domain: `${providerId}.example`,
		issuer: `https://${providerId}.example`,
		type: "saml",
		domainVerified,
		ssoUrl: null,
		certFingerprint: null,
		clientId: null,
		idpEntityId: null,
		cert: null,
		linkedAccounts: 0,
	};
}

/** Enforcement, switched on by Dana at 22:30 UTC on 31 Dec — already 1 Jan in Auckland. */
function enforcement(viewer: "owner" | "admin" | "member"): SsoEnforcementState {
	return {
		entitled: true,
		enforced: true,
		readOnly: false,
		canManage: viewer === "owner",
		ownerEmailCodeBypass: true,
		verifiedProviders: 1,
		verifiedDomains: ["okta.example"],
		updatedAt: new Date("2026-12-31T22:30:00.000Z"),
		updatedBy: { name: "Dana Okoye", email: "dana@acme.example" },
		wouldLockOut: viewer === "member" ? null : { count: 0, byReason: { outside_verified_domains: 0, no_sso_identity: 0 }, members: [] },
	};
}

/** The sign-in policy read for a viewer. */
function policy(viewer: "owner" | "admin" | "member"): SignInPolicyBootstrap {
	return {
		organizationId: "org-acme",
		policy: {
			requireSecondFactor: true,
			secondFactorPhishingResistantOnly: false,
			requireIdpMfaClaim: false,
			sessionMaxAgeMinutes: null,
			sessionIdleMinutes: null,
		},
		entitlements: { requireSecondFactor: true, sessionPolicy: true },
		canEdit: viewer === "owner",
		wouldStepUp: viewer === "owner" ? { count: 0, members: [] } : null,
		instanceSessionMaxAgeMinutes: 10080,
	};
}

/** The route's seed, as `page.tsx` builds it: each read prefetched, then dehydrated. */
function dehydratedSeed(viewer: "owner" | "admin" | "member") {
	const server = new QueryClient();
	server.setQueryData([["sso", "bootstrap"], { input: undefined, type: "query" }], bootstrap(viewer));
	server.setQueryData([["sso", "providers"], { input: {}, type: "query" }], [provider("okta", true), provider("entra", false)]);
	server.setQueryData([["ssoEnforcement", "state"], { input: undefined, type: "query" }], enforcement(viewer));
	server.setQueryData([["signInPolicy", "policy"], { input: undefined, type: "query" }], policy(viewer));
	return dehydrate(server);
}

/** The page's sections under a FRESH client cache, hydrated from the route's dehydrated state. */
function tree(viewer: "owner" | "admin" | "member", state: ReturnType<typeof dehydratedSeed>): ReactNode {
	const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
	const boot = bootstrap(viewer);
	return (
		<QueryClientProvider client={qc}>
			<HydrationBoundary state={state}>
				<SsoAccessNotice bootstrap={boot} ownerScope="both" manageScope="all" />
				<SignInRequirementsSection orgName={boot.orgName} orgSlug={boot.slug} />
				<SsoManager bootstrap={boot} />
				<EnforcementSection orgName={boot.orgName} orgSlug={boot.slug} />
			</HydrationBoundary>
		</QueryClientProvider>
	);
}

/** Each viewer, and strings only that viewer's page draws. */
const STATES: Array<["owner" | "admin" | "member", string[]]> = [
	["owner", ["Turned on by Dana Okoye on 31 Dec 2026.", "Acme Cloud", "Connect provider"]],
	["admin", ["Sign-in requirements and enforcement are owner-only.", "Dana Okoye can change them."]],
	[
		"member",
		[
			"You can see these settings but not change them.",
			"which Dana Okoye and Rafael Costa have.",
			"You sign in to Acme Cloud through okta.",
		],
	],
];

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

describe("Settings › Single Sign-On renders the same markup on the server and the hydrating client", () => {
	it.each(STATES)("%s: the server's HTML hydrates with no mismatch", (viewer, markers) => {
		const state = dehydratedSeed(viewer);
		vi.setSystemTime(READ_AT);
		process.env.TZ = "UTC";
		const serverHtml = renderToString(tree(viewer, state));
		for (const marker of markers) expect(serverHtml).toContain(marker);
		expect(serverHtml).not.toContain("acme through");

		// A browser far from UTC, a minute and a half later — already 1 Jan there.
		vi.setSystemTime(READ_AT + 90_000);
		process.env.TZ = "Pacific/Auckland";
		expect(renderToString(tree(viewer, state))).toBe(serverHtml);

		const host = document.createElement("div");
		container = host;
		host.innerHTML = serverHtml;
		document.body.appendChild(host);
		const recoverable: unknown[] = [];
		act(() => {
			root = hydrateRoot(host, tree(viewer, state), {
				onRecoverableError: (error) => recoverable.push(error),
			});
		});
		expect(recoverable.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([]);
		for (const marker of markers) expect(host.textContent).toContain(marker);
	});
});
