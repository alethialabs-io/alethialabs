// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The test-organization routes (#7985): the only writer of the test-organization flag, and the
// operator script's switch. The assertions are about what is NOT reached: an unset secret, a wrong
// bearer, no verified staff identity, or a verified email that is not on PLATFORM_ADMIN_EMAILS each
// touch no operation; a body that names its org twice, or by an unknown slug, touches none either.
// The operations (lib/test-org/operations.ts) are mocked and tested where they live; here we check
// they are reached with the verified email and the organization the body named.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ verifiedStaffEmail: vi.fn() }));
// The platform gate also asks whether the staff identity is an inspector (#9136, lib/inspector/guard.ts);
// none of these staff members holds a grant. tests/lib/inspector/ proves the refusal for one who does.
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/staff-access", () => identity);
vi.mock("@/lib/observability/log", () => ({ log: { error: vi.fn() } }));
const { TestOrgRefusal } = vi.hoisted(() => ({ TestOrgRefusal: class TestOrgRefusal extends Error {} }));
const ops = vi.hoisted(() => ({
	setTestOrgFlag: vi.fn(),
	switchTestOrg: vi.fn(),
	orgIdForSlug: vi.fn(),
}));
vi.mock("@/lib/test-org/operations", () => ({ ...ops, TestOrgRefusal }));
vi.mock("@/lib/platform/provision", () => ({ ProvisionError: class ProvisionError extends Error {} }));
// The privacy routes' shared gate is reused; its case steps are not reached by these routes.
vi.mock("@/lib/privacy/case-steps", () => ({
	accountIdForEmail: vi.fn(),
	PrivacyStepRefusal: class PrivacyStepRefusal extends Error {},
}));

import { POST as flagRoute } from "@/app/api/internal/platform/test-org/route";
import { POST as switchRoute } from "@/app/api/internal/platform/test-org/switch/route";

const SECRET = "s3cret";
const STAFF_EMAIL = "staff@alethialabs.io";
const ORG = "22222222-2222-4222-8222-222222222222";

const saved = {
	secret: process.env.PLATFORM_PROVISION_SECRET,
	admins: process.env.PLATFORM_ADMIN_EMAILS,
};
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = SECRET;
	process.env.PLATFORM_ADMIN_EMAILS = `Other@alethialabs.io, ${STAFF_EMAIL.toUpperCase()}`;
	identity.verifiedStaffEmail.mockResolvedValue(STAFF_EMAIL);
	ops.orgIdForSlug.mockResolvedValue(ORG);
	ops.switchTestOrg.mockResolvedValue({
		plan: "pro",
		aiTier: "ai_plus",
		usage: "near",
		seats: 2,
		phantom: { runnerMinutes: 450, dailyJobs: 23, inflightJobs: 7, aiSessionCredits: 3375, aiWeeklyCredits: 13500 },
	});
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = saved.secret;
	process.env.PLATFORM_ADMIN_EMAILS = saved.admins;
	vi.resetAllMocks();
});

