// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The realtime re-check holds an OPEN stream to the org's sign-in policy (EDN-S4c): every minute it
// asks the gate about the session behind the stream's cookie, as `currentActor()` asks at connect. A
// step-up is not a `revoked` event (that is terminal for the client): `reauthorize` throws a
// `SignInStepUpRequiredError`, the route closes the stream, and the reconnect meets the connect
// path's own refusal. The gate is a stub answering `sso`.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "22222222-2222-4222-8222-222222222222";
const ORG = "11111111-1111-4111-8111-111111111111";
const SESSION = "33333333-3333-4333-8333-333333333333";

const h = vi.hoisted(() => ({
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	getSession: vi.fn(),
	getActiveScope: vi.fn(),
	/** Rows every service-db read answers: the membership row, then the session row. */
	rows: [] as unknown[],
	reads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/auth/scope", () => ({ getActiveScope: h.getActiveScope, tenancyMode: () => "multi-tenant" }));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: async () => ({ allowed: false }) }) }));
vi.mock("@/lib/billing/eligibility", () => ({ hasAcceptedCurrentDocuments: async () => true }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => {
						h.reads += 1;
						return h.rows;
					},
				}),
			}),
		}),
	}),
}));

import { SignInStepUpRequiredError } from "@/lib/auth/step-up";
import { reauthorize } from "@/lib/realtime/reauth";

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

/** A row that is both a live membership (`id`) and USER's recorded session. */
const ROW = {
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
};

const SNAP = { userId: USER, addressOrgId: ORG, cookie: "better-auth.session_token=abc" };

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.getSession.mockReset().mockResolvedValue({ user: { id: USER }, session: { id: SESSION } });
	h.getActiveScope.mockReset().mockResolvedValue({ userId: USER, orgId: ORG });
	h.rows = [ROW];
	h.reads = 0;
});

describe("the realtime re-check", () => {
	it("closes the stream (throws a step-up) when the org's policy asks the stream's session to step up", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		const refusal = await reauthorize(SNAP).catch((err: unknown) => err);
		expect(refusal).toBeInstanceOf(SignInStepUpRequiredError);
		expect(refusal).toMatchObject({ organizationId: ORG, stepUp: "sso" });
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION, userId: USER }), ORG);
	});

	it("keeps the stream when the gate answers ok", async () => {
		h.gate.mockResolvedValue({ kind: "ok" });
		h.enterprise = { signInPolicyGate: h.gate };
		expect(await reauthorize(SNAP)).toMatchObject({ ok: true });
	});

	it("asks nothing for the personal scope", async () => {
		h.gate.mockResolvedValue(ASK_FOR_SSO);
		h.enterprise = { signInPolicyGate: h.gate };
		h.getActiveScope.mockResolvedValue({ userId: USER, orgId: USER });
		expect(await reauthorize({ ...SNAP, addressOrgId: USER })).toMatchObject({ ok: true });
		expect(h.gate).not.toHaveBeenCalled();
	});

	it("asks nothing, and reads no session, in a build with no gate", async () => {
		expect(await reauthorize(SNAP)).toMatchObject({ ok: true });
		// The one read is the membership check.
		expect(h.reads).toBe(1);
	});
});
