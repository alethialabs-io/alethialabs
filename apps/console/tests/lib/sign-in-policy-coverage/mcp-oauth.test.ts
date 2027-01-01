// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// An MCP OAuth token is held to the sign-in policy of the org it acts in (EDN-S4c), on every request,
// about the session that APPROVED its authorization: the access token's `sid` claim, which the OAuth
// provider stamps from the browser session signed in at the authorization endpoint (where the consent
// and its grant were given). A token without one has no facts. A step-up is the 403
// `{ code: "sign_in_policy", step_up }`, before any server is built. The gate is a stub answering `sso`.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";

const h = vi.hoisted(() => ({
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	requireMcpAuth: vi.fn((_auth: unknown, handler: unknown) => handler),
	resolveMcpActor: vi.fn(),
	createMcpHandler: vi.fn(() => ({ fetch: async () => new Response("{}", { status: 200 }) })),
	sessionReads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@better-auth/mcp", () => ({ requireMcpAuth: h.requireMcpAuth }));
vi.mock("@/lib/auth", () => ({ auth: {}, mcpResourceUrl: "https://alethialabs.io/api/mcp" }));
vi.mock("@modelcontextprotocol/server", () => ({
	createMcpHandler: h.createMcpHandler,
	DEFAULT_MAX_REQUEST_BODY_SIZE: 1_000_000,
	readRequestBody: async () => ({ tooLarge: false, text: "{}" }),
}));
vi.mock("@/lib/ai/mcp/actor", () => ({ resolveMcpActor: h.resolveMcpActor }));
vi.mock("@/lib/ai/mcp/server", () => ({ buildMcpServer: vi.fn() }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: (_actor: unknown, fn: () => unknown) => fn(),
	getInjectedActor: () => null,
}));
vi.mock("@/lib/billing/ai-guard", () => ({ isAiSurfaceEnabled: async () => true }));
// Whether the org governs identity picks the default tool list; it is not a session read, so it is
// answered here rather than through the counted `getServiceDb` mock below.
vi.mock("@/lib/ai/mcp/domains/core/identity-governance", () => ({ governsIdentity: async () => false }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => {
						h.sessionReads += 1;
						return [
							{
								id: SESSION,
								userId: USER,
								createdAt: new Date("2026-12-01T09:00:00Z"),
								signInMethod: "email_otp",
								signInProvider: null,
								ssoProviderId: null,
								idpMfaAsserted: null,
								secondFactorVerifiedAt: null,
								secondFactorKind: null,
								lastActiveAt: null,
							},
						];
					},
				}),
			}),
		}),
	}),
}));

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

const CLAIMS = { sub: USER, scope: "openid read", azp: "client-1", sid: SESSION };

/** Posts to the route as the verified token `claims`, acting in `orgId`. */
async function post(claims: Record<string, unknown> = CLAIMS, orgId = ORG): Promise<Response> {
	h.resolveMcpActor.mockResolvedValue({ ok: true, actor: { userId: USER, orgId } });
	await import("@/app/api/mcp/route");
	const handler = h.requireMcpAuth.mock.calls[0]?.[1];
	if (typeof handler !== "function") throw new Error("the route handed requireMcpAuth no handler");
	const res: unknown = await handler(new Request("https://alethialabs.io/api/mcp", { method: "POST" }), claims);
	if (!(res instanceof Response)) throw new Error("the route answered no Response");
	return res;
}

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.createMcpHandler.mockClear();
	h.sessionReads = 0;
});

describe("an MCP OAuth token", () => {
	it("is refused with the 403 sign_in_policy body when the approving session must step up", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		const res = await post();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: expect.stringContaining(ASK_FOR_SSO.message),
			code: "sign_in_policy",
			step_up: "sso",
		});
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION, userId: USER }), ORG);
		expect(h.createMcpHandler).not.toHaveBeenCalled();
	});

	it("hands the gate no facts when the token names no approving session", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		const res = await post({ sub: USER, scope: "openid read", azp: "client-1" });
		expect(res.status).toBe(403);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ signInMethod: null, createdAt: new Date(0) }), ORG);
		expect(h.sessionReads).toBe(0);
	});

	it("is served when the gate answers ok", async () => {
		h.gate.mockResolvedValue({ kind: "ok" });
		h.enterprise = { signInPolicyGate: h.gate };
		expect((await post()).status).toBe(200);
	});

	it("asks nothing in the personal org", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		expect((await post(CLAIMS, USER)).status).toBe(200);
		expect(h.gate).not.toHaveBeenCalled();
	});

	it("asks nothing, and reads no session, in a build with no gate", async () => {
		expect((await post()).status).toBe(200);
		expect(h.sessionReads).toBe(0);
	});
});
