// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8657 — the `/api/cli/sso-policy` route behind `alethia sso policy`. It is thin: the CLI token's PDP
// check (`authorizeCli`), the body, then the console's OWN read or server action
// (lib/rpc/procedures/sso-enforcement.ts, app/server/actions/sso-enforcement.ts, held by their own
// tests) run as the token's actor. What is held here is the route's half, for every command:
//
//   · success: the console function is called with the body translated field for field, as the
//     token's actor, and the answer is the wire contract;
//   · a caller the PDP refuses: the refusal returns before anything is called;
//   · a caller who is not an owner: the console's 403, with its sentence;
//   · an organization without the plan (a missing capability, or a lapsed licence): the switch is
//     refused 402 with the console's sentence, while the read keeps answering — read-only;
//   · switching on with no verified provider: 409; the owners' email-code route asked off: 400.

import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222" };

const h = vi.hoisted(() => ({
	authorizeCli: vi.fn(),
	injected: [] as unknown[],
	readSsoEnforcement: vi.fn(),
	setSsoEnforcement: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));
vi.mock("@/lib/rpc/procedures/sso-enforcement", () => ({ readSsoEnforcement: h.readSsoEnforcement }));
vi.mock("@/app/server/actions/sso-enforcement", () => ({ setSsoEnforcement: h.setSsoEnforcement }));

import { GET, PUT } from "@/app/api/cli/sso-policy/route";
import { ActionRefusal } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import { ForbiddenError } from "@/lib/authz/types";

/** A JSON request with `method` and `body`. */
function request(method: string, body?: unknown): Request {
	return new Request("https://console.local/api/cli/sso-policy", {
		method,
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
	});
}

const STATE = {
	entitled: true,
	enforced: false,
	readOnly: false,
	canManage: true,
	ownerEmailCodeBypass: true,
	verifiedProviders: 1,
	verifiedDomains: ["acme.test"],
	updatedAt: null,
	updatedBy: null,
	wouldLockOut: {
		count: 1,
		byReason: { outside_verified_domains: 1, no_sso_identity: 0 },
		members: [{ userId: "u-1", name: null, email: "bo@gmail.test", reason: "outside_verified_domains" }],
	},
};
const WIRE = {
	entitled: true,
	enforced: false,
	read_only: false,
	can_manage: true,
	owner_email_code_bypass: true,
	verified_providers: 1,
	verified_domains: ["acme.test"],
	would_lock_out: {
		count: 1,
		by_reason: { outside_verified_domains: 1, no_sso_identity: 0 },
		members: [{ user_id: "u-1", name: null, email: "bo@gmail.test", reason: "outside_verified_domains" }],
	},
};

/** The console's refusal of an organization whose plan or licence lacks enforced SSO. */
const UPSELL = {
	ok: false,
	error: { kind: "entitlement", message: "Enforced single sign-on requires an Enterprise plan. Without it this setting is read-only.", feature: "enforcedSso" },
};

beforeEach(() => {
	vi.clearAllMocks();
	h.injected.length = 0;
	h.authorizeCli.mockResolvedValue({ actor: ACTOR });
	h.readSsoEnforcement.mockResolvedValue(STATE);
	h.setSsoEnforcement.mockResolvedValue({ ok: true, data: { enforced: true, changed: true } });
});

describe("GET /api/cli/sso-policy", () => {
	it("asks member:view and answers the wire shape, as the token's actor", async () => {
		const res = await GET(request("GET"));
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ policy: WIRE });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "member" });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("keeps answering for an organization without the plan: read-only", async () => {
		h.readSsoEnforcement.mockResolvedValue({ ...STATE, entitled: false, readOnly: true, canManage: false, enforced: true });
		const res = await GET(request("GET"));
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toMatchObject({ policy: { entitled: false, read_only: true, can_manage: false, enforced: true } });
	});

	it("returns the PDP's refusal before anything is read", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		const res = await GET(request("GET"));
		expect(res.status).toBe(403);
		expect(h.readSsoEnforcement).not.toHaveBeenCalled();
	});

	it("turns what the read threw into its status, and hides anything else", async () => {
		h.readSsoEnforcement.mockRejectedValueOnce(new ForbiddenError("view", { type: "member" }));
		expect((await GET(request("GET"))).status).toBe(403);
		h.readSsoEnforcement.mockRejectedValueOnce(new UnauthorizedError());
		expect((await GET(request("GET"))).status).toBe(401);
		h.readSsoEnforcement.mockRejectedValueOnce(new ActionRefusal("entitlement", "Needs Enterprise.", "enforcedSso"));
		expect((await GET(request("GET"))).status).toBe(402);
		h.readSsoEnforcement.mockRejectedValueOnce(new ActionRefusal("not-found", "Gone."));
		expect((await GET(request("GET"))).status).toBe(404);
		h.readSsoEnforcement.mockRejectedValueOnce(new Error("connection reset with secret detail"));
		const res = await GET(request("GET"));
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain("secret detail");
	});
});

