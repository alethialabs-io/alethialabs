// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The operator-plane routes of the entitlements ledger: the staff incident switch-off, the revocation
// and the per-organization listing. What is proven here is the route's half: the gate (the staff
// app's secret and a verified staff identity, never a body-named actor), the validation that refuses a
// protected feature or a feature the ledger does not route before anything runs, and the mapping of
// each refusal to its status. The act itself is proven against Postgres in
// tests/integration/entitlement-staff-switch-off.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	verifiedStaffEmail: vi.fn(),
	switchOffFeature: vi.fn(),
	revokeLedgerGrant: vi.fn(),
	listOrgGrants: vi.fn(),
}));
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/staff-access", () => ({ verifiedStaffEmail: h.verifiedStaffEmail }));
vi.mock("@/lib/privacy/case-steps", () => ({
	accountIdForEmail: vi.fn(),
	PrivacyStepRefusal: class PrivacyStepRefusal extends Error {},
}));
vi.mock("@/lib/entitlements/staff", async (importActual) => ({
	...(await importActual<typeof import("@/lib/entitlements/staff")>()),
	switchOffFeature: h.switchOffFeature,
	revokeLedgerGrant: h.revokeLedgerGrant,
	listOrgGrants: h.listOrgGrants,
}));

import { POST as revoke } from "@/app/api/internal/platform/entitlements/[grantId]/revoke/route";
import { GET as list } from "@/app/api/internal/platform/entitlements/route";
import { POST as switchOff } from "@/app/api/internal/platform/entitlements/switch-off/route";

const SECRET = "s3cret";
const ORG = "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f";
const GRANT = "0b9e8d7c-6a5b-4c3d-9e2f-1a0b9c8d7e6f";
const VALID = {
	organizationId: ORG,
	featureKey: "alerting",
	incident: "abuse",
	reason: "Alert channels relayed phishing links (INC-42)",
	ownerNotice: "Your alert channels were used to send messages outside your organization.",
};

const saved = process.env.PLATFORM_PROVISION_SECRET;
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = SECRET;
	h.verifiedStaffEmail.mockResolvedValue("staff@alethialabs.io");
	h.switchOffFeature.mockResolvedValue({ ok: true, grant: { id: GRANT }, ownersEmailed: 2, limits: ["Runner tokens stay valid"] });
	h.revokeLedgerGrant.mockResolvedValue({ ok: true, grant: { id: GRANT }, ownersEmailed: 1, stillOff: [] });
	h.listOrgGrants.mockResolvedValue([{ id: GRANT }]);
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = saved;
	vi.resetAllMocks();
});

