// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// EDN-E5-UI (#8650) — the SSO step-up screen's server half: the page and the start route read the
// person from the session and the organization from `org`, never through `currentActor()` (whose
// gate sent them here); only a verified provider is started; every failure comes back to the screen,
// never to /login; and an organization the person is not in says nothing about itself.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	session: null as { user: { id: string; email: string } } | null,
	viewer: null as { id: string; email: string; name: string; image: null; createdAt: Date } | null,
	read: vi.fn(),
	handler: vi.fn(),
	currentActor: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/rpc/procedures/sso-enforcement", () => ({ isActiveOrgOwner: vi.fn() }));
vi.mock("@/lib/auth", () => ({
	auth: { api: { getSession: async () => h.session }, handler: h.handler },
}));
vi.mock("@/lib/auth/owner", () => ({ getViewer: async () => h.viewer }));
vi.mock("@/lib/authz/guard", () => ({ currentActor: h.currentActor, authorizeInOrg: h.currentActor }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.example" }) }));
vi.mock("@/app/(public)/step-up/sso/step-up-sso-read", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/app/(public)/step-up/sso/step-up-sso-read")>();
	return { ...original, readStepUpSso: h.read };
});
// The page's client half is the component test's (tests/components/auth/step-up-sso.test.tsx).
vi.mock("@/components/providers/viewer-provider", () => ({ ViewerProvider: () => null }));
vi.mock("@/components/auth/auth-shell", () => ({ AuthShell: () => null }));
vi.mock("@/components/auth/step-up-sso", () => ({ StepUpSso: () => null }));
vi.mock("next/navigation", () => ({
	redirect: (to: string) => {
		throw new Error(`REDIRECT ${to}`);
	},
}));
vi.mock("@/lib/auth/step-up", () => ({
	STEP_UP_PATHS: { sso: "/step-up/sso" },
	stepUpHref: (_kind: string, org: string, next?: string | null) =>
		`/step-up/sso?${new URLSearchParams({ org, ...(next ? { next } : {}) }).toString()}`,
}));

import { NextRequest } from "next/server";
import { GET } from "@/app/(public)/step-up/sso/start/route";
import StepUpSsoPage from "@/app/(public)/step-up/sso/page";
import { providersForEmail } from "@/app/(public)/step-up/sso/step-up-sso-read";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const CONTEXT = {
	org: { id: ORG, name: "acme", slug: "acme" },
	owner: false,
	providers: [{ providerId: "okta", domains: ["acme.com"] }],
};

/** A start request for `query`. */
function start(query: Record<string, string>): Promise<Response> {
	return GET(new NextRequest(`https://console.example/step-up/sso/start?${new URLSearchParams(query).toString()}`));
}

/** `value[key]` when `value` is an object, else undefined. */
function prop(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** Where a response sends the browser, relative to the console. */
function location(res: Response): string {
	const to = res.headers.get("location") ?? "";
	return to.startsWith("https://console.example") ? to.slice("https://console.example".length) : to;
}

beforeEach(() => {
	h.session = { user: { id: "u-1", email: "bo@acme.com" } };
	h.viewer = { id: "u-1", email: "bo@acme.com", name: "Bo", image: null, createdAt: new Date(0) };
	h.read.mockReset();
	h.read.mockResolvedValue(CONTEXT);
	h.handler.mockReset();
	h.currentActor.mockReset();
});

describe("providersForEmail", () => {
	it("puts the provider whose domain is the address's first, keeping each group's order", () => {
		const providers = [
			{ providerId: "entra", domains: ["eu.acme.com"] },
			{ providerId: "okta", domains: ["acme.com", "acme.io"] },
			{ providerId: "ping", domains: ["other.com"] },
		];
		expect(providersForEmail(providers, "Bo@ACME.com").map((p) => p.providerId)).toEqual(["okta", "entra", "ping"]);
		expect(providersForEmail(providers, "no-at-sign").map((p) => p.providerId)).toEqual(["entra", "okta", "ping"]);
	});
});

describe("GET /step-up/sso/start", () => {
	it("starts SSO through the verified provider, back to `next`, with failures routed to the screen", async () => {
		h.handler.mockResolvedValue(Response.json({ url: "https://idp.example/sso?SAMLRequest=x" }));
		const res = await start({ org: ORG, provider: "okta", next: "/acme/projects/web" });
		expect(res.headers.get("location")).toBe("https://idp.example/sso?SAMLRequest=x");
		const request: Request = h.handler.mock.calls[0]?.[0];
		expect(request.url).toBe("https://console.example/api/auth/sign-in/sso");
		expect(await request.json()).toEqual({
			providerId: "okta",
			callbackURL: "/acme/projects/web",
			errorCallbackURL: `/step-up/sso?org=${ORG}&next=%2Facme%2Fprojects%2Fweb&provider=okta`,
		});
		expect(h.read).toHaveBeenCalledWith("u-1", "bo@acme.com", ORG);
		expect(h.currentActor).not.toHaveBeenCalled();
	});

	it("returns to the organization when there is no `next`, and drops a `next` that is not same-origin", async () => {
		h.handler.mockResolvedValue(Response.json({ url: "https://idp.example/sso" }));
		await start({ org: ORG, next: "https://evil.example/" });
		const request: Request = h.handler.mock.calls[0]?.[0];
		expect(await request.json()).toMatchObject({ providerId: "okta", callbackURL: "/acme" });
	});

	it("never starts a provider that is not one of the organization's verified ones", async () => {
		const res = await start({ org: ORG, provider: "unverified" });
		expect(h.handler).not.toHaveBeenCalled();
		expect(location(res)).toBe(`/step-up/sso?org=${ORG}&error=no_provider`);
	});

	it("sends an IdP failure back to the screen, never to /login", async () => {
		h.handler.mockResolvedValue(Response.json({ message: "IdP down" }, { status: 500 }));
		const res = await start({ org: ORG, next: "/acme" });
		expect(location(res)).toBe(`/step-up/sso?org=${ORG}&next=%2Facme&error=sso_unavailable&provider=okta`);
	});

	it("says nothing about an organization the person is not an active member of", async () => {
		h.read.mockResolvedValue(null);
		const res = await start({ org: ORG });
		expect(location(res)).toBe("/~");
		expect(h.handler).not.toHaveBeenCalled();
	});

	it("sends a signed-out request to sign in, coming back to the screen", async () => {
		h.session = null;
		const res = await start({ org: ORG, next: "/acme" });
		expect(location(res)).toBe(
			`/login?${new URLSearchParams({ next: `/step-up/sso?org=${ORG}&next=%2Facme` }).toString()}`,
		);
	});
});

describe("the /step-up/sso page", () => {
	it("signed out: sign in first, then come back here", async () => {
		h.viewer = null;
		await expect(StepUpSsoPage({ searchParams: Promise.resolve({ org: ORG, next: "/acme" }) })).rejects.toThrow(
			`REDIRECT /login?${new URLSearchParams({ next: `/step-up/sso?org=${ORG}&next=%2Facme` }).toString()}`,
		);
	});

	it("not a member of `org`: the personal workspace, which no policy gates", async () => {
		h.read.mockResolvedValue(null);
		await expect(StepUpSsoPage({ searchParams: Promise.resolve({ org: ORG }) })).rejects.toThrow("REDIRECT /~");
	});

	it("a member: renders the screen from the session and the org, never through currentActor()", async () => {
		const page = await StepUpSsoPage({ searchParams: Promise.resolve({ org: ORG, next: "/acme/x", error: "sso_unavailable", provider: "okta" }) });
		// ViewerProvider › AuthShell › StepUpSso, read off the element tree the page returns.
		const screenProps = prop(prop(prop(prop(prop(page, "props"), "children"), "props"), "children"), "props");
		expect(screenProps).toMatchObject({
			org: { id: ORG, name: "acme" },
			email: "bo@acme.com",
			owner: false,
			next: "/acme/x",
			fallback: "/acme",
			failed: { providerId: "okta" },
			personalHref: "/~",
		});
		expect(h.read).toHaveBeenCalledWith("u-1", "bo@acme.com", ORG);
		expect(h.currentActor).not.toHaveBeenCalled();
	});
});