describe("PUT /api/cli/sso-policy", () => {
	it("asks member:manage_members, runs the console's switch as the token's actor, and answers the policy", async () => {
		h.readSsoEnforcement.mockResolvedValue({ ...STATE, enforced: true });
		const res = await PUT(request("PUT", { enforced: true, owner_email_code_bypass: true }));
		expect(res.status).toBe(200);
		await expect(res.json()).resolves.toEqual({ policy: { ...WIRE, enforced: true }, changed: true });
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "manage_members", { type: "member" });
		expect(h.setSsoEnforcement).toHaveBeenCalledWith({ enforced: true, ownerEmailCodeBypass: true });
		expect(h.injected).toEqual([ACTOR]);
	});

	it("leaves the email-code route to the console's default when it is not sent, and says when nothing changed", async () => {
		h.setSsoEnforcement.mockResolvedValue({ ok: true, data: { enforced: false, changed: false } });
		const res = await PUT(request("PUT", { enforced: false }));
		await expect(res.json()).resolves.toMatchObject({ changed: false });
		expect(h.setSsoEnforcement).toHaveBeenCalledWith({ enforced: false, ownerEmailCodeBypass: undefined });
	});

	it("refuses a body that is not the switch before anything runs", async () => {
		for (const body of [{ enforced: "yes" }, {}, "not json"]) {
			const res = await PUT(request("PUT", body));
			expect(res.status).toBe(400);
			await expect(res.json()).resolves.toMatchObject({ code: "invalid_input" });
		}
		expect(h.setSsoEnforcement).not.toHaveBeenCalled();
	});

	it("returns the PDP's refusal before the switch runs", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		expect((await PUT(request("PUT", { enforced: true }))).status).toBe(403);
		expect(h.setSsoEnforcement).not.toHaveBeenCalled();
	});

	it("refuses a caller who is not an owner with the console's sentence", async () => {
		const message = "Only an owner of this organization can change enforced single sign-on.";
		h.setSsoEnforcement.mockResolvedValue({ ok: false, error: { kind: "forbidden", message } });
		const res = await PUT(request("PUT", { enforced: true }));
		expect(res.status).toBe(403);
		await expect(res.json()).resolves.toEqual({ error: message, code: "forbidden" });
	});

	it("refuses an organization without the plan, or with a lapsed licence, with 402: read-only", async () => {
		h.setSsoEnforcement.mockResolvedValue(UPSELL);
		const res = await PUT(request("PUT", { enforced: false }));
		expect(res.status).toBe(402);
		await expect(res.json()).resolves.toEqual({ error: UPSELL.error.message, code: "plan_limit" });
		expect(h.readSsoEnforcement).not.toHaveBeenCalled();
	});

	it("refuses a switch-on with no verified provider with 409, and the email-code route off with 400", async () => {
		const conflict = "Connect an identity provider and verify its domain before enforcing single sign-on.";
		h.setSsoEnforcement.mockResolvedValueOnce({ ok: false, error: { kind: "conflict", message: conflict } });
		const res = await PUT(request("PUT", { enforced: true }));
		expect(res.status).toBe(409);
		await expect(res.json()).resolves.toEqual({ error: conflict, code: "conflict" });

		const bypass = "Owners always keep signing in with an email code while single sign-on is enforced. This can't be turned off.";
		h.setSsoEnforcement.mockResolvedValueOnce({ ok: false, error: { kind: "validation", message: bypass, fields: {} } });
		const refused = await PUT(request("PUT", { enforced: true, owner_email_code_bypass: false }));
		expect(refused.status).toBe(400);
		await expect(refused.json()).resolves.toEqual({ error: bypass, code: "invalid_input" });
		expect(h.setSsoEnforcement).toHaveBeenLastCalledWith({ enforced: true, ownerEmailCodeBypass: false });
	});

	it("maps the rest of the console's refusals, and hides what it did not expect", async () => {
		const cases: [unknown, number][] = [
			[{ kind: "unauthenticated" }, 401],
			[{ kind: "not-found", message: "Gone." }, 404],
			[{ kind: "conflict", message: "A personal workspace has no sign-in policy.", code: "PERSONAL" }, 409],
			[{ kind: "unexpected", ref: "r1" }, 500],
		];
		for (const [error, status] of cases) {
			h.setSsoEnforcement.mockResolvedValueOnce({ ok: false, error });
			expect((await PUT(request("PUT", { enforced: true }))).status).toBe(status);
		}
		h.setSsoEnforcement.mockRejectedValueOnce(new Error("boom"));
		expect((await PUT(request("PUT", { enforced: true }))).status).toBe(500);
	});
});
