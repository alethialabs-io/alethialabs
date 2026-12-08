// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8042: SP-initiated SSO (`/sso/<slug>`) resumes a pending MCP connection. The sign-in form passes
// the OAuth provider's signed query as `?oauth_query=`; the route puts it in the sign-in body, as
// `oauthProviderClient()` does for email and social sign-in, so the provider's hooks verify it and
// continue the authorization. The sign-in's callbackURL is the authorize request itself, for a SAML
// response that the hook cannot continue. A refused signature comes back as `connection_expired`.

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";

/** The console's configured public origin (BETTER_AUTH_URL / NEXT_PUBLIC_APP_URL). */
const PUBLIC_ORIGIN = vi.hoisted(() => "https://console.example");
/** What `req.url` carries behind the Cloudflare Tunnel: the standalone server's bind address. */
const BIND_ORIGIN = "http://0.0.0.0:3000";

const h = vi.hoisted(() => {
	const org: { id: string }[] = [{ id: "o1" }];
	return { handler: vi.fn(), org, providers: [{ providerId: "okta", domain: "acme.dev" }] };
});

/** A query-builder stand-in: `.where()` answers `value` when awaited, and from `.limit()`. */
function rows<T>(value: T[]) {
	const where = () => Object.assign(Promise.resolve(value), { limit: () => Promise.resolve(value) });
	return { from: () => ({ where }) };
}

vi.mock("@/lib/auth", () => ({ auth: { handler: h.handler } }));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: PUBLIC_ORIGIN }) }));
vi.mock("@/lib/db", () => {
	let call = 0;
	return {
		getServiceDb: () => {
			call = 0;
			return {
				select: () => {
					call += 1;
					return call === 1 ? rows(h.org) : rows(h.providers);
				},
			};
		},
	};
});

import { GET } from "@/app/(public)/sso/[slug]/route";

/** The signed query a sign-in page carries (placeholder values). */
const OAUTH_QUERY =
	"response_type=code&client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s&prompt=login" +
	"&exp=4102444800&ba_iat=1&ba_param=client_id&ba_param=exp&ba_param=prompt&ba_param=redirect_uri" +
	"&ba_param=response_type&ba_param=state&sig=abc";

/** Calls the route for slug `acme` with `search`, on `origin` (the bind address by default). */
function call(search: string, origin = BIND_ORIGIN) {
	const req = new NextRequest(`${origin}/sso/acme${search}`);
	return GET(req, { params: Promise.resolve({ slug: "acme" }) });
}

/** The JSON body the route sent to the sign-in endpoint. */
async function signInBody(): Promise<Record<string, unknown>> {
	const [request] = h.handler.mock.calls[0];
	if (!(request instanceof Request)) throw new Error("auth.handler was not given a Request");
	expect(new URL(request.url).pathname).toBe("/api/auth/sign-in/sso");
	return z.record(z.string(), z.unknown()).parse(await request.json());
}

/** The `sso_error` a redirect to the login page carries, resolved as the browser would. */
function ssoError(res: Response): string | null {
	return new URL(String(res.headers.get("location")), PUBLIC_ORIGIN).searchParams.get("sso_error");
}

beforeEach(() => {
	h.org.splice(0, h.org.length, { id: "o1" });
	h.providers.splice(0, h.providers.length, { providerId: "okta", domain: "acme.dev" });
	h.handler.mockReset();
	h.handler.mockResolvedValue(Response.json({ url: "https://idp.example.com/authorize?x=1", redirect: true }));
});

