// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The second factor and session policy actions (EDN-E9): app/server/actions/sign-in-policy.ts, over
// the one write path (lib/sign-in-policy/write.ts) and the module's port, and second-factor.ts, over
// the endpoint transport (lib/rpc/procedures/sign-in-policy.ts `callSessionPolicyEndpoint`). The enterprise module behind the endpoints has its own tests
// (ee/src/session-policy/*.test.ts); what is held here is the console's half:
//
//   * which endpoint each factor action calls, with the caller's own cookies, and what it sends;
//     the policy change goes through the port as the caller, for the ADDRESSED organization, never
//     one from the input;
//   * what the form may send (the bounds of Q34), refused before anything is called;
//   * how each answer reads back: a value, a plan refusal naming its capability, a module refusal
//     carrying its sentence and code, no session, and no module at all (the community build);
//   * the policy change passes the PDP first and is recorded in the activity log; the personal
//     factor actions resolve only the session, and refuse an agent's token.

import { beforeEach, describe, expect, it, vi } from "vitest";

const handler = vi.fn<(req: Request) => Promise<Response>>();
const h = vi.hoisted(() => {
	const state: {
		authorizeQuiet: ReturnType<typeof vi.fn>;
		getOwnerScope: ReturnType<typeof vi.fn>;
		recordActivity: ReturnType<typeof vi.fn>;
		/** The agent's actor a request carries, or null for a browser session. */
		injected: null | { userId: string };
		/** The sign-in policy port the enterprise module gives core, or null in the community build. */
		port: null | { update: ReturnType<typeof vi.fn> };
	} = {
		authorizeQuiet: vi.fn(async () => ({ orgId: "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c", userId: "user-1" })),
		getOwnerScope: vi.fn(async () => ({ userId: "user-1", sessionId: "session-1" })),
		recordActivity: vi.fn(),
		injected: null,
		port: null,
	};
	return state;
});

