// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The sign-in policy gate on the draft-claim heartbeat (EDN-S4d). Once `resolveTurnActor` has
// placed the caller in the org, the route asks `requestSignInPolicyDecision` about the request's
// session for that org, and answers a step-up with the 403 `{ code: "sign_in_policy", step_up, href }`
// before the claim is renewed. The gate is a stub answering `sso` (the real evaluators are EDN-E5 and
// EDN-E9); the personal org and a build with no gate read no session.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const OTHER_USER = "4d2b9e71-8c3f-4a6d-b5e0-1f7a3c9d2e84";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const CONV = "7b9d1f3a-5c7e-4a9b-8d1f-3a5c7e9b1d2f";
const TOKEN = "9d1f3a5c-7e9b-4d1f-8a5c-7e9b1d2f3a5c";

const h = vi.hoisted(() => ({
	/** What getEnterprise() answers: null is the community build. */
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	/** The session the request's cookie names, as the auth instance reads it from the request. */
	requestSession: null as null | { userId: string; sessionId: string },
	getSession: vi.fn(),
	touchClaim: vi.fn(),
	sessionReads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: async () => USER }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/authz/guard", () => ({
	resolveTurnActor: async (userId: string, orgId: string) => ({ credential: "session", userId, orgId }),
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => ({ ok: true, remaining: 19 }) }));
vi.mock("@/lib/elench/draft-claims", () => ({ touchClaim: h.touchClaim }));
vi.mock("@/lib/db", () => ({
	withActorScope: async (_actor: unknown, fn: (tx: unknown) => unknown) => fn({}),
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

import { POST } from "@/app/api/elench/drafts/heartbeat/route";

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

/** POSTs a heartbeat for `orgId`. */
const beat = (orgId: string) =>
	POST(
		new Request("https://x/api/elench/drafts/heartbeat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ orgId, conversationId: CONV, token: TOKEN }),
		}),
	);

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.requestSession = { userId: USER, sessionId: SESSION };
	h.getSession.mockReset().mockImplementation(async () =>
		h.requestSession ? { user: { id: h.requestSession.userId }, session: { id: h.requestSession.sessionId } } : null,
	);
	h.touchClaim.mockReset().mockResolvedValue({ outcome: "touched" });
	h.sessionReads = 0;
});

/** Installs a gate answering `sso` for every org. */
function gateAsksForSso(): void {
	h.gate.mockResolvedValue(ASK_FOR_SSO);
	h.enterprise = { signInPolicyGate: h.gate };
}

describe("POST /api/elench/drafts/heartbeat and the sign-in policy", () => {
	it("answers a step-up with the 403 sign_in_policy body, about the request's session, and renews nothing", async () => {
		gateAsksForSso();
		const res = await beat(ORG);
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: ASK_FOR_SSO.message,
			code: "sign_in_policy",
			step_up: "sso",
			href: `/step-up/sso?org=${ORG}`,
		});
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION, userId: USER }), ORG);
		expect(h.touchClaim).not.toHaveBeenCalled();
	});

	it("reads the session from the request it was handed", async () => {
		gateAsksForSso();
		await beat(ORG);
		const [arg] = h.getSession.mock.calls[0] ?? [];
		expect(arg).toMatchObject({ headers: expect.any(Headers) });
	});

	it("hands the gate no facts when the request's session belongs to someone else", async () => {
		gateAsksForSso();
		h.requestSession = { userId: OTHER_USER, sessionId: SESSION };
		const res = await beat(ORG);
		expect(res.status).toBe(403);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ signInMethod: null, createdAt: new Date(0) }), ORG);
		expect(h.sessionReads).toBe(0);
		expect(h.touchClaim).not.toHaveBeenCalled();
	});

	it("renews when the gate answers ok", async () => {
		h.gate.mockResolvedValue({ kind: "ok" });
		h.enterprise = { signInPolicyGate: h.gate };
		const res = await beat(ORG);
		expect(res.status).toBe(200);
		expect(h.touchClaim).toHaveBeenCalledTimes(1);
	});

	it("asks nothing for the personal org", async () => {
		gateAsksForSso();
		const res = await beat(USER);
		expect(res.status).toBe(200);
		expect(h.gate).not.toHaveBeenCalled();
		expect(h.getSession).not.toHaveBeenCalled();
		expect(h.touchClaim).toHaveBeenCalledTimes(1);
	});

	it("asks nothing, and reads no session, in a build with no gate", async () => {
		const res = await beat(ORG);
		expect(res.status).toBe(200);
		expect(h.getSession).not.toHaveBeenCalled();
		expect(h.sessionReads).toBe(0);
		expect(h.touchClaim).toHaveBeenCalledTimes(1);
	});
});
