// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8661 — the `/api/cli/sign-in-policy` route behind `alethia sign-in-policy`. It is thin: the CLI
// token's PDP check (`authorizeCli`), the body and the console's own input schema, then the console's
// OWN read (`readSignInPolicy`) or its one write path (`updateSignInPolicyAs`, held with the module's
// port by tests/actions/sign-in-policy-actions.test.ts and lib/sign-in-policy's own test) run as the
// token's actor. What is held here is the route's half, for every command:
//
//   · success: the write is called with the body renamed field for field, as the token's actor, and
//     the answer is the wire contract with whether it changed anything;
//   · a caller the PDP refuses: the refusal returns before anything is called;
//   · a caller who is not an owner: 403 with the console's sentence;
//   · an organization without the plan (a missing capability, or a lapsed licence): the change is
//     refused 402 with the console's sentence, while the read keeps answering;
//   · an owner without the factor they require: 409 with its code; a lifetime out of bounds: 400.

import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	injected: [] as unknown[],
	readSignInPolicy: vi.fn(),
	updateSignInPolicyAs: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));
vi.mock("@/lib/rpc/procedures/sign-in-policy", () => ({ readSignInPolicy: h.readSignInPolicy }));
vi.mock("@/lib/sign-in-policy/write", () => ({ updateSignInPolicyAs: h.updateSignInPolicyAs }));

import { GET, PUT } from "@/app/api/cli/sign-in-policy/route";
import { ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";

/** A JSON request with `method` and `body`. */
function request(method: string, body?: unknown): Request {
	return new Request("https://console.local/api/cli/sign-in-policy", {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
	});
}

const POLICY = {
	requireSecondFactor: true,
	secondFactorPhishingResistantOnly: false,
	requireIdpMfaClaim: false,
	sessionMaxAgeMinutes: 720,
	sessionIdleMinutes: null,
};
const STATE = {
	organizationId: ACTOR.orgId,
	policy: POLICY,
	entitlements: { requireSecondFactor: true, sessionPolicy: true },
	canEdit: true,
	wouldStepUp: {
		count: 1,
		members: [{ userId: "u-1", name: null, email: "bo@acme.test", reason: "no_second_factor" as const }],
	},
};
const WIRE = {
	require_second_factor: true,
	second_factor_phishing_resistant_only: false,
	require_idp_mfa_claim: false,
	session_max_age_minutes: 720,
	session_idle_minutes: null,
	second_factor_entitled: true,
	session_policy_entitled: true,
	can_edit: true,
	would_step_up: {
		count: 1,
		members: [{ user_id: "u-1", name: null, email: "bo@acme.test", reason: "no_second_factor" }],
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
	h.authorizeCli.mockResolvedValue({ actor: ACTOR });
	h.readSignInPolicy.mockResolvedValue(STATE);
	h.updateSignInPolicyAs.mockResolvedValue({ policy: POLICY, changed: true });
});

describe("GET /api/cli/sign-in-policy", () => {
	it("asks member:view and answers the wire shape, as the token's actor", async () => {
		const res = await GET(request("GET"));
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ policy: WIRE });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("counts the step-up list under a proposed passkeys-only setting, and refuses any other value (#8656 Q11)", async () => {
		const at = (query: string) => new Request(`https://console.local/api/cli/sign-in-policy?${query}`, { method: "GET" });
		expect((await GET(at("proposed_phishing_resistant_only=true"))).status).toBe(200);
		expect(h.readSignInPolicy).toHaveBeenLastCalledWith({ proposedPhishingResistantOnly: true });
		expect((await GET(at("proposed_phishing_resistant_only=false"))).status).toBe(200);
		expect(h.readSignInPolicy).toHaveBeenLastCalledWith({ proposedPhishingResistantOnly: false });
		await GET(request("GET"));
		expect(h.readSignInPolicy).toHaveBeenLastCalledWith({});
		h.readSignInPolicy.mockClear();
		const refused = await GET(at("proposed_phishing_resistant_only=yes"));
		expect(refused.status).toBe(400);
		await expect(refused.json()).resolves.toMatchObject({ code: "invalid_input" });
		expect(h.readSignInPolicy).not.toHaveBeenCalled();
	});

	it("keeps answering for an organization without the plan, with what it set still in force", async () => {
		h.readSignInPolicy.mockResolvedValue({ ...STATE, entitlements: { requireSecondFactor: false, sessionPolicy: false }, canEdit: false });
		const res = await GET(request("GET"));
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toMatchObject({
			policy: { require_second_factor: true, second_factor_entitled: false, session_policy_entitled: false, can_edit: false },
		});
	});

	it("returns the PDP's refusal before anything is read", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		const res = await GET(request("GET"));
		expect(res.status).toBe(403);
		expect(h.readSignInPolicy).not.toHaveBeenCalled();
	});

	it("turns what the read threw into its status, and hides anything else", async () => {
		h.readSignInPolicy.mockRejectedValueOnce(new ForbiddenError("view", { type: "member" }));
		expect((await GET(request("GET"))).status).toBe(403);
		h.readSignInPolicy.mockRejectedValueOnce(new UnauthorizedError());
		expect((await GET(request("GET"))).status).toBe(401);
		h.readSignInPolicy.mockRejectedValueOnce(new ActionRefusal("not-found", "Gone."));
		expect((await GET(request("GET"))).status).toBe(404);
		h.readSignInPolicy.mockRejectedValueOnce(new Error("connection reset with secret detail"));
		const res = await GET(request("GET"));
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain("secret detail");
	});
});