vi.mock("@/lib/auth", () => ({ auth: { handler: (req: Request) => handler(req) } }));
vi.mock("@/lib/authz/guard", () => ({ authorizeQuiet: h.authorizeQuiet }));
vi.mock("@/lib/auth/owner", () => ({ getOwnerScope: h.getOwnerScope }));
vi.mock("@/lib/authz/actor-context", () => ({
	getInjectedActor: () => h.injected,
	runWithActor: vi.fn(async (_actor: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock("@/lib/authz/activity", () => ({ recordActivity: h.recordActivity }));
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	getSignInPolicyPort: () => h.port,
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.test/" }) }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("next/headers", () => ({
	headers: vi.fn(async () => new Headers({ cookie: "better-auth.session_token=abc", "content-length": "999" })),
}));

import {
	confirmTotpEnrolment,
	regenerateRecoveryCodes,
	removeTotpFactor,
	startTotpEnrolment,
	verifySecondFactor,
} from "@/app/server/actions/second-factor";
import { updateSignInPolicy } from "@/app/server/actions/sign-in-policy";
import { ForbiddenError } from "@/lib/authz/types";
import { authorizeAndUpdateSignInPolicy } from "@/lib/sign-in-policy/write";
import { readSecondFactorStatus } from "@/lib/rpc/procedures/sign-in-policy";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

/** A JSON answer with `status` (a Response body reads once, so one per call). */
function answer(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The policy the module answers after a change. */
const POLICY = {
	requireSecondFactor: true,
	secondFactorPhishingResistantOnly: false,
	requireIdpMfaClaim: false,
	sessionMaxAgeMinutes: 720,
	sessionIdleMinutes: null,
};

/** The one request the handler received. */
async function sent(): Promise<{ url: string; method: string; cookie: string | null; length: string | null; body: unknown }> {
	expect(handler).toHaveBeenCalledTimes(1);
	const req = handler.mock.calls[0]?.[0];
	if (!req) throw new Error("no request");
	const text = await req.text();
	return {
		url: req.url,
		method: req.method,
		cookie: req.headers.get("cookie"),
		length: req.headers.get("content-length"),
		body: text ? JSON.parse(text) : null,
	};
}

/** The module's port, as the enterprise build gives it. */
const port = { update: vi.fn() };

beforeEach(() => {
	handler.mockReset();
	port.update.mockReset();
	h.port = port;
	h.authorizeQuiet.mockClear();
	h.getOwnerScope.mockClear();
	h.recordActivity.mockClear();
	h.injected = null;
});

describe("updateSignInPolicy", () => {
	it("passes the PDP, changes the addressed organization through the module's port as the caller, and records it", async () => {
		port.update.mockResolvedValueOnce({ ok: true, value: { policy: POLICY, changed: true } });
		const result = await updateSignInPolicy({ requireSecondFactor: true, sessionMaxAgeMinutes: 720 });
		expect(result).toEqual({ ok: true, data: POLICY });
		expect(h.authorizeQuiet).toHaveBeenCalledWith("manage_members", { type: "member" });
		expect(port.update).toHaveBeenCalledWith({
			organizationId: ORG,
			userId: "user-1",
			patch: { requireSecondFactor: true, sessionMaxAgeMinutes: 720 },
		});
		expect(handler).not.toHaveBeenCalled();
		expect(h.recordActivity).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: ORG }),
			"edit",
			{ type: "sign_in_policy", id: ORG },
			{ reason: "requireSecondFactor=true, sessionMaxAgeMinutes=720" },
		);
	});

	it("records nothing for a change that changed nothing, and names a null lifetime the default", async () => {
		port.update.mockResolvedValueOnce({ ok: true, value: { policy: POLICY, changed: false } });
		expect((await updateSignInPolicy({ sessionIdleMinutes: null })).ok).toBe(true);
		expect(h.recordActivity).not.toHaveBeenCalled();
		port.update.mockResolvedValueOnce({ ok: true, value: { policy: POLICY, changed: true } });
		await updateSignInPolicy({ sessionIdleMinutes: null });
		expect(h.recordActivity).toHaveBeenCalledWith(expect.anything(), "edit", expect.anything(), { reason: "sessionIdleMinutes=default" });
	});

	it("refuses an organization named in the input, and every lifetime outside its bounds, before calling", async () => {
		const sneaky = { requireSecondFactor: true, organizationId: "someone-else" };
		expect((await updateSignInPolicy(sneaky)).ok).toBe(false);
		for (const change of [
			{ sessionMaxAgeMinutes: 59 },
			{ sessionMaxAgeMinutes: 43201 },
			{ sessionIdleMinutes: 14 },
			{ sessionIdleMinutes: 10081 },
			{ sessionIdleMinutes: 20.5 },
			{},
		]) {
			const result = await updateSignInPolicy(change);
			expect(result.ok ? "ok" : result.error.kind).toBe("validation");
		}
		expect(port.update).not.toHaveBeenCalled();
	});

	it("accepts each end of the bounds, and null as the instance default", async () => {
		for (const change of [
			{ sessionMaxAgeMinutes: 60, sessionIdleMinutes: 15 },
			{ sessionMaxAgeMinutes: 43200, sessionIdleMinutes: 10080 },
			{ sessionMaxAgeMinutes: null, sessionIdleMinutes: null },
		]) {
			port.update.mockResolvedValueOnce({ ok: true, value: { policy: POLICY, changed: true } });
			expect((await updateSignInPolicy(change)).ok).toBe(true);
		}
	});

	it("reads a plan refusal as an entitlement naming its capability (Pro has no lifetimes)", async () => {
		port.update.mockResolvedValueOnce({
			ok: false,
			refusal: { code: "ENTITLEMENT_REQUIRED", message: "Your plan does not include this setting.", capability: "sessionPolicy" },
		});
		expect(await updateSignInPolicy({ sessionIdleMinutes: 30 })).toEqual({
			ok: false,
			error: { kind: "entitlement", message: "Your plan does not include this setting.", feature: "sessionPolicy" },
		});
		expect(h.recordActivity).not.toHaveBeenCalled();
		port.update.mockResolvedValueOnce({ ok: false, refusal: { code: "ENTITLEMENT_REQUIRED", message: "Your plan does not include this setting." } });
		expect(await updateSignInPolicy({ requireSecondFactor: true })).toMatchObject({ error: { kind: "entitlement", feature: "requireSecondFactor" } });
	});

	it("reads the module's other refusals as conflicts carrying the sentence and code", async () => {
		for (const [code, message] of [
			["NOT_AN_OWNER", "Only an owner of this organization can change its sign-in policy."],
			["OWNER_NEEDS_SECOND_FACTOR", "Set up a second factor for your own account before you require one."],
			["OWNER_NEEDS_PASSKEY", "Add a passkey or security key to your own account before you require one."],
		] as const) {
			port.update.mockResolvedValueOnce({ ok: false, refusal: { code, message } });
			expect(await updateSignInPolicy({ requireSecondFactor: true })).toEqual({ ok: false, error: { kind: "conflict", message, code } });
		}
	});

	it("answers the plan refusal in a build without the module", async () => {
		h.port = null;
		const result = await updateSignInPolicy({ requireSecondFactor: true });
		expect(result.ok ? "ok" : result.error.kind).toBe("entitlement");
	});

	it("never calls the module for a caller the PDP refuses", async () => {
		h.authorizeQuiet.mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }));
		const result = await updateSignInPolicy({ requireSecondFactor: true });
		expect(result.ok ? "ok" : result.error.kind).toBe("forbidden");
		expect(port.update).not.toHaveBeenCalled();
	});

	it("treats a failing module as unexpected", async () => {
		port.update.mockRejectedValueOnce(new Error("boom"));
		const failed = await updateSignInPolicy({ requireSecondFactor: true });
		expect(failed.ok ? "ok" : failed.error.kind).toBe("unexpected");
	});
});

