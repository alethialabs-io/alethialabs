// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The sign-in policy helpers run OUTSIDE a Next request scope: a route handler called directly (the
// integration suites do), a script, a timer. There `headers()` throws, so nothing here may reach it,
// and a session that cannot be read must REFUSE a gated org, never pass it and never throw.
//
// `next/headers` is the real module here, so any read of the request scope throws exactly as it does
// in those callers. The auth instance's session read is stood in twice: once answering from the
// request it is handed, and once doing what better-auth's Next cookie plugin can do — reaching for
// the request scope itself — which throws.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { headers } from "next/headers";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

const h = vi.hoisted(() => ({
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	getSession: vi.fn(),
	sessionReads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => {
						h.sessionReads += 1;
						return [];
					},
				}),
			}),
		}),
	}),
}));

import { requestSignInPolicyDecision, signInPolicySession } from "@/lib/auth/step-up";

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

/** A stub gate: asks for `sso` unless the session signed in with it. */
function installGate(): void {
	h.gate.mockImplementation(async (s: { signInMethod: string | null }) =>
		s.signInMethod === "sso" ? { kind: "ok" } : ASK_FOR_SSO,
	);
	h.enterprise = { signInPolicyGate: h.gate };
}

const req = new Request("https://x/api/stream/jobs/1", { headers: { cookie: "better-auth.session_token=abc" } });

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.getSession.mockReset();
	h.sessionReads = 0;
});

describe("outside a request scope", () => {
	it("really is outside one: the request-scoped headers() throws here", () => {
		expect(() => headers()).toThrow(/outside a request scope/);
	});

	it("refuses a gated org, without throwing, when the session read reaches for the request scope", async () => {
		installGate();
		h.getSession.mockImplementation(async () => {
			await headers();
			return null;
		});
		const decision = await requestSignInPolicyDecision(req, USER, ORG);
		expect(decision.kind).toBe("sso");
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, signInMethod: null }), ORG);
	});

	it("refuses a gated org when the request carries no session", async () => {
		installGate();
		h.getSession.mockResolvedValue(null);
		expect((await requestSignInPolicyDecision(req, USER, ORG)).kind).toBe("sso");
	});

	it("reads the session from the request it was handed", async () => {
		installGate();
		h.getSession.mockResolvedValue(null);
		await requestSignInPolicyDecision(req, USER, ORG);
		expect(h.getSession).toHaveBeenCalledWith({ headers: req.headers });
	});

	it("asks nothing, and reads nothing, for the personal org or with no gate", async () => {
		installGate();
		expect((await requestSignInPolicyDecision(req, USER, USER)).kind).toBe("ok");
		h.enterprise = null;
		expect((await requestSignInPolicyDecision(req, USER, ORG)).kind).toBe("ok");
		expect(h.getSession).not.toHaveBeenCalled();
	});
});

describe("a session id that is not a uuid", () => {
	it("has no facts and is never queried (the uuid column would reject it)", async () => {
		const facts = await signInPolicySession(USER, "it-session");
		expect(facts).toMatchObject({ userId: USER, signInMethod: null, createdAt: new Date(0) });
		expect(h.sessionReads).toBe(0);
	});

	it("is queried when it is a uuid", async () => {
		await signInPolicySession(USER, "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b");
		expect(h.sessionReads).toBe(1);
	});
});
