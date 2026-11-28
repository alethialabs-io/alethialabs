// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The auth route's `/organization/create` runs under the per-account daily ceiling (#8080): the
// signed-in account is the one counted, a request with no session is left to better-auth's 401, and a
// session that could not be read refuses the create rather than skipping the count. The ceiling
// itself is tests/lib/abuse/org-create-limit.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	post: vi.fn(async () => new Response("{}", { status: 200 })),
	owner: vi.fn(async (): Promise<{ userId: string; sessionId: string } | null> => ({ userId: "user-1", sessionId: "s-1" })),
	limited: vi.fn((_userId: string | null, run: () => Promise<Response>) => run()),
}));

vi.mock("@/lib/auth", () => ({ auth: {} }));
vi.mock("@/lib/auth/trusted-ip", () => ({ trustedIpFailure: vi.fn(() => null) }));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: vi.fn(() => ({ organizations: true })) }));
vi.mock("@/lib/authz/guard", () => ({ currentActor: vi.fn(async () => ({ orgId: "org-1" })) }));
vi.mock("@/lib/authz/grants", () => ({ revokeMemberGrant: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/auth/owner", () => ({ findOwnerScope: h.owner }));
vi.mock("@/lib/abuse/org-create-limit", () => ({ runLimitedOrgCreate: h.limited }));
// The paid-setup claim is auth-route-org-create-claim.test.ts's; here it only runs the create.
vi.mock("@/lib/billing/pending-org-setup", () => ({ runOrgCreate: (run: () => Promise<Response>) => run() }));
vi.mock("better-auth/next-js", () => ({ toNextJsHandler: vi.fn(() => ({ GET: vi.fn(), POST: h.post })) }));

import { POST } from "@/app/api/auth/[...all]/route";

/** A browser's `/organization/create`. */
function createRequest(): Request {
	return new Request("https://app.test/api/auth/organization/create", {
		method: "POST",
		body: JSON.stringify({ name: "Acme", slug: "acme" }),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	h.owner.mockImplementation(async () => ({ userId: "user-1", sessionId: "s-1" }));
	h.limited.mockImplementation((_userId, run) => run());
});

describe("/organization/create — the per-account ceiling", () => {
	it("counts the create against the signed-in account", async () => {
		const res = await POST(createRequest());
		expect(res.status).toBe(200);
		expect(h.limited).toHaveBeenCalledWith("user-1", expect.any(Function));
		expect(h.post).toHaveBeenCalledTimes(1);
	});

	it("answers the ceiling's refusal without reaching better-auth", async () => {
		h.limited.mockImplementation(async () => new Response("{}", { status: 429 }));
		const res = await POST(createRequest());
		expect(res.status).toBe(429);
		expect(h.post).not.toHaveBeenCalled();
	});

	it("leaves a request with no session to better-auth, counting no account", async () => {
		h.owner.mockImplementation(async () => null);
		await POST(createRequest());
		expect(h.limited).toHaveBeenCalledWith(null, expect.any(Function));
	});

	it("refuses the create when the session could not be read", async () => {
		h.owner.mockImplementation(async () => {
			throw new Error("db down");
		});
		const res = await POST(createRequest());
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ code: "SESSION_LOOKUP_FAILED" });
		expect(h.limited).not.toHaveBeenCalled();
		expect(h.post).not.toHaveBeenCalled();
	});

	it("does not count other organization actions", async () => {
		await POST(new Request("https://app.test/api/auth/organization/set-active", { method: "POST", body: "{}" }));
		expect(h.limited).not.toHaveBeenCalled();
	});
});
