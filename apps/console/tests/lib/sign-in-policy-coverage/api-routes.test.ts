// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// The sign-in policy gate on the routes that resolve their own scope (EDN-S4c): the job log stream,
// the job log download and the two support attachment routes. Each asks `requestSignInPolicyDecision` about the request's
// session for the org the row belongs to, and answers a step-up with the 403
// `{ code: "sign_in_policy", step_up, href }`. The gate is a stub answering `sso` (the real
// evaluators are EDN-E5 and EDN-E9); the personal org and a build with no gate read no session.

import type { SignInPolicyDecision } from "@alethia/enterprise-api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const OTHER_USER = "4d2b9e71-8c3f-4a6d-b5e0-1f7a3c9d2e84";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const ID = "7b9d1f3a-5c7e-4a9b-8d1f-3a5c7e9b1d2f";

const h = vi.hoisted(() => ({
	/** What getEnterprise() answers: null is the community build. */
	enterprise: null as null | { signInPolicyGate?: (s: unknown, org: string) => Promise<unknown> },
	gate: vi.fn(),
	/** The session the request's cookie names, as the auth instance reads it from the request. */
	ownerScope: null as null | { userId: string; sessionId: string },
	getSession: vi.fn(),
	scopeOrg: "",
	/** Rows answered per table, keyed by the table object (set once the schema is imported). */
	rowsFor: (_table: unknown): unknown[] => [],
	isJobVisible: vi.fn(),
	storageGet: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enterprise", () => ({ getEnterprise: () => h.enterprise }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: async () => USER }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: h.getSession } } }));
vi.mock("@/lib/auth/scope", () => ({
	getActiveScope: async (userId: string) => ({ userId, orgId: h.scopeOrg }),
}));
vi.mock("@/lib/authz/guard", () => ({ authorizeUserId: async () => null }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: (table: unknown) => ({
				where: () => ({ limit: async () => h.rowsFor(table) }),
			}),
		}),
	}),
}));
vi.mock("@/lib/jobs/visibility", () => ({ isJobVisible: h.isJobVisible }));
vi.mock("@/lib/realtime", () => ({ getRealtimeTransport: vi.fn() }));
vi.mock("@/lib/storage", () => ({ storage: { get: h.storageGet, put: vi.fn() } }));

import { GET as downloadJobLog } from "@/app/api/stream/jobs/[id]/download/route";
import { GET as streamJob } from "@/app/api/stream/jobs/[id]/route";
import { GET as downloadAttachment } from "@/app/api/support/attachments/[id]/route";
import { POST as uploadAttachment } from "@/app/api/support/cases/[id]/attachments/route";
import { jobs, session, supportCaseAttachments, supportCases } from "@/lib/db/schema";

const ASK_FOR_SSO: SignInPolicyDecision = {
	kind: "sso",
	capability: "enforcedSso",
	message: "This organization requires single sign-on.",
};

