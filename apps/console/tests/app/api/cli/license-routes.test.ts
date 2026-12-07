// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8937 — the `/api/cli/license` routes behind `alethia license status` and `alethia license check`.
// They are thin: the CLI token's PDP check (`authorizeCli`), then the License page's OWN reader
// (`readLicensePage`) or Check a license's OWN gate and check (`licenseManagementFor`,
// `checkPastedLicense`), each held by its own tests (tests/lib/license/). What is held here is the
// routes' half:
//
//   · the hosted service answers 404 before anything is asked;
//   · a caller the PDP refuses: the refusal returns before anything is called;
//   · status: the page's read, as the token's actor, on the wire — the licensee exactly as the read
//     carries it (null for a caller without `license:manage`);
//   · check: a caller without `license:manage`, or a service token, is refused 403 and nothing is
//     checked; the check's own result is answered, flattened; empty or oversized text is
//     `not-a-license` and is never checked; nothing is stored.

import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR = { userId: "11111111-1111-4111-8111-111111111111", orgId: "22222222-2222-4222-8222-222222222222", credential: "session" };

const h = vi.hoisted(() => ({
	mode: "self-managed",
	authorizeCli: vi.fn(),
	injected: [] as unknown[],
	readLicensePage: vi.fn(),
	licenseManagementFor: vi.fn(),
	checkPastedLicense: vi.fn(),
	edition: { license: { state: "active" }, capabilities: [] },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/billing/config", () => ({ deploymentMode: () => h.mode }));
vi.mock("@/lib/authz/guard", () => ({ authorizeCli: h.authorizeCli }));
vi.mock("@/lib/authz/actor-context", () => ({
	runWithActor: async (actor: unknown, fn: () => Promise<unknown>) => {
		h.injected.push(actor);
		return fn();
	},
}));
vi.mock("@/lib/license/read", () => ({ readLicensePage: h.readLicensePage }));
vi.mock("@/lib/license/manage", () => ({ licenseManagementFor: h.licenseManagementFor }));
vi.mock("@/lib/license/check", () => ({ checkPastedLicense: h.checkPastedLicense }));
vi.mock("@/lib/edition/instance-edition", () => ({ getInstanceEdition: async () => h.edition }));

import { POST } from "@/app/api/cli/license/check/route";
import { GET } from "@/app/api/cli/license/route";
import { ForbiddenError } from "@/lib/authz/types";

/** A GET of the status route. */
function statusRequest(): Request {
	return new Request("https://console.local/api/cli/license", { method: "GET" });
}

/** A JSON POST of the check route carrying `body`. */
function checkRequest(body: unknown): Request {
	return new Request("https://console.local/api/cli/license/check", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

/** The page's read for a license holder. */
const READ = {
	build: "enterprise",
	status: {
		state: "expiring",
		subject: "Example GmbH",
		tier: "enterprise",
		expiresAt: "2026-12-24T00:00:00.000Z",
		graceEndsAt: "2027-01-23T00:00:00.000Z",
		capabilities: ["organizations", "teams", "sso"],
	},
	canManage: true,
	contact: { kind: "nobody" },
};

beforeEach(() => {
	h.mode = "self-managed";
	h.injected = [];
	h.authorizeCli.mockReset().mockResolvedValue({ actor: ACTOR, credential: "session" });
	h.readLicensePage.mockReset().mockResolvedValue(READ);
	h.licenseManagementFor.mockReset().mockResolvedValue({ canManage: true, contact: { kind: "nobody" } });
	h.checkPastedLicense.mockReset().mockResolvedValue({ kind: "unusable" });
});

describe("GET /api/cli/license", () => {
	it("does not exist on the hosted service", async () => {
		h.mode = "hosted";
		expect((await GET(statusRequest())).status).toBe(404);
		expect(h.authorizeCli).not.toHaveBeenCalled();
		expect(h.readLicensePage).not.toHaveBeenCalled();
	});

	it("asks org:view, and returns the PDP's refusal before reading anything", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
		expect((await GET(statusRequest())).status).toBe(403);
		expect(h.authorizeCli).toHaveBeenCalledWith(expect.any(Request), "view", { type: "org" });
		expect(h.readLicensePage).not.toHaveBeenCalled();
	});

	it("answers the License page's own read, as the token's actor", async () => {
		const response = await GET(statusRequest());
		expect(response.status).toBe(200);
		expect(h.injected).toEqual([ACTOR]);
		expect(await response.json()).toEqual({
			license: {
				build: "enterprise",
				state: "expiring",
				licensed_to: "Example GmbH",
				tier: "enterprise",
				expires_at: "2026-12-24T00:00:00.000Z",
				grace_ends_at: "2027-01-23T00:00:00.000Z",
				capabilities: ["organizations", "teams", "sso"],
				can_manage: true,
			},
		});
	});

	it("carries no licensee when the read withholds it (a caller without license:manage)", async () => {
		h.readLicensePage.mockResolvedValue({ ...READ, status: { ...READ.status, subject: null }, canManage: false });
		const body = await (await GET(statusRequest())).json();
		expect(body.license.licensed_to).toBeNull();
		expect(body.license.can_manage).toBe(false);
	});

	it("a permission the read refuses is a 403; anything else is a 500 that says nothing of its own", async () => {
		h.readLicensePage.mockRejectedValueOnce(new ForbiddenError("view", { type: "org" }));
		expect((await GET(statusRequest())).status).toBe(403);
		h.readLicensePage.mockRejectedValueOnce(new Error("db down: secret detail"));
		const response = await GET(statusRequest());
		expect(response.status).toBe(500);
		expect(JSON.stringify(await response.json())).not.toContain("secret detail");
	});
});

describe("POST /api/cli/license/check", () => {
	it("does not exist on the hosted service", async () => {
		h.mode = "hosted";
		expect((await POST(checkRequest({ license: "a.b.c" }))).status).toBe(404);
		expect(h.checkPastedLicense).not.toHaveBeenCalled();
	});

	it("returns the PDP's refusal before asking anything else", async () => {
		h.authorizeCli.mockResolvedValue({ error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) });
		expect((await POST(checkRequest({ license: "a.b.c" }))).status).toBe(401);
		expect(h.licenseManagementFor).not.toHaveBeenCalled();
		expect(h.checkPastedLicense).not.toHaveBeenCalled();
	});

	it("refuses a caller without license:manage with the console's sentence, and checks nothing", async () => {
		h.licenseManagementFor.mockResolvedValue({ canManage: false, contact: { kind: "nobody" } });
		const response = await POST(checkRequest({ license: "a.b.c" }));
		expect(response.status).toBe(403);
		expect((await response.json()).error).toBe("Only someone who runs this instance can check a license.");
		expect(h.licenseManagementFor).toHaveBeenCalledWith(ACTOR);
		expect(h.checkPastedLicense).not.toHaveBeenCalled();
	});

	it("refuses a service token even when its grant would carry the verb", async () => {
		h.authorizeCli.mockResolvedValue({ actor: { ...ACTOR, credential: "service_token" }, credential: "service_token" });
		expect((await POST(checkRequest({ license: "a.b.c" }))).status).toBe(403);
		expect(h.checkPastedLicense).not.toHaveBeenCalled();
	});

	it("answers the check's own refusal as one kind, with nothing else in it", async () => {
		const response = await POST(checkRequest({ license: "  a.b.c\n" }));
		expect(response.status).toBe(200);
		expect(h.checkPastedLicense).toHaveBeenCalledWith("a.b.c", h.edition);
		expect(await response.json()).toEqual({
			result: {
				kind: "unusable",
				licensed_to: null,
				tier: null,
				expires_at: null,
				grace_ends_at: null,
				capabilities: [],
				capability_delta: null,
				replaces: null,
			},
		});
	});

	it("flattens a valid license's answer field for field", async () => {
		h.checkPastedLicense.mockResolvedValue({
			kind: "valid",
			subject: "Example GmbH",
			tier: "enterprise",
			expiresAt: "2027-12-01T00:00:00.000Z",
			graceEndsAt: null,
			capabilities: ["organizations", "teams"],
			capabilityDelta: -1,
			replaces: { expiresAt: "2026-12-24T00:00:00.000Z" },
		});
		expect((await (await POST(checkRequest({ license: "a.b.c" }))).json()).result).toEqual({
			kind: "valid",
			licensed_to: "Example GmbH",
			tier: "enterprise",
			expires_at: "2027-12-01T00:00:00.000Z",
			grace_ends_at: null,
			capabilities: ["organizations", "teams"],
			capability_delta: -1,
			replaces: { expires_at: "2026-12-24T00:00:00.000Z" },
		});
	});

	it("an expired license names its licensee and dates, and unlocks nothing", async () => {
		h.checkPastedLicense.mockResolvedValue({ kind: "expired", subject: "Example GmbH", expiresAt: "2025-01-01T00:00:00.000Z", graceEndsAt: "2025-01-31T00:00:00.000Z" });
		const { result } = await (await POST(checkRequest({ license: "a.b.c" }))).json();
		expect(result).toMatchObject({ kind: "expired", licensed_to: "Example GmbH", capabilities: [], capability_delta: null, replaces: null });
	});

	it("empty, oversized or unreadable text is not a license, and is never checked", async () => {
		for (const body of [{ license: "   " }, { license: "x".repeat(20_000) }, "not json", {}]) {
			const response = await POST(checkRequest(body));
			expect(response.status).toBe(200);
			expect((await response.json()).result.kind).toBe("not-a-license");
		}
		expect(h.checkPastedLicense).not.toHaveBeenCalled();
	});
});