/** A request to `path` with the staff app's bearer (or `bearer`), carrying `body` when given. */
function request(path: string, body?: unknown, bearer: string = SECRET): Request {
	return new Request(`http://console.test${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

/** The status and JSON body of a response. */
async function read(res: Response): Promise<{ status: number; json: Record<string, unknown> }> {
	const json: unknown = await res.json();
	if (typeof json !== "object" || json === null) throw new Error("the route did not answer an object");
	return { status: res.status, json: Object.fromEntries(Object.entries(json)) };
}

describe("POST /api/internal/platform/entitlements/switch-off", () => {
	it("switches the feature off as the verified staff member, and says how many owners were told", async () => {
		const { status, json } = await read(await switchOff(request("/api/internal/platform/entitlements/switch-off", VALID)));
		expect(status).toBe(201);
		expect(json.ownersEmailed).toBe(2);
		// What the switch-off does not do is in the operator's answer, not only in a doc.
		expect(json.limits).toEqual(["Runner tokens stay valid"]);
		expect(h.switchOffFeature).toHaveBeenCalledTimes(1);
		const [input, actor] = h.switchOffFeature.mock.calls[0];
		expect(input).toMatchObject({ organizationId: ORG, featureKey: "alerting", incident: "abuse" });
		expect(actor).toBe("staff@alethialabs.io");
	});

	it("refuses a caller without the staff app's secret, or without a verified staff identity", async () => {
		expect((await switchOff(request("/api/internal/platform/entitlements/switch-off", VALID, "wrong"))).status).toBe(401);
		h.verifiedStaffEmail.mockResolvedValue(null);
		expect((await switchOff(request("/api/internal/platform/entitlements/switch-off", VALID))).status).toBe(401);
		expect(h.switchOffFeature).not.toHaveBeenCalled();
	});

	it("refuses a body that names its own actor", async () => {
		const res = await switchOff(request("/api/internal/platform/entitlements/switch-off", { ...VALID, actorUserId: "someone" }));
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(h.switchOffFeature).not.toHaveBeenCalled();
	});

	it("refuses a protected feature, a feature the ledger does not route, and an incident it does not know", async () => {
		for (const body of [
			{ ...VALID, featureKey: "sso" },
			{ ...VALID, featureKey: "requireSecondFactor" },
			{ ...VALID, featureKey: "auditStream" },
			{ ...VALID, featureKey: "organizations" },
			{ ...VALID, featureKey: "managedPools" },
			{ ...VALID, featureKey: "runner.includedMinutes" },
			{ ...VALID, incident: "billing" },
			{ ...VALID, reason: "   " },
			{ ...VALID, ownerNotice: "" },
			{ ...VALID, organizationId: "not-a-uuid" },
		]) {
			expect((await switchOff(request("/api/internal/platform/entitlements/switch-off", body))).status).toBe(400);
		}
		expect(h.switchOffFeature).not.toHaveBeenCalled();
	});

	it("maps each refusal of the act to its status", async () => {
		for (const [reason, status] of [
			["org_not_found", 404],
			["already_off", 409],
			["until_not_future", 400],
			["until_required", 400],
			["until_too_far", 400],
		] as const) {
			h.switchOffFeature.mockResolvedValueOnce({ ok: false, reason });
			const res = await read(await switchOff(request("/api/internal/platform/entitlements/switch-off", VALID)));
			expect(res).toEqual({ status, json: { error: reason } });
		}
	});
});

describe("POST /api/internal/platform/entitlements/[grantId]/revoke", () => {
	const params = (grantId: string) => ({ params: Promise.resolve({ grantId }) });
	const path = `/api/internal/platform/entitlements/${GRANT}/revoke`;

	it("revokes the grant named in the path, as the verified staff member", async () => {
		const { status, json } = await read(await revoke(request(path, { reason: "Abuse stopped", ownerNotice: "Thank you." }), params(GRANT)));
		expect(status).toBe(200);
		expect(json.ownersEmailed).toBe(1);
		expect(json.stillOff).toEqual([]);
		const [input, actor] = h.revokeLedgerGrant.mock.calls[0];
		expect(input).toMatchObject({ grantId: GRANT, reason: "Abuse stopped" });
		expect(actor).toBe("staff@alethialabs.io");
	});

	it("refuses a grant id that is not one, and a short reason", async () => {
		expect((await revoke(request(path, { reason: "Abuse stopped" }), params("nope"))).status).toBe(400);
		expect((await revoke(request(path, { reason: "no" }), params(GRANT))).status).toBe(400);
		expect(h.revokeLedgerGrant).not.toHaveBeenCalled();
	});

	it("maps each refusal of the act to its status", async () => {
		for (const [reason, status] of [
			["not_found", 404],
			["already_revoked", 409],
			["notice_required", 400],
			["not_staff_grant", 409],
		] as const) {
			h.revokeLedgerGrant.mockResolvedValueOnce({ ok: false, reason });
			const res = await read(await revoke(request(path, { reason: "Abuse stopped" }), params(GRANT)));
			expect(res).toEqual({ status, json: { error: reason } });
		}
	});
});

describe("GET /api/internal/platform/entitlements", () => {
	it("lists the organization's grants", async () => {
		const { status, json } = await read(await list(request(`/api/internal/platform/entitlements?organizationId=${ORG}`)));
		expect(status).toBe(200);
		expect(json.grants).toEqual([{ id: GRANT }]);
		expect(h.listOrgGrants).toHaveBeenCalledWith(ORG);
	});

	it("refuses a missing or malformed organization id, and a caller without the secret", async () => {
		expect((await list(request("/api/internal/platform/entitlements"))).status).toBe(400);
		expect((await list(request("/api/internal/platform/entitlements?organizationId=x"))).status).toBe(400);
		expect((await list(request(`/api/internal/platform/entitlements?organizationId=${ORG}`, undefined, "wrong"))).status).toBe(401);
		expect(h.listOrgGrants).not.toHaveBeenCalled();
	});
});
