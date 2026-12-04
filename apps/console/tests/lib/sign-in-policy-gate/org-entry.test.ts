// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The sign-in policy gate at org entry (EDN-S4b; editions identity spec §6): every actor
// `currentActor()` and `authorizeInOrg()` hand out has passed the organization's sign-in policy for
// the request's session. The gate is a stub evaluator here (the real ones are EDN-E5 and EDN-E9),
// so what is checked is the wiring: who is asked, about which session, and what a step-up does —
// a redirect for a page or an action, a 403 for an API route. With no gate (the community build)
// or for the personal org, nothing is asked and nothing is read.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInPolicySession } from "@/lib/enterprise";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const OTHER_USER = "4d2b9e71-8c3f-4a6d-b5e0-1f7a3c9d2e84";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const SSO_ROW = "6f1c3a52-6a51-4a8e-9d55-3c0f8e1b2a77";

const h = vi.hoisted(() => ({
	/** What getEnterprise() answers: null is the community build. */
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	path: "/acme/projects" as string | null,
	urlOrg: null as string | null,
	scopeOrg: "",
	sessionRows: [] as Record<string, unknown>[],
	sessionReads: 0,
	pdpEnforce: vi.fn(async () => {}),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth/owner", () => ({
	getOwnerScope: vi.fn(async () => ({ userId: USER, sessionId: SESSION, activeOrgId: undefined })),
}));
vi.mock("@/lib/authz/actor-context", () => ({ getInjectedActor: () => null }));
vi.mock("@/lib/authz/org-scope", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/org-scope")>()),
	urlScopedOrgId: async () => h.urlOrg,
}));
vi.mock("@/lib/auth/scope", () => ({
	getActiveScope: vi.fn(async (userId: string, orgId?: string) => ({ userId, orgId: orgId ?? h.scopeOrg })),
	tenancyMode: () => "multi-tenant",
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ enforce: h.pdpEnforce }) }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => {
						h.sessionReads += 1;
						return h.sessionRows;
					},
				}),
			}),
		}),
	}),
}));
vi.mock("next/headers", () => ({
	headers: async () => new Headers(h.path === null ? {} : { "x-alethia-path": h.path }),
}));
vi.mock("next/navigation", () => ({
	redirect: (to: string) => {
		throw new Error(`REDIRECT ${to}`);
	},
	notFound: () => {
		throw new Error("NOT_FOUND");
	},
}));

import { getActiveScope } from "@/lib/auth/scope";
import {
	SignInStepUpRequiredError,
	signInPolicyDecision,
	STEP_UP_PATHS,
	stepUpHref,
} from "@/lib/auth/step-up";
import { authorizeInOrg, currentActor } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";

/** A recorded SSO session of USER: what the gate should be handed. */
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

/** Installs a gate that answers `decision` for every org. */
function gateAnswering(decision: SignInPolicyDecision): void {
	h.gate.mockResolvedValue(decision);
	h.enterprise = { signInPolicyGate: h.gate };
}

/** The session the gate was last handed. */
function sessionHanded(): SignInPolicySession {
	const call = h.gate.mock.calls.at(-1);
	if (!call) throw new Error("the gate was not asked");
	return call[0];
}

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.path = "/acme/projects";
	h.urlOrg = ORG;
	h.scopeOrg = ORG;
	h.sessionRows = [SSO_SESSION];
	h.sessionReads = 0;
	h.pdpEnforce.mockClear();
	vi.mocked(getActiveScope).mockClear();
});

describe("with no gate", () => {
	it("lets every request into the org without reading the session (community build)", async () => {
		const actor = await currentActor();
		expect(actor.orgId).toBe(ORG);
		expect(h.sessionReads).toBe(0);
	});

	it("lets every request in when the enterprise module provides no gate", async () => {
		h.enterprise = {};
		expect((await currentActor()).orgId).toBe(ORG);
		expect(h.sessionReads).toBe(0);
	});
});