describe("/sso/<slug> on an OAuth resume", () => {
	it("puts the signed query in the sign-in body and lands on the authorize request after sign-in", async () => {
		const res = await call(`?oauth_query=${encodeURIComponent(OAUTH_QUERY)}`);
		expect(res.headers.get("location")).toBe("https://idp.example.com/authorize?x=1");
		const body = await signInBody();
		expect(body.oauth_query).toBe(OAUTH_QUERY);
		expect(body.providerId).toBe("okta");
		const callback = new URL(String(body.callbackURL), "https://c.test");
		expect(callback.pathname).toBe("/api/auth/oauth2/authorize");
		expect(callback.searchParams.get("client_id")).toBe("c1");
		expect(callback.searchParams.has("sig")).toBe(false);
		expect(callback.searchParams.has("prompt")).toBe(false);
	});

	it("answers connection_expired when the provider refuses the signature", async () => {
		h.handler.mockResolvedValue(Response.json({ error: "invalid_signature" }, { status: 400 }));
		const res = await call(`?oauth_query=${encodeURIComponent(OAUTH_QUERY)}`);
		expect(ssoError(res)).toBe("connection_expired");
	});

	it("keeps any other refusal as sso_unavailable", async () => {
		h.handler.mockResolvedValue(Response.json({ message: "domain not verified" }, { status: 400 }));
		const res = await call(`?oauth_query=${encodeURIComponent(OAUTH_QUERY)}`);
		expect(ssoError(res)).toBe("sso_unavailable");
	});
});

describe("/sso/<slug> on an ordinary sign-in", () => {
	it("sends no oauth_query and keeps the form's next", async () => {
		await call(`?next=${encodeURIComponent("/acme/~/jobs")}`);
		const body = await signInBody();
		expect("oauth_query" in body).toBe(false);
		expect(body.callbackURL).toBe("/acme/~/jobs");
	});
});

// #8785: behind the Cloudflare Tunnel the standalone server's `req.url` is its bind address, and every
// failure redirect pointed the browser at `http://0.0.0.0:3000/login?sso_error=…`. The request here
// arrives on that address; nothing the route answers or sends may carry it.
describe("/sso/<slug> behind the tunnel (request URL on the bind address)", () => {
	/** The Location the route answered, which must name no host at all. */
	function location(res: Response): string {
		const value = res.headers.get("location");
		if (value === null) throw new Error("no Location header");
		expect(value).not.toContain("0.0.0.0");
		return value;
	}

	it("an unknown org lands on this console's login page, not the bind address", async () => {
		h.org.splice(0);
		const res = await call("");
		expect(res.status).toBe(307);
		expect(location(res)).toBe("/login?sso_error=unknown_org");
		expect(new URL(location(res), PUBLIC_ORIGIN).origin).toBe(PUBLIC_ORIGIN);
		expect(h.handler).not.toHaveBeenCalled();
	});

	it("an org with no provider does too", async () => {
		h.providers.splice(0);
		expect(location(await call(""))).toBe("/login?sso_error=no_provider");
	});

	it("a refused sign-in does too", async () => {
		h.handler.mockResolvedValue(Response.json({ message: "domain not verified" }, { status: 400 }));
		expect(location(await call(""))).toBe("/login?sso_error=sso_unavailable");
	});

	it("an unreadable sign-in answer does too", async () => {
		h.handler.mockResolvedValue(Response.json({ nope: true }));
		expect(location(await call(""))).toBe("/login?sso_error=sign_in_unavailable");
	});

	it("a thrown sign-in does too", async () => {
		h.handler.mockRejectedValue(new Error("boom"));
		expect(location(await call(""))).toBe("/login?sso_error=sso_unavailable");
	});

	it("the internal sign-in request is made on the configured origin, and success goes to the IdP", async () => {
		const res = await call("");
		expect(res.headers.get("location")).toBe("https://idp.example.com/authorize?x=1");
		const [request] = h.handler.mock.calls[0];
		if (!(request instanceof Request)) throw new Error("auth.handler was not given a Request");
		expect(new URL(request.url).origin).toBe(PUBLIC_ORIGIN);
	});

	it("hands the sign-in's cookies to the browser with the redirect to the IdP (#9008)", async () => {
		const headers = new Headers({ "content-type": "application/json" });
		headers.append("set-cookie", "better-auth.state=abc; Path=/; HttpOnly; SameSite=Lax");
		headers.append("set-cookie", "better-auth.oauth_ctx=def; Path=/; HttpOnly");
		h.handler.mockResolvedValue(new Response(JSON.stringify({ url: "https://idp.example.com/authorize?x=1", redirect: true }), { headers }));
		const res = await call("");
		expect(res.headers.get("location")).toBe("https://idp.example.com/authorize?x=1");
		expect(res.headers.getSetCookie()).toEqual([
			"better-auth.state=abc; Path=/; HttpOnly; SameSite=Lax",
			"better-auth.oauth_ctx=def; Path=/; HttpOnly",
		]);
	});
});