describe("PUT /api/cli/sign-in-policy", () => {
	it("asks member:manage_members, runs the one write path as the token's actor, and answers the policy", async () => {
		const res = await PUT(
			request("PUT", { require_second_factor: true, session_max_age_minutes: 720, session_idle_minutes: null }),
		);
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ policy: WIRE, changed: true });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.updateSignInPolicyAs).toHaveBeenCalledWith(ACTOR, {
			requireSecondFactor: true,
			sessionMaxAgeMinutes: 720,
			sessionIdleMinutes: null,
		});
		expect(h.injected).toEqual([ACTOR]);
	});

	it("says when nothing changed", async () => {
		h.updateSignInPolicyAs.mockResolvedValue({ policy: POLICY, changed: false });
		const res = await PUT(request("PUT", { require_second_factor: true }));
		await expect(res.json()).resolves.toMatchObject({ changed: false });
	});

	it("refuses a body that is not a change, or that the console's schema refuses, before anything runs", async () => {
		for (const body of [{ require_second_factor: "yes" }, { organization_id: "someone-else", require_second_factor: true }, "not json"]) {
			const res = await PUT(request("PUT", body));
			expect(res.status).toBe(400);
			await expect(res.json()).resolves.toMatchObject({ code: "invalid_input" });
		}
		for (const [body, sentence] of [
			[{}, "Change at least one setting."],
			[{ session_max_age_minutes: 59 }, "The session lifetime is at least 60 minutes."],
			[{ session_idle_minutes: 10081 }, "The idle timeout is at most 10080 minutes."],
			[{ session_idle_minutes: 20.5 }, "The idle timeout is a whole number of minutes."],
		] as const) {
			const res = await PUT(request("PUT", body));
			expect(res.status).toBe(400);
			await expect(res.json()).resolves.toEqual({ error: sentence, code: "invalid_input" });
		}
		expect(h.updateSignInPolicyAs).not.toHaveBeenCalled();
	});

	it("returns the PDP's refusal before the write runs", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		expect((await PUT(request("PUT", { require_second_factor: true }))).status).toBe(403);
		expect(h.updateSignInPolicyAs).not.toHaveBeenCalled();
	});

	it("refuses a caller who is not an owner with 403 and the console's sentence", async () => {
		const message = "Only an owner of this organization can change its sign-in policy.";
		h.updateSignInPolicyAs.mockRejectedValue(new ActionRefusal("conflict", message, undefined, "NOT_AN_OWNER"));
		const res = await PUT(request("PUT", { require_second_factor: true }));
		expect(res.status).toBe(403);
		await expect(res.json()).resolves.toEqual({ error: message, code: "forbidden" });
	});

	it("refuses an organization without the plan, or with a lapsed licence, with 402", async () => {
		const message = "Your plan does not include this setting.";
		h.updateSignInPolicyAs.mockRejectedValue(new ActionRefusal("entitlement", message, "sessionPolicy"));
		const res = await PUT(request("PUT", { session_idle_minutes: 30 }));
		expect(res.status).toBe(402);
		await expect(res.json()).resolves.toEqual({ error: message, code: "plan_limit" });
		expect(h.readSignInPolicy).not.toHaveBeenCalled();
	});

	it("refuses an owner who does not hold the factor they require with 409 and its code", async () => {
		for (const [code, wire] of [
			["OWNER_NEEDS_SECOND_FACTOR", "owner_needs_second_factor"],
			["OWNER_NEEDS_PASSKEY", "owner_needs_passkey"],
			[undefined, "conflict"],
		] as const) {
			h.updateSignInPolicyAs.mockRejectedValueOnce(new ActionRefusal("conflict", "Refused.", undefined, code));
			const res = await PUT(request("PUT", { require_second_factor: true }));
			expect(res.status).toBe(409);
			await expect(res.json()).resolves.toEqual({ error: "Refused.", code: wire });
		}
	});

	it("maps the rest, and hides what it did not expect", async () => {
		h.updateSignInPolicyAs.mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }));
		expect((await PUT(request("PUT", { require_second_factor: true }))).status).toBe(403);
		h.updateSignInPolicyAs.mockRejectedValueOnce(new UnauthorizedError());
		expect((await PUT(request("PUT", { require_second_factor: true }))).status).toBe(401);
		h.updateSignInPolicyAs.mockRejectedValueOnce(new Error("boom with secret detail"));
		const res = await PUT(request("PUT", { require_second_factor: true }));
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain("secret detail");
	});
});