describe("with a gate", () => {
	it("asks it about this request's session and lets an ok through", async () => {
		gateAnswering({ kind: "ok" });
		const actor = await currentActor();
		expect(actor.orgId).toBe(ORG);
		expect(h.gate).toHaveBeenCalledWith(expect.anything(), ORG);
		expect(sessionHanded()).toEqual(SSO_SESSION);
	});

	it("redirects a page to the step-up screen, returning to the page", async () => {
		gateAnswering(ASK_FOR_SSO);
		await expect(currentActor()).rejects.toThrow(
			`REDIRECT /step-up/sso?org=${ORG}&next=%2Facme%2Fprojects`,
		);
	});

	it("gates the session's active org when the address names none", async () => {
		gateAnswering(ASK_FOR_SSO);
		h.urlOrg = null;
		h.path = "/dashboard";
		await expect(currentActor()).rejects.toThrow(`REDIRECT /step-up/sso?org=${ORG}&next=%2Fdashboard`);
	});

	it("answers an API route with a 403-class refusal, not a redirect", async () => {
		gateAnswering(ASK_FOR_SSO);
		h.path = "/api/projects";
		const refusal = await currentActor().catch((err: unknown) => err);
		expect(refusal).toBeInstanceOf(SignInStepUpRequiredError);
		expect(refusal).toBeInstanceOf(ForbiddenError);
		expect(refusal).toMatchObject({ organizationId: ORG, stepUp: "sso", policyMessage: ASK_FOR_SSO.message });
	});

	it("never gates the personal org", async () => {
		gateAnswering(ASK_FOR_SSO);
		h.urlOrg = null;
		h.scopeOrg = USER;
		expect((await currentActor()).orgId).toBe(USER);
		expect(h.gate).not.toHaveBeenCalled();
		expect(h.sessionReads).toBe(0);
	});

	it("hands the gate a session with no facts when the row is gone", async () => {
		gateAnswering({ kind: "ok" });
		h.sessionRows = [];
		await currentActor();
		expect(sessionHanded()).toMatchObject({
			id: "00000000-0000-0000-0000-000000000000",
			userId: USER,
			createdAt: new Date(0),
			signInMethod: null,
			ssoProviderId: null,
			secondFactorVerifiedAt: null,
		});
	});

	it("hands the gate a session with no facts when the row is another person's", async () => {
		gateAnswering({ kind: "ok" });
		h.sessionRows = [{ ...SSO_SESSION, userId: OTHER_USER }];
		await currentActor();
		expect(sessionHanded()).toMatchObject({ userId: USER, signInMethod: null, ssoProviderId: null });
	});

	it("gates an org the caller names in authorizeInOrg, before the permission is asked", async () => {
		gateAnswering(ASK_FOR_SSO);
		h.path = "/acme/settings";
		await expect(authorizeInOrg("manage_billing", { type: "org" }, ORG)).rejects.toThrow("REDIRECT /step-up/sso");
		expect(h.pdpEnforce).not.toHaveBeenCalled();
	});
});

describe("signInPolicyDecision", () => {
	it("answers ok for the personal org without asking the gate", async () => {
		gateAnswering(ASK_FOR_SSO);
		expect(await signInPolicyDecision({ userId: USER, organizationId: USER, sessionId: SESSION })).toEqual({ kind: "ok" });
		expect(h.gate).not.toHaveBeenCalled();
	});

	it("hands the gate a session with no facts when there is no session id", async () => {
		gateAnswering(ASK_FOR_SSO);
		expect(await signInPolicyDecision({ userId: USER, organizationId: ORG, sessionId: null })).toEqual(ASK_FOR_SSO);
		expect(h.sessionReads).toBe(0);
		expect(sessionHanded()).toMatchObject({ signInMethod: null });
	});
});

describe("stepUpHref", () => {
	it("names each step-up's screen", () => {
		expect(STEP_UP_PATHS).toEqual({
			sso: "/step-up/sso",
			second_factor: "/step-up/second-factor",
			enrol_second_factor: "/step-up/enrol",
			reauthenticate: "/step-up/reauthenticate",
		});
		expect(stepUpHref("enrol_second_factor", ORG, "/acme")).toBe(`/step-up/enrol?org=${ORG}&next=%2Facme`);
	});

	it("drops a return address that leaves the origin", () => {
		expect(stepUpHref("sso", ORG, "https://evil.test/")).toBe(`/step-up/sso?org=${ORG}`);
		expect(stepUpHref("sso", ORG, "//evil.test")).toBe(`/step-up/sso?org=${ORG}`);
		expect(stepUpHref("reauthenticate", ORG, null)).toBe(`/step-up/reauthenticate?org=${ORG}`);
	});
});
