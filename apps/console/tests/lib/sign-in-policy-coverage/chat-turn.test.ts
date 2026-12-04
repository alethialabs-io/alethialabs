// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// A chat turn is held to the sign-in policy of the org it runs and bills in (EDN-S4c): after the org
// gate (`resolveTurnActor`) and before the route's own check, any claim or any hold, the gate is
// asked about the request's own session. A step-up is the 403 `{ code: "sign_in_policy", step_up,
// href }`. The gate is a stub answering `sso`; the turn's claim (`reserveTurn`) is stood in, and is
// the witness that a turn got past the gate.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const THREAD = "7b9d1f3a-5c7e-4a9b-8d1f-3a5c7e9b1d2f";

const h = vi.hoisted(() => ({
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	getSession: vi.fn(),
	resolveTurnActor: vi.fn(),
	reserveTurn: vi.fn(),
	routeGate: vi.fn(),
	sessionReads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: async () => USER }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/config/ai", () => ({ isAiConfigured: () => true }));
vi.mock("@/lib/authz/guard", () => ({ resolveTurnActor: h.resolveTurnActor }));
vi.mock("@/lib/agent/turn-claims", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/agent/turn-claims")>()),
	reserveTurn: h.reserveTurn,
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => {
				// The thread's pin (no `.limit`): none. The session row: USER's, signed in with a code.
				const rows = [{ billingOrgId: null }];
				return {
					where: () =>
						Object.assign(Promise.resolve(rows), {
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
				};
			},
		}),
	}),
}));

import type { UIMessage } from "ai";
import { serveTurn, type TurnRouteSpec } from "@/lib/agent/turn-route";

/** The turn's one user message. */
const MESSAGES: UIMessage[] = [{ id: "t1", role: "user", parts: [{ type: "text", text: "hello" }] }];

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

/** A route that names no project, with the turn's one message and thread. */
const SPEC: TurnRouteSpec<null> = {
	aiDisabledMessage: "AI is not configured.",
	projectId: null,
	gate: async () => {
		h.routeGate();
		return { ok: true, projectId: null };
	},
	parseBody: () => ({ ok: true, value: { messages: MESSAGES, threadId: THREAD, route: null } }),
	prepare: async () => {
		throw new Error("not reached: the claim is stood in");
	},
};

/** A first turn addressed to `orgId`. */
function turnRequest(orgId: string): Request {
	return new Request("https://x/api/agent", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			messages: MESSAGES,
			threadId: THREAD,
			orgId,
			turn: { trigger: "submit-message", turnId: "t1", baseRevision: 0 },
		}),
	});
}

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.getSession.mockReset().mockResolvedValue({ user: { id: USER }, session: { id: SESSION } });
	h.resolveTurnActor.mockReset().mockImplementation(async (userId: string, orgId: string) => ({ userId, orgId }));
	// A refusal from the claim: the turn got past every check before it.
	h.reserveTurn.mockReset().mockResolvedValue({ outcome: "invalid", reason: "stood in" });
	h.routeGate.mockReset();
	h.sessionReads = 0;
});

describe("a chat turn", () => {
	it("is refused with the 403 sign_in_policy body before the route's check and the claim", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		const res = await serveTurn(turnRequest(ORG), SPEC);
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: ASK_FOR_SSO.message,
			code: "sign_in_policy",
			step_up: "sso",
			href: `/step-up/sso?org=${ORG}`,
		});
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION, userId: USER }), ORG);
		expect(h.routeGate).not.toHaveBeenCalled();
		expect(h.reserveTurn).not.toHaveBeenCalled();
	});

	it("goes on to the claim when the gate answers ok", async () => {
		h.gate.mockResolvedValue({ kind: "ok" });
		h.enterprise = { signInPolicyGate: h.gate };
		const res = await serveTurn(turnRequest(ORG), SPEC);
		expect(res.status).toBe(400);
		expect(h.reserveTurn).toHaveBeenCalledOnce();
	});

	it("asks nothing for the personal org", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		await serveTurn(turnRequest(USER), SPEC);
		expect(h.gate).not.toHaveBeenCalled();
		expect(h.reserveTurn).toHaveBeenCalledOnce();
	});

	it("asks nothing, and reads no session, in a build with no gate", async () => {
		await serveTurn(turnRequest(ORG), SPEC);
		expect(h.getSession).not.toHaveBeenCalled();
		expect(h.sessionReads).toBe(0);
		expect(h.reserveTurn).toHaveBeenCalledOnce();
	});
});
