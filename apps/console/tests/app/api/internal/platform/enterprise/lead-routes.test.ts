// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The Enterprise requests routes (#8079) read every tenant's leads, so their gate is the whole of
// their authorization: unset secret → 503, wrong or missing bearer → 401, no verified staff token →
// 401, a body naming its own actor → 400 — and in none of those is a lead read or written. Past the
// gate, the acting staff member is the verified token's, never the body's.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LEAD = "33333333-3333-4333-8333-333333333333";
const VIEW = { id: LEAD, status: "new" };

// The platform gate also asks whether the staff identity is an inspector (#9136, lib/inspector/guard.ts);
// none of these staff members holds a grant. tests/lib/inspector/ proves the refusal for one who does.
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/staff-access", () => ({ verifiedStaffEmail: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/enterprise-plan/leads", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/enterprise-plan/leads")>();
	return {
		...real,
		listLeads: vi.fn(async () => ({ leads: [VIEW], nextCursor: null })),
		readLead: vi.fn(async () => VIEW),
		updateLead: vi.fn(async () => ({ ok: true, lead: VIEW })),
	};
});

import { GET as getOne, PATCH } from "@/app/api/internal/platform/enterprise/leads/[leadId]/route";
import { GET as list } from "@/app/api/internal/platform/enterprise/leads/route";
import { verifiedStaffEmail } from "@/lib/auth/staff-access";
import { listLeads, readLead, updateLead } from "@/lib/enterprise-plan/leads";

const original = process.env.PLATFORM_PROVISION_SECRET;
const originalAdmins = process.env.PLATFORM_ADMIN_EMAILS;

beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = "s3cret";
	process.env.PLATFORM_ADMIN_EMAILS = "dana@alethialabs.io";
	vi.mocked(verifiedStaffEmail).mockResolvedValue("dana@alethialabs.io");
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = original;
	process.env.PLATFORM_ADMIN_EMAILS = originalAdmins;
	vi.clearAllMocks();
});

/** A request to `path` with the given bearer, method and JSON body. */
function call(path: string, bearer: string | null, method = "GET", body?: unknown): Request {
	return new Request(`http://localhost/api/internal/platform/enterprise${path}`, {
		method,
		headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const params = (leadId: string) => ({ params: Promise.resolve({ leadId }) });

describe("the gate", () => {
	it("503s when the provisioning secret is unset, and reads nothing", async () => {
		delete process.env.PLATFORM_PROVISION_SECRET;
		expect((await list(call("/leads", "anything"))).status).toBe(503);
		expect(listLeads).not.toHaveBeenCalled();
	});

	it("401s on a wrong or missing bearer, and reads nothing", async () => {
		expect((await list(call("/leads", "wrong"))).status).toBe(401);
		expect((await getOne(call(`/leads/${LEAD}`, null), params(LEAD))).status).toBe(401);
		expect(listLeads).not.toHaveBeenCalled();
		expect(readLead).not.toHaveBeenCalled();
	});

	it("401s without a verified staff token, and writes nothing", async () => {
		vi.mocked(verifiedStaffEmail).mockResolvedValue(null);
		expect((await PATCH(call(`/leads/${LEAD}`, "s3cret", "PATCH", { status: "closed" }), params(LEAD))).status).toBe(401);
		expect(updateLead).not.toHaveBeenCalled();
	});

	it("refuses a body that names its own actor", async () => {
		const res = await PATCH(call(`/leads/${LEAD}`, "s3cret", "PATCH", { status: "closed", actorUserId: LEAD }), params(LEAD));
		expect(res.status).toBe(400);
		expect(updateLead).not.toHaveBeenCalled();
	});
});

describe("GET /leads", () => {
	it("passes the filters through and answers uncached", async () => {
		const res = await list(call("/leads?status=new&owner=unassigned&limit=10", "s3cret"));
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(listLeads).toHaveBeenCalledWith({ status: "new", owner: "unassigned", limit: 10 });
		expect(await res.json()).toEqual({ leads: [VIEW], nextCursor: null });
	});

	it("refuses a bad filter with the reason", async () => {
		expect((await list(call("/leads?status=won", "s3cret"))).status).toBe(400);
		expect((await list(call("/leads?limit=0", "s3cret"))).status).toBe(400);
		expect(listLeads).not.toHaveBeenCalled();
	});
});

describe("/leads/{id}", () => {
	it("refuses an id that is not a uuid", async () => {
		expect((await getOne(call("/leads/x", "s3cret"), params("x"))).status).toBe(400);
		expect(readLead).not.toHaveBeenCalled();
	});

	it("404s a lead that does not exist", async () => {
		vi.mocked(readLead).mockResolvedValueOnce(null);
		expect((await getOne(call(`/leads/${LEAD}`, "s3cret"), params(LEAD))).status).toBe(404);
	});

	it("updates as the verified staff member", async () => {
		const res = await PATCH(call(`/leads/${LEAD}`, "s3cret", "PATCH", { ownerEmail: "dana@alethialabs.io" }), params(LEAD));
		expect(res.status).toBe(200);
		expect(updateLead).toHaveBeenCalledWith("dana@alethialabs.io", LEAD, { ownerEmail: "dana@alethialabs.io" });
	});

	it("refuses an empty or unknown update", async () => {
		expect((await PATCH(call(`/leads/${LEAD}`, "s3cret", "PATCH", {}), params(LEAD))).status).toBe(400);
		expect((await PATCH(call(`/leads/${LEAD}`, "s3cret", "PATCH", { status: "won" }), params(LEAD))).status).toBe(400);
		expect(updateLead).not.toHaveBeenCalled();
	});
});

describe("staff roles (#8227)", () => {
	it("lets support read leads and refuses support a change", async () => {
		vi.mocked(verifiedStaffEmail).mockResolvedValue("sam@alethialabs.io");
		expect((await list(call("/leads", "s3cret"))).status).toBe(200);
		expect((await getOne(call(`/leads/${LEAD}`, "s3cret"), { params: Promise.resolve({ leadId: LEAD }) })).status).toBe(200);
		const res = await PATCH(call(`/leads/${LEAD}`, "s3cret", "PATCH", { status: "closed" }), {
			params: Promise.resolve({ leadId: LEAD }),
		});
		expect(res.status).toBe(403);
		expect(updateLead).not.toHaveBeenCalled();
		expect(listLeads).toHaveBeenCalled();
		expect(readLead).toHaveBeenCalled();
	});
});