/** USER's recorded session, signed in with a one-time code. */
const EMAIL_SESSION = {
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

/** The org every row belongs to in a case. */
let rowOrg = ORG;
/** How many times the session table was read. */
let sessionReads = 0;

beforeEach(() => {
	h.enterprise = null;
	h.gate.mockReset();
	h.ownerScope = { userId: USER, sessionId: SESSION };
	h.getSession.mockReset().mockImplementation(async () =>
		h.ownerScope ? { user: { id: h.ownerScope.userId }, session: { id: h.ownerScope.sessionId } } : null,
	);
	h.scopeOrg = ORG;
	rowOrg = ORG;
	sessionReads = 0;
	h.rowsFor = (table) => {
		if (table === session) {
			sessionReads += 1;
			return [EMAIL_SESSION];
		}
		if (table === jobs) return [{ org_id: rowOrg, project_id: null, job_type: "plan", environment_id: null, config_snapshot: {} }];
		if (table === supportCases) return [{ id: ID, org_id: rowOrg }];
		if (table === supportCaseAttachments) {
			return [{ case_id: ID, file_name: "a.txt", content_type: "text/plain", storage_key: "k" }];
		}
		return [];
	};
	h.isJobVisible.mockReset().mockResolvedValue(false);
	h.storageGet.mockReset().mockResolvedValue(null);
});

/** Installs a gate answering `sso` for every org. */
function gateAsksForSso(): void {
	h.gate.mockResolvedValue(ASK_FOR_SSO);
	h.enterprise = { signInPolicyGate: h.gate };
}

const params = { params: Promise.resolve({ id: ID }) };

/** The routes, each with what it does once it is past the gate. */
const ROUTES = [
	{
		name: "the job log stream",
		call: () => streamJob(new Request(`https://x/api/stream/jobs/${ID}`), params),
		passed: () => h.isJobVisible.mock.calls.length > 0,
	},
	{
		name: "the job log download",
		call: () => downloadJobLog(new Request(`https://x/api/jobs/${ID}/logs/download`), params),
		passed: () => h.isJobVisible.mock.calls.length > 0,
	},
	{
		name: "a support attachment upload",
		call: () =>
			uploadAttachment(
				new Request(`https://x/api/support/cases/${ID}/attachments`, { method: "POST", body: new FormData() }),
				params,
			),
		passed: () => true,
	},
	{
		name: "a support attachment download",
		call: () => downloadAttachment(new Request(`https://x/api/support/attachments/${ID}`), params),
		passed: () => h.storageGet.mock.calls.length > 0,
	},
] as const;

describe.each(ROUTES)("$name", ({ call, passed }) => {
	it("answers a step-up with the 403 sign_in_policy body, about the request's session", async () => {
		gateAsksForSso();
		const res = await call();
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({
			error: ASK_FOR_SSO.message,
			code: "sign_in_policy",
			step_up: "sso",
			href: `/step-up/sso?org=${ORG}`,
		});
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION, userId: USER }), ORG);
		expect(h.isJobVisible).not.toHaveBeenCalled();
		expect(h.storageGet).not.toHaveBeenCalled();
	});

	it("hands the gate no facts when the request's session belongs to someone else", async () => {
		gateAsksForSso();
		h.ownerScope = { userId: OTHER_USER, sessionId: SESSION };
		const res = await call();
		expect(res.status).toBe(403);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ signInMethod: null, createdAt: new Date(0) }), ORG);
		expect(sessionReads).toBe(0);
	});

	it("reads the session from the request it was handed, not from the request scope", async () => {
		gateAsksForSso();
		await call();
		const [arg] = h.getSession.mock.calls[0] ?? [];
		expect(arg).toMatchObject({ headers: expect.any(Headers) });
	});

	it("refuses, without throwing, when the session lookup fails", async () => {
		gateAsksForSso();
		h.getSession.mockRejectedValue(new Error("`headers` was called outside a request scope"));
		const res = await call();
		expect(res.status).toBe(403);
		expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ signInMethod: null, createdAt: new Date(0) }), ORG);
	});

	it("passes when the gate answers ok", async () => {
		h.gate.mockResolvedValue({ kind: "ok" });
		h.enterprise = { signInPolicyGate: h.gate };
		const res = await call();
		expect(res.status).not.toBe(403);
		expect(passed()).toBe(true);
	});

	it("asks nothing for the personal org", async () => {
		gateAsksForSso();
		h.scopeOrg = USER;
		rowOrg = USER;
		const res = await call();
		expect(res.status).not.toBe(403);
		expect(passed()).toBe(true);
		expect(h.gate).not.toHaveBeenCalled();
		expect(h.getSession).not.toHaveBeenCalled();
	});

	it("asks nothing, and reads no session, in a build with no gate", async () => {
		const res = await call();
		expect(res.status).not.toBe(403);
		expect(passed()).toBe(true);
		expect(h.getSession).not.toHaveBeenCalled();
		expect(sessionReads).toBe(0);
	});
});
