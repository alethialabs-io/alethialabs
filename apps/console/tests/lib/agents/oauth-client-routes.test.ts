// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The staff routes over registered OAuth clients (#8782). Revoking one cuts every person's agent off
// that client, so the assertions are mostly about what is NOT reached: an unset secret, a wrong
// bearer, or no verified staff identity reads no client and revokes nothing; a body naming its own
// actor is refused; a malformed query or body is a 400 before any read. The staff-identity verifier
// is mocked (it is tested against real tokens in tests/lib/auth/staff-access.test.ts), and so are the
// list and revoke themselves, whose SQL is proved against Postgres in
// tests/integration/oauth-client-reaper.test.ts. The input schemas are the real ones.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ verifiedStaffEmail: vi.fn() }));
// The platform gate also asks whether the staff identity is an inspector (#9136, lib/inspector/guard.ts);
// none of these staff members holds a grant. tests/lib/inspector/ proves the refusal for one who does.
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/staff-access", () => identity);
const logged = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/observability/log", () => ({ log: logged }));
const clients = vi.hoisted(() => ({ listOAuthClients: vi.fn(), revokeOAuthClient: vi.fn() }));
vi.mock("@/lib/agents/oauth-clients", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/agents/oauth-clients")>();
	return { ...actual, ...clients };
});

import { GET as listRoute } from "@/app/api/internal/platform/oauth-clients/route";
import { POST as revokeRoute } from "@/app/api/internal/platform/oauth-clients/revoke/route";
import { encodeKeysetCursor } from "@/lib/queries/keyset";

const SECRET = "s3cret";
const STAFF_EMAIL = "staff@alethialabs.io";
const CLIENT_ID = "dyn-client-1";

/** A GET to the list route with `query` and the given bearer (none when null). */
function listRequest(query = "", bearer: string | null = SECRET): Request {
	return new Request(`http://console.test/api/internal/platform/oauth-clients${query}`, {
		headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
	});
}

/** A POST to the revoke route with `body` and the given bearer (none when null). */
function revokeRequest(body: unknown, bearer: string | null = SECRET): Request {
	return new Request("http://console.test/api/internal/platform/oauth-clients/revoke", {
		method: "POST",
		headers: { "content-type": "application/json", ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }) },
		body: JSON.stringify(body),
	});
}

const original = process.env.PLATFORM_PROVISION_SECRET;
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = SECRET;
	identity.verifiedStaffEmail.mockResolvedValue(STAFF_EMAIL);
	clients.listOAuthClients.mockResolvedValue({ clients: [], nextCursor: null });
	clients.revokeOAuthClient.mockResolvedValue({
		ok: true,
		clientId: CLIENT_ID,
		disabledNow: true,
		grantsRevoked: 2,
		accessTokensDeleted: 3,
		refreshTokensDeleted: 1,
		consentsEmptied: 2,
	});
});
afterEach(() => {
	if (original === undefined) delete process.env.PLATFORM_PROVISION_SECRET;
	else process.env.PLATFORM_PROVISION_SECRET = original;
	vi.resetAllMocks();
});

describe("the operator-plane gate refuses before any client is read or revoked", () => {
	it("answers 503 when the platform secret is not configured", async () => {
		delete process.env.PLATFORM_PROVISION_SECRET;
		expect((await listRoute(listRequest())).status).toBe(503);
		expect((await revokeRoute(revokeRequest({ clientId: CLIENT_ID }))).status).toBe(503);
		expect(clients.listOAuthClients).not.toHaveBeenCalled();
		expect(clients.revokeOAuthClient).not.toHaveBeenCalled();
	});

	it("answers 401 for a wrong or missing bearer, even with a verified staff identity", async () => {
		for (const bearer of ["wrong", null]) {
			expect((await listRoute(listRequest("", bearer))).status).toBe(401);
			expect((await revokeRoute(revokeRequest({ clientId: CLIENT_ID }, bearer))).status).toBe(401);
		}
		expect(clients.listOAuthClients).not.toHaveBeenCalled();
		expect(clients.revokeOAuthClient).not.toHaveBeenCalled();
	});

	it("answers 401 to the staff app's own secret when no staff identity verifies (not a staff member)", async () => {
		identity.verifiedStaffEmail.mockResolvedValue(null);
		expect((await listRoute(listRequest())).status).toBe(401);
		expect((await revokeRoute(revokeRequest({ clientId: CLIENT_ID }))).status).toBe(401);
		expect(clients.listOAuthClients).not.toHaveBeenCalled();
		expect(clients.revokeOAuthClient).not.toHaveBeenCalled();
	});

	it("refuses a revoke whose body names its own actor", async () => {
		const res = await revokeRoute(revokeRequest({ clientId: CLIENT_ID, actorUserId: "someone" }));
		expect(res.status).toBe(400);
		expect(clients.revokeOAuthClient).not.toHaveBeenCalled();
	});
});

describe("GET /api/internal/platform/oauth-clients", () => {
	it("lists with the parsed filter and page, uncached", async () => {
		const res = await listRoute(listRequest("?registration=dynamic&limit=20"));
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.json()).toEqual({ clients: [], nextCursor: null });
		expect(clients.listOAuthClients).toHaveBeenCalledWith({ registration: "dynamic", limit: 20 });
	});

	it("decodes a cursor minted by the keyset codec", async () => {
		const id = "11111111-1111-4111-8111-111111111111";
		const cursor = encodeKeysetCursor({ at: "2026-12-01T10:00:00.123Z", id });
		await listRoute(listRequest(`?cursor=${cursor}`));
		expect(clients.listOAuthClients).toHaveBeenCalledWith({ cursor: { at: "2026-12-01T10:00:00.123Z", id }, limit: 50 });
	});

	it.each([["?registration=manual"], ["?cursor=not-a-cursor"], ["?limit=0"], ["?limit=101"]])(
		"answers 400 for %s and reads nothing",
		async (query) => {
			expect((await listRoute(listRequest(query))).status).toBe(400);
			expect(clients.listOAuthClients).not.toHaveBeenCalled();
		},
	);
});

describe("POST /api/internal/platform/oauth-clients/revoke", () => {
	it("revokes the named client and answers what was done", async () => {
		const res = await revokeRoute(revokeRequest({ clientId: CLIENT_ID }));
		expect(res.status).toBe(200);
		expect(clients.revokeOAuthClient).toHaveBeenCalledWith(CLIENT_ID);
		expect(await res.json()).toMatchObject({ revoked: { clientId: CLIENT_ID, disabledNow: true, grantsRevoked: 2 } });
	});

	it("answers 404 for a client that does not exist", async () => {
		clients.revokeOAuthClient.mockResolvedValue({ ok: false, reason: "not_found" });
		const res = await revokeRoute(revokeRequest({ clientId: "nope" }));
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "not_found" });
	});

	it.each([[{}], [{ clientId: "" }], [{ clientId: 7 }], [null]])("answers 400 for body %j and revokes nothing", async (body) => {
		expect((await revokeRoute(revokeRequest(body))).status).toBe(400);
		expect(clients.revokeOAuthClient).not.toHaveBeenCalled();
	});
});
