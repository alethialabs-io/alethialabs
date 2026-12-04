// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node
// (jose's `instanceof Uint8Array` checks run in the Node realm.)

// The sign-in policy gate on every use of a CLI credential (EDN-S4b; editions identity spec §6.1
// F1): a device-login token is accepted in an organization only while the web session that
// approved it satisfies that organization's policy, asked again on each request. The gate is a stub
// evaluator; the bearer, the claim and the routing through `verifyCliToken`, `authorizeCli` and
// `ensureCliOrgAccess` are real.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import * as jose from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInPolicySession } from "@/lib/enterprise";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const OTHER_ORG = "b7d3f5a1-9c2e-4b8d-a6f0-2e4c6a8b0d1f";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const SSO_ROW = "6f1c3a52-6a51-4a8e-9d55-3c0f8e1b2a77";
const SECRET = "cli-test-secret-value";

const h = vi.hoisted(() => ({
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	defaultOrg: "",
	sessionRows: [] as Record<string, unknown>[],
	memberRows: [] as { id: string }[],
	reads: [] as string[],
	pdpEnforce: vi.fn(async () => {}),
	pdpCan: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("server-only", () => ({}));
// The agent gate (lib/agents/cli-agent.ts) has its own tests; an unmarked request passes it.
vi.mock("@/lib/agents/cli-agent", () => ({ cliAgentRefusal: async () => null }));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth/scope", () => ({
	getActiveScope: vi.fn(async (userId: string, orgId?: string) => ({ userId, orgId: orgId ?? h.defaultOrg })),
	tenancyMode: () => "multi-tenant",
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ enforce: h.pdpEnforce, can: h.pdpCan }) }));
vi.mock("@/lib/db", async () => {
	const { getTableName, isTable } = await import("drizzle-orm");
	return {
		getServiceDb: () => ({
			select: () => ({
				from: (table: unknown) => {
					const name = isTable(table) ? getTableName(table) : "?";
					h.reads.push(name);
					return {
						where: () => ({ limit: async () => (name === "member" ? h.memberRows : h.sessionRows) }),
					};
				},
			}),
		}),
	};
});

import { cliSignInPolicy } from "@/lib/auth/step-up";
import { authorizeCli, ensureCliOrgAccess } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { verifyCliToken } from "@/lib/cli/auth";

/** A recorded session of USER, signed in through the org's identity provider. */
const SSO_SESSION = {
	id: SESSION,
	userId: USER,
	createdAt: new Date("2026-12-01T09:00:00Z"),
	signInMethod: "sso",
	signInProvider: null,
	ssoProviderId: SSO_ROW,
	idpMfaAsserted: null,
	secondFactorVerifiedAt: null,
	secondFactorKind: null,
	lastActiveAt: null,
};

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

/** A stand-in for EDN-E5's evaluator: an SSO session complies, anything else steps up. */
async function enforcedSso(session: SignInPolicySession): Promise<SignInPolicyDecision> {
	return session.signInMethod === "sso" && session.ssoProviderId === SSO_ROW ? { kind: "ok" } : ASK_FOR_SSO;
}

/** Signs a device-login access token the way the exchange route does. */
async function accessToken(claims: Record<string, unknown> = { approving_session_id: SESSION }): Promise<string> {
	return new jose.SignJWT({ sub: USER, type: "access", ...claims })
		.setProtectedHeader({ alg: "HS256" })
		.setIssuedAt()
		.setIssuer("urn:example:issuer")
		.setAudience("urn:example:audience")
		.setExpirationTime("1h")
		.sign(new TextEncoder().encode(SECRET));
}

/** A fresh CLI request with `token`, optionally naming an org. */
function cliRequest(token: string, org?: string): Request {
	const headers = new Headers({ Authorization: `Bearer ${token}` });
	if (org) headers.set("X-Alethia-Org", org);
	return new Request("https://console.test/api/cli/projects", { headers });
}

/** The session the gate was last handed. */
function sessionHanded(): SignInPolicySession {
	const call = h.gate.mock.calls.at(-1);
	if (!call) throw new Error("the gate was not asked");
	return call[0];
}

beforeEach(() => {
	process.env.CLI_JWT_SECRET = SECRET;
	h.enterprise = { signInPolicyGate: h.gate };
	h.gate.mockReset();
	h.gate.mockImplementation(enforcedSso);
	h.defaultOrg = ORG;
	h.sessionRows = [SSO_SESSION];
	h.memberRows = [{ id: "member-1" }];
	h.reads = [];
	h.pdpEnforce.mockClear();
	h.pdpCan.mockClear();
});

afterEach(() => {
	delete process.env.CLI_JWT_SECRET;
});

