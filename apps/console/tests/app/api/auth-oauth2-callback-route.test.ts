// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// app/api/auth/oauth2/callback/[providerId]/route.ts: the registered GitLab/Bitbucket callback is
// handed to Better Auth's core `/api/auth/callback/<id>` in-process, query and cookies intact, after
// the same trusted client-IP check the catch-all applies. The real pipeline behind it is exercised in
// tests/lib/auth/generic-oauth-callback.pipeline.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handler: vi.fn<(request: Request) => Promise<Response>>(async () => new Response(null, { status: 302 })),
	trustedIpFailure: vi.fn<(request: Request) => Response | null>(() => null),
}));

vi.mock("@/lib/auth", () => ({ auth: { handler: mocks.handler } }));
vi.mock("@/lib/auth/trusted-ip", () => ({ trustedIpFailure: mocks.trustedIpFailure }));

import { GET, POST } from "@/app/api/auth/oauth2/callback/[providerId]/route";

/** The request the route handed to Better Auth. */
function forwarded(): Request {
	const request = mocks.handler.mock.calls[0]?.[0];
	if (!request) throw new Error("the route did not call the auth handler");
	return request;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.trustedIpFailure.mockReturnValue(null);
});

describe("the generic OAuth callback route", () => {
	it.each(["gitlab", "bitbucket"])("forwards %s to /api/auth/callback/<id> with the query and cookies", async (id) => {
		const res = await GET(
			new Request(`https://app.test/api/auth/oauth2/callback/${id}?code=a%2Bb&state=s1&iss=https%3A%2F%2Fx`, {
				headers: { cookie: "__Secure-better-auth.state=signed" },
			}),
		);
		expect(res.status).toBe(302);
		expect(forwarded().url).toBe(
			`https://app.test/api/auth/callback/${id}?code=a%2Bb&state=s1&iss=https%3A%2F%2Fx`,
		);
		expect(forwarded().method).toBe("GET");
		expect(forwarded().headers.get("cookie")).toBe("__Secure-better-auth.state=signed");
	});

	it("forwards a form_post with its body", async () => {
		await POST(
			new Request("https://app.test/api/auth/oauth2/callback/gitlab", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: "code=c&state=s",
			}),
		);
		expect(forwarded().url).toBe("https://app.test/api/auth/callback/gitlab");
		expect(await forwarded().text()).toBe("code=c&state=s");
	});

	it("answers 404 for a provider that is not a generic one, without calling Better Auth", async () => {
		const res = await GET(new Request("https://app.test/api/auth/oauth2/callback/github?code=c"));
		expect(res.status).toBe(404);
		expect(mocks.handler).not.toHaveBeenCalled();
	});

	it("returns the ingress refusal before Better Auth runs", async () => {
		mocks.trustedIpFailure.mockReturnValueOnce(Response.json({ error: "trusted_ip_unavailable" }, { status: 503 }));
		const res = await GET(new Request("https://app.test/api/auth/oauth2/callback/gitlab?code=c&state=s"));
		expect(res.status).toBe(503);
		expect(mocks.handler).not.toHaveBeenCalled();
	});
});
