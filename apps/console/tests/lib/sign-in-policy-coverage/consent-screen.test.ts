// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The sign-in policy gate on the MCP OAuth consent screen (EDN-S4d). The screen's read
// (`readConsentContext`) asks `signInPolicyDecision`, about the request's session, for each
// organization the person is an active member of, and leaves out one whose policy the session does
// not meet — before any of its projects, policy or grants are read. The gate is a stub answering
// `sso` (the real evaluators are EDN-E5 and EDN-E9); the personal org and a build with no gate read no
// session.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const OTHER_USER = "4d2b9e71-8c3f-4a6d-b5e0-1f7a3c9d2e84";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const OPEN_ORG = "b2f6d8e0-3c5a-4f7b-9d1e-4a6c8e0f2b3d";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const NOW = new Date("2026-12-04T12:00:00Z");

const h = vi.hoisted(() => ({
	/** What getEnterprise() answers: null is the community build. */
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	/** The request's session, as `findOwnerScope` reads it. */
	findOwnerScope: vi.fn(),
	/** The membership rows the read starts from. */
	memberships: [] as { id: string; name: string; slug: string | null; role: string }[],
	sessionReads: 0,
	policy: vi.fn(),
	viewable: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth/owner", () => ({ findOwnerScope: h.findOwnerScope }));
vi.mock("@/lib/auth/scope", () => ({
	getActiveScope: async (userId: string, orgId: string) => ({ userId, orgId }),
}));
vi.mock("@/lib/approvals/context", () => ({ readAgentPolicy: h.policy }));
vi.mock("@/lib/jobs/visibility", () => ({ viewableProjectIds: h.viewable }));
vi.mock("@/lib/agents/consent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/agents/consent")>()),
	consentAlreadyAnswered: async () => false,
	orgConsentRefusal: async () => null,
	scopesRoleAllows: async () => ["read"],
	existingGrant: async () => null,
}));

/** The rows a select over `table` answers (set once the schema is imported). */
let rowsFor: (table: unknown) => unknown[] = () => [];

/** A drizzle-shaped select chain over one table, awaitable at any step. */
function chain(table: unknown): unknown {
	const c: Record<string, unknown> = {};
	for (const m of ["innerJoin", "where", "limit"]) c[m] = () => c;
	c.then = (resolve: (v: unknown) => void) => resolve(rowsFor(table));
	return c;
}

vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({ select: () => ({ from: (table: unknown) => chain(table) }) }),
	withActorScope: async (_a: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));

import { readConsentContext } from "@/lib/agents/consent-context";
import { member, oauthClient, session } from "@/lib/db/schema";

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

const query = new URLSearchParams({
	client_id: "https://cursor.com/c.json",
	scope: "openid read",
	redirect_uri: "https://cursor.com/cb",
	exp: String(Math.floor(NOW.getTime() / 1000) + 300),
	sig: "s",
}).toString();

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.findOwnerScope.mockReset().mockResolvedValue({ userId: USER, sessionId: SESSION });
	h.memberships = [{ id: ORG, name: "acme", slug: "acme", role: "admin" }];
	h.sessionReads = 0;
	h.policy.mockReset().mockResolvedValue({ agentsMayNotApplyToProduction: false });
	h.viewable.mockReset().mockResolvedValue([]);
	rowsFor = (table) => {
		if (table === oauthClient) return [{ name: "cursor-mcp", icon: null, discovery: null }];
		if (table === member) return h.memberships;
		if (table === session) {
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
		}
		return [];
	};
});

/** Installs a gate answering `sso` for `refused` and `ok` for every other org. */
function gateAsksForSso(refused: readonly string[] = [ORG]): void {
	h.gate.mockImplementation(async (_s: unknown, org: string) => (refused.includes(org) ? ASK_FOR_SSO : { kind: "ok" }));
	h.enterprise = { signInPolicyGate: h.gate };
}

/** The ids of the organizations the screen offers. */
async function offeredOrgs(): Promise<string[]> {
	const context = await readConsentContext(USER, query, NOW);
	if (context.state !== "ready") throw new Error(`consent read not ready: ${context.state}`);
	return context.orgs.map((o) => o.id);
}

describe("the MCP consent screen and the sign-in policy", () => {
	it("leaves out an org whose policy the session does not meet, about the request's session, before reading it", async () => {
		gateAsksForSso();
		expect(await offeredOrgs()).toEqual([]);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION, userId: USER }), ORG);
		expect(h.policy).not.toHaveBeenCalled();
		expect(h.viewable).not.toHaveBeenCalled();
	});

	it("still offers the orgs whose policy the session meets", async () => {
		gateAsksForSso([ORG]);
		h.memberships = [
			{ id: ORG, name: "acme", slug: "acme", role: "admin" },
			{ id: OPEN_ORG, name: "open", slug: "open", role: "admin" },
		];
		expect(await offeredOrgs()).toEqual([OPEN_ORG]);
		expect(h.findOwnerScope).toHaveBeenCalledTimes(1);
	});

	it("hands the gate no facts when the request's session belongs to someone else", async () => {
		gateAsksForSso();
		h.findOwnerScope.mockResolvedValue({ userId: OTHER_USER, sessionId: SESSION });
		expect(await offeredOrgs()).toEqual([]);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ signInMethod: null, createdAt: new Date(0) }), ORG);
		expect(h.sessionReads).toBe(0);
	});

	it("leaves the org out, without throwing, when the session lookup fails", async () => {
		gateAsksForSso();
		h.findOwnerScope.mockRejectedValue(new Error("session table unavailable"));
		expect(await offeredOrgs()).toEqual([]);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ signInMethod: null, createdAt: new Date(0) }), ORG);
	});

	it("asks nothing, and reads no session, for the personal workspace", async () => {
		gateAsksForSso([USER]);
		h.memberships = [];
		expect(await offeredOrgs()).toEqual([USER]);
		expect(h.gate).not.toHaveBeenCalled();
		expect(h.findOwnerScope).not.toHaveBeenCalled();
	});

	it("asks nothing, and reads no session, in a build with no gate", async () => {
		expect(await offeredOrgs()).toEqual([ORG]);
		expect(h.findOwnerScope).not.toHaveBeenCalled();
		expect(h.sessionReads).toBe(0);
	});
});