/** A POST to a test-org route with the given bearer and JSON body. */
function req(body: unknown, bearer: string | null = SECRET): Request {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
	return new Request("http://console.test/api/internal/platform/test-org", {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

const FLAG = { orgId: ORG, isTestOrg: true, reason: "QA" };
const SWITCH = { orgId: ORG, plan: "pro", aiTier: "ai_plus", usage: "near", reason: "QA" };

describe.each([
	["flag", flagRoute, FLAG],
	["switch", switchRoute, SWITCH],
] as const)("the %s route's gate", (_name, route, body) => {
	it("answers 503 and reaches nothing when the provisioning secret is unset", async () => {
		delete process.env.PLATFORM_PROVISION_SECRET;
		expect((await route(req(body))).status).toBe(503);
		expect(identity.verifiedStaffEmail).not.toHaveBeenCalled();
		expect(ops.setTestOrgFlag).not.toHaveBeenCalled();
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("answers 401 on a wrong or missing bearer", async () => {
		expect((await route(req(body, "wrong"))).status).toBe(401);
		expect((await route(req(body, null))).status).toBe(401);
		expect(ops.setTestOrgFlag).not.toHaveBeenCalled();
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("answers 401 when no staff identity verifies", async () => {
		identity.verifiedStaffEmail.mockResolvedValue(null);
		expect((await route(req(body))).status).toBe(401);
		expect(ops.setTestOrgFlag).not.toHaveBeenCalled();
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("answers 403 to a verified staff member who is not a platform operator", async () => {
		identity.verifiedStaffEmail.mockResolvedValue("support@alethialabs.io");
		expect((await route(req(body))).status).toBe(403);
		expect(ops.setTestOrgFlag).not.toHaveBeenCalled();
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("answers 403 to everyone when PLATFORM_ADMIN_EMAILS is unset", async () => {
		delete process.env.PLATFORM_ADMIN_EMAILS;
		expect((await route(req(body))).status).toBe(403);
	});

	it("refuses a body that names the organization twice, or not at all, or gives no reason", async () => {
		expect((await route(req({ ...body, slug: "tovr" }))).status).toBe(400);
		const { orgId: _drop, ...noOrg } = body;
		expect((await route(req(noOrg))).status).toBe(400);
		expect((await route(req({ ...body, reason: "  " }))).status).toBe(400);
		expect(ops.setTestOrgFlag).not.toHaveBeenCalled();
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("answers 404 for a slug no organization has", async () => {
		ops.orgIdForSlug.mockResolvedValue(null);
		const { orgId: _drop, ...rest } = body;
		expect((await route(req({ ...rest, slug: "nope" }))).status).toBe(404);
	});
});

describe("POST /api/internal/platform/test-org", () => {
	it("sets the flag as the verified staff member, for the organization a slug names", async () => {
		const res = await flagRoute(req({ slug: "tovr", isTestOrg: true, reason: "QA" }));
		expect(res.status).toBe(200);
		expect(ops.orgIdForSlug).toHaveBeenCalledWith("tovr");
		expect(ops.setTestOrgFlag).toHaveBeenCalledWith(ORG, true, { email: STAFF_EMAIL, reason: "QA" });
		expect(await res.json()).toEqual({ ok: true, orgId: ORG, isTestOrg: true });
	});

	it("clears the flag", async () => {
		expect((await flagRoute(req({ ...FLAG, isTestOrg: false }))).status).toBe(200);
		expect(ops.setTestOrgFlag).toHaveBeenCalledWith(ORG, false, { email: STAFF_EMAIL, reason: "QA" });
	});

	it("answers a refusal with its sentence (409): a live paid subscription", async () => {
		ops.setTestOrgFlag.mockRejectedValue(new TestOrgRefusal("This organization has a live paid plan subscription."));
		const res = await flagRoute(req(FLAG));
		expect(res.status).toBe(409);
		expect((await res.json()).error).toMatch(/live paid plan subscription/);
	});

	it("never passes an unexpected error's text through", async () => {
		ops.setTestOrgFlag.mockRejectedValue(new Error("relation does not exist"));
		const res = await flagRoute(req(FLAG));
		expect(res.status).toBe(500);
		expect((await res.json()).error).not.toMatch(/relation/);
	});
});

describe("POST /api/internal/platform/test-org/switch", () => {
	it("switches as the verified staff member and answers what was written", async () => {
		const res = await switchRoute(req(SWITCH));
		expect(res.status).toBe(200);
		expect(ops.switchTestOrg).toHaveBeenCalledWith(
			ORG,
			{ plan: "pro", aiTier: "ai_plus", usage: "near" },
			{ email: STAFF_EMAIL, reason: "QA" },
		);
		expect(await res.json()).toMatchObject({ ok: true, orgId: ORG, plan: "pro", seats: 2 });
	});

	it("refuses a plan, AI tier or preset that does not exist", async () => {
		expect((await switchRoute(req({ ...SWITCH, plan: "business" }))).status).toBe(400);
		expect((await switchRoute(req({ ...SWITCH, aiTier: "ai_ultra" }))).status).toBe(400);
		expect((await switchRoute(req({ ...SWITCH, usage: "half" }))).status).toBe(400);
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("refuses the pre-#7989 plan id `team` now that its alias is gone (#8323)", async () => {
		expect((await switchRoute(req({ ...SWITCH, plan: "team" }))).status).toBe(400);
		expect(ops.switchTestOrg).not.toHaveBeenCalled();
	});

	it("answers 409 for an organization that is not flagged", async () => {
		ops.switchTestOrg.mockRejectedValue(new TestOrgRefusal("This organization is not a test organization."));
		expect((await switchRoute(req(SWITCH))).status).toBe(409);
	});
});