describe("authorizeAndUpdateSignInPolicy (the approval's door)", () => {
	it("asks the PDP for the actor in context, then writes as the actor it answers", async () => {
		port.update.mockResolvedValueOnce({ ok: true, value: { policy: POLICY, changed: true } });
		await expect(authorizeAndUpdateSignInPolicy({ requireSecondFactor: true })).resolves.toEqual({ policy: POLICY, changed: true });
		expect(h.authorizeQuiet).toHaveBeenCalledWith("manage_members", { type: "member" });
		expect(port.update).toHaveBeenCalledWith({ organizationId: ORG, userId: "user-1", patch: { requireSecondFactor: true } });
	});

	it("never writes for a caller the PDP refuses", async () => {
		h.authorizeQuiet.mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }));
		await expect(authorizeAndUpdateSignInPolicy({ requireSecondFactor: true })).rejects.toBeInstanceOf(ForbiddenError);
		expect(port.update).not.toHaveBeenCalled();
	});
});

describe("the personal second-factor actions", () => {
	it("start, confirm, prove, renew and remove through their endpoints, as the session's person", async () => {
		handler.mockResolvedValueOnce(answer(200, { secret: "ABC", otpauthUri: "otpauth://totp/x" }));
		expect(await startTotpEnrolment()).toEqual({ ok: true, data: { secret: "ABC", otpauthUri: "otpauth://totp/x" } });
		expect((await sent()).url).toBe("https://console.test/api/auth/alethia/second-factor/totp/enrol");

		const codes = Array.from({ length: 10 }, (_, i) => `aaaaa-aaaa${i + 2}`);
		const renewals: { run: () => Promise<unknown>; path: string }[] = [
			{ run: () => confirmTotpEnrolment({ code: "123456" }), path: "/alethia/second-factor/totp/confirm" },
			{ run: () => regenerateRecoveryCodes({ code: "123456" }), path: "/alethia/second-factor/recovery-codes" },
		];
		for (const { run, path } of renewals) {
			handler.mockReset();
			handler.mockResolvedValueOnce(answer(200, { recoveryCodes: codes }));
			expect(await run()).toEqual({ ok: true, data: { recoveryCodes: codes } });
			const req = await sent();
			expect(req).toMatchObject({ url: `https://console.test/api/auth${path}`, body: { code: "123456" } });
		}

		handler.mockReset();
		handler.mockResolvedValueOnce(answer(200, { kind: "recovery_code", recoveryCodesLeft: 9 }));
		expect(await verifySecondFactor({ code: " abcde-fghjk " })).toEqual({
			ok: true,
			data: { kind: "recovery_code", recoveryCodesLeft: 9 },
		});
		expect((await sent()).body).toEqual({ code: "abcde-fghjk" });

		handler.mockReset();
		handler.mockResolvedValueOnce(answer(200, { removed: true }));
		expect(await removeTotpFactor({})).toEqual({ ok: true, data: { removed: true } });
		expect(await sent()).toMatchObject({
			url: "https://console.test/api/auth/alethia/second-factor/totp/remove",
			body: { code: "" },
		});
		expect(h.authorizeQuiet).not.toHaveBeenCalled();
		expect(h.getOwnerScope).toHaveBeenCalled();
	});

	it("carries the lockout and a wrong code back as conflicts with their codes", async () => {
		handler.mockResolvedValueOnce(answer(429, { code: "FACTOR_LOCKED", message: "Too many wrong codes. Try again in 15 minutes." }));
		expect(await verifySecondFactor({ code: "123456" })).toEqual({
			ok: false,
			error: { kind: "conflict", message: "Too many wrong codes. Try again in 15 minutes.", code: "FACTOR_LOCKED" },
		});
		handler.mockResolvedValueOnce(answer(400, { code: "INVALID_CODE", message: "That code is not valid." }));
		const wrong = await verifySecondFactor({ code: "123456" });
		expect(wrong.ok ? "" : "code" in wrong.error ? wrong.error.code : "").toBe("INVALID_CODE");
	});

	it("answers unauthenticated when the session is gone", async () => {
		handler.mockResolvedValueOnce(answer(401, { message: "Unauthorized" }));
		expect(await verifySecondFactor({ code: "123456" })).toEqual({ ok: false, error: { kind: "unauthenticated" } });
	});

	it("refuses an agent's token without calling the module", async () => {
		h.injected = { userId: "user-1" };
		const result = await startTotpEnrolment();
		expect(result.ok ? "" : "code" in result.error ? result.error.code : "").toBe("CONSOLE_ONLY");
		expect(handler).not.toHaveBeenCalled();
	});

	it("refuses an empty or over-long code before calling", async () => {
		for (const code of ["", "12345", "x".repeat(33)]) {
			const result = await verifySecondFactor({ code });
			expect(result.ok ? "ok" : result.error.kind).toBe("validation");
		}
		expect(handler).not.toHaveBeenCalled();
	});

	it("rejects an answer that does not describe a proof", async () => {
		handler.mockResolvedValueOnce(answer(200, { kind: "sms", recoveryCodesLeft: null }));
		const result = await verifySecondFactor({ code: "123456" });
		expect(result.ok ? "ok" : result.error.kind).toBe("unexpected");
	});
});

describe("readSecondFactorStatus", () => {
	it("reads the person's factors", async () => {
		handler.mockResolvedValueOnce(answer(200, { totp: { verified: true, recoveryCodesLeft: 7, locked: false }, passkey: true }));
		expect(await readSecondFactorStatus()).toEqual({
			available: true,
			totp: { verified: true, recoveryCodesLeft: 7, locked: false },
			passkey: true,
		});
		expect(await sent()).toMatchObject({ method: "GET", url: "https://console.test/api/auth/alethia/second-factor/status" });
	});

	it("answers nothing to set up in a build without the module", async () => {
		handler.mockResolvedValueOnce(new Response(null, { status: 404 }));
		expect(await readSecondFactorStatus()).toEqual({ available: false, totp: null, passkey: false });
	});
});