describe("verifyCliToken: the policy of the org a request acts in, on every use", () => {
	it("accepts a token whose approving session complies", async () => {
		const { error, payload } = await verifyCliToken(cliRequest(await accessToken()));
		expect(error).toBeNull();
		expect(payload?.sub).toBe(USER);
		expect(h.gate).toHaveBeenCalledWith(expect.anything(), ORG);
		expect(sessionHanded()).toEqual(SSO_SESSION);
	});

	it("refuses the same token on its next use once the policy stops accepting its session", async () => {
		const token = await accessToken();
		expect((await verifyCliToken(cliRequest(token))).error).toBeNull();

		// The org's policy changes (or the session's compliance does) between two uses.
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		const { error, payload } = await verifyCliToken(cliRequest(token));

		expect(payload).toBeNull();
		expect(error?.status).toBe(403);
		const body: unknown = await error?.json();
		expect(body).toMatchObject({ code: "sign_in_policy", step_up: "sso" });
		expect(body).toHaveProperty("error", expect.stringContaining(ASK_FOR_SSO.message));
		expect(body).toHaveProperty("error", expect.stringContaining("alethia login"));
	});

	it("refuses a token with no approving session in an enforced org, without a session read", async () => {
		const { error } = await verifyCliToken(cliRequest(await accessToken({})));
		expect(error?.status).toBe(403);
		expect(sessionHanded()).toMatchObject({ signInMethod: null, ssoProviderId: null });
		expect(h.reads).not.toContain("session");
	});

	it("refuses a token whose approving session has been signed out", async () => {
		h.sessionRows = [];
		const { error } = await verifyCliToken(cliRequest(await accessToken()));
		expect(error?.status).toBe(403);
		expect(h.reads).toContain("session");
	});

	it("asks about the org the request names, for an active member", async () => {
		h.defaultOrg = USER;
		const { error } = await verifyCliToken(cliRequest(await accessToken(), OTHER_ORG));
		expect(error).toBeNull();
		expect(h.gate).toHaveBeenCalledWith(expect.anything(), OTHER_ORG);
	});

	it("does not read the policy of an org the caller is not a member of", async () => {
		h.memberRows = [];
		const { error } = await verifyCliToken(cliRequest(await accessToken({}), OTHER_ORG));
		expect(error).toBeNull();
		expect(h.gate).not.toHaveBeenCalled();
	});

	it("never gates the personal org", async () => {
		h.defaultOrg = USER;
		const { error } = await verifyCliToken(cliRequest(await accessToken({})));
		expect(error).toBeNull();
		expect(h.gate).not.toHaveBeenCalled();
	});

	it("asks nothing and reads nothing with no gate (the community build)", async () => {
		h.enterprise = null;
		const { error } = await verifyCliToken(cliRequest(await accessToken({})));
		expect(error).toBeNull();
		expect(h.reads).toEqual([]);
	});

	it("does not ask about a service token, which has no approving session", async () => {
		const req = new Request("https://console.test/api/cli/projects");
		expect(await cliSignInPolicy(req, { sub: USER, service_token_org_id: ORG })).toEqual({ refusal: null });
		expect(h.gate).not.toHaveBeenCalled();
	});
});

describe("authorizeCli and a path naming another org", () => {
	it("carries the approving session on the actor it resolves", async () => {
		const auth = await authorizeCli(cliRequest(await accessToken()), "view", { type: "project" });
		if ("error" in auth) throw new Error(`refused: ${auth.error.status}`);
		expect(auth.actor.signInSessionId).toBe(SESSION);
	});

	it("carries null for a token from before the claim", async () => {
		h.defaultOrg = USER;
		const auth = await authorizeCli(cliRequest(await accessToken({})), "view", { type: "project" });
		if ("error" in auth) throw new Error(`refused: ${auth.error.status}`);
		expect(auth.actor.signInSessionId).toBeNull();
	});

	it("builds the actor it always has when there is no gate", async () => {
		h.enterprise = null;
		const auth = await authorizeCli(cliRequest(await accessToken()), "view", { type: "project" });
		if ("error" in auth) throw new Error(`refused: ${auth.error.status}`);
		expect(auth.actor).not.toHaveProperty("signInSessionId");
	});

	it("refuses a path org whose policy the approving session does not satisfy", async () => {
		h.gate.mockImplementation(async (_s: unknown, org: string) => (org === OTHER_ORG ? ASK_FOR_SSO : { kind: "ok" }));
		const actor: Actor = { userId: USER, orgId: ORG, credential: "session", signInSessionId: SESSION };
		const denied = await ensureCliOrgAccess(actor, "session", OTHER_ORG, "manage_members", { type: "org" });
		expect(denied?.status).toBe(403);
		expect(await denied?.json()).toMatchObject({ code: "sign_in_policy", step_up: "sso" });
		expect(h.pdpCan).not.toHaveBeenCalled();
	});

	it("lets the path org in when the approving session complies", async () => {
		const actor: Actor = { userId: USER, orgId: ORG, credential: "session", signInSessionId: SESSION };
		expect(await ensureCliOrgAccess(actor, "session", OTHER_ORG, "manage_members", { type: "org" })).toBeNull();
		expect(h.gate).toHaveBeenCalledWith(expect.anything(), OTHER_ORG);
	});

	it("does not ask again for an actor that carries no approving session", async () => {
		const actor: Actor = { userId: USER, orgId: ORG, credential: "session" };
		expect(await ensureCliOrgAccess(actor, "session", OTHER_ORG, "manage_members", { type: "org" })).toBeNull();
		expect(h.gate).not.toHaveBeenCalled();
	});
});
