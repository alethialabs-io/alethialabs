// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E7: the SCIM connection and credential actions (app/server/actions/scim.ts).
//
// What is held here is the action's own half: who may act (PDP `manage_members`, then the `scim`
// entitlement for anything that issues a credential, but not for revoking or disconnecting, so a
// lapsed org can still shut SCIM off), that the provisioning domain is ALWAYS the addressed org,
// that a credential carries an expiry (a year by default), and how the plugin's refusals reach the
// admin. The plugin's server-only endpoints are stand-ins; the real plugin against real Postgres is
// tests/integration/scim-oauth.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	api: {} as Record<string, unknown>,
	entitled: true,
	activity: [] as unknown[][],
	/** The rows the action inserted (the connection's profile, #8652 Q1). */
	inserted: [] as unknown[],
	/** What the profile read answers for an existing connection. */
	profile: [] as unknown[],
}));

vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async () => ({ orgId: "org-1", userId: "user-1" })),
}));
vi.mock("@/lib/authz/entitlements", () => ({ getEntitlements: () => ({ scim: h.entitled }) }));
vi.mock("@/lib/auth", () => ({
	auth: {
		get api() {
			return h.api;
		},
	},
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: vi.fn().mockResolvedValue({ allowed: true }) }) }));
vi.mock("@/lib/authz/activity", () => ({
	recordActivity: (...args: unknown[]) => {
		h.activity.push(args);
	},
}));
vi.mock("@/lib/config/auth", () => ({ getAuthConfig: () => ({ baseURL: "https://console.example.test/" }) }));
vi.mock("@/lib/db", () => {
	// A select names its columns; the profile read selects `name`, the activity row read `id`.
	let columns: Record<string, unknown> = {};
	const chain = {
		select: (picked: Record<string, unknown>) => {
			columns = picked;
			return chain;
		},
		from: () => chain,
		where: () => chain,
		limit: async () => ("name" in columns ? h.profile : [{ id: "00000000-0000-4000-8000-000000000001" }]),
		insert: () => ({
			values: async (row: unknown) => {
				h.inserted.push(row);
			},
		}),
	};
	return { getServiceDb: () => chain };
});

import { APIError } from "better-auth/api";
import {
	createScimConnection,
	decommissionScimConnection,
	issueScimCredential,
	revokeScimCredential,
} from "@/app/server/actions/scim";
import { authorizeQuiet } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";

const CONNECTION = "ba_scim_connection_abc123";
const CREDENTIAL = "ba_scim_credential_def456";

/** What the plugin answers when it issues a credential. */
function issuedAnswer(expiresAt: Date) {
	return {
		connection: { connectionId: CONNECTION, provisioningDomainId: "org-1" },
		credential: { credentialId: CREDENTIAL, expiresAt, scopes: ["scim.users.read"], status: "active" },
		token: `${CREDENTIAL}.secret`,
	};
}

beforeEach(() => {
	h.entitled = true;
	h.activity = [];
	h.inserted = [];
	h.profile = [];
	h.api = {
		createSCIMManagedConnection: vi.fn(async ({ body }: { body: { expiresAt: Date } }) => issuedAnswer(body.expiresAt)),
		rotateSCIMManagedCredential: vi.fn(async ({ body }: { body: { expiresAt: Date } }) => issuedAnswer(body.expiresAt)),
		revokeSCIMManagedCredential: vi.fn(async () => ({ connection: {}, credentials: [] })),
		decommissionSCIMManagedConnection: vi.fn(async () => ({ decommission: { status: "complete" } })),
	};
});

/** The body the plugin endpoint `name` was last called with. */
function lastBody(name: string): Record<string, unknown> {
	const endpoint = h.api[name];
	if (!vi.isMockFunction(endpoint)) throw new Error(`${name} is not a mock`);
	const call = endpoint.mock.calls.at(-1)?.[0];
	if (typeof call !== "object" || call === null) throw new Error(`${name} was not called`);
	const body: unknown = Reflect.get(call, "body");
	if (typeof body !== "object" || body === null) throw new Error(`${name} had no body`);
	return { ...body };
}

describe("creating a connection", () => {
	it("binds it to the addressed org, expires it in a year by default, and shows the token once", async () => {
		const before = Date.now();
		const result = await createScimConnection({ name: "Okta" });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const body = lastBody("createSCIMManagedConnection");
		expect(body.provisioningDomainId).toBe("org-1");
		expect(body.actorId).toBe("user-1");
		expect(body.scopes).toEqual(["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"]);
		expect(String(body.creationRequestId).length).toBeGreaterThanOrEqual(16);
		const expiresAt = body.expiresAt;
		if (!(expiresAt instanceof Date)) throw new Error("expiresAt is not a Date");
		const days = (expiresAt.getTime() - before) / 86_400_000;
		expect(days).toBeGreaterThan(364.9);
		expect(days).toBeLessThan(365.1);
		expect(result.data).toMatchObject({
			connectionId: CONNECTION,
			credentialId: CREDENTIAL,
			token: `${CREDENTIAL}.secret`,
			endpoints: {
				baseUrl: "https://console.example.test/api/auth/scim/v2",
				tokenUrl: "https://console.example.test/api/auth/scim/oauth/token",
			},
		});
		expect(h.activity).toHaveLength(1);
	});

	it("stores the connection's name and mode beside it, and answers them with the secret (#8652 Q1)", async () => {
		const result = await createScimConnection({ name: "  Entra ID ", authMode: "oauth" });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(h.inserted).toEqual([{ connection_id: CONNECTION, org_id: "org-1", name: "Entra ID", auth_mode: "oauth" }]);
		expect(result.data).toMatchObject({ name: "Entra ID", authMode: "oauth" });
		// Activity names the connection as the admin does.
		expect(h.activity[0]?.[3]).toEqual({ resourceName: "Entra ID" });
	});

	it("defaults the mode to a bearer token, and refuses a connection with no name or an unknown mode", async () => {
		const bearer = await createScimConnection({ name: "Okta" });
		expect(bearer).toMatchObject({ ok: true, data: { authMode: "bearer" } });
		expect(await createScimConnection({ name: "   " })).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(await createScimConnection({ name: "x".repeat(81) })).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(await createScimConnection({ name: "Okta", authMode: "saml" as "bearer" })).toMatchObject({
			ok: false,
			error: { kind: "validation" },
		});
		expect(h.inserted).toHaveLength(1);
	});

	it("refuses an expiry beyond a year and an empty scope list", async () => {
		const long = await createScimConnection({ name: "Okta", expiresInDays: 400 });
		expect(long).toMatchObject({ ok: false, error: { kind: "validation" } });
		const none = await createScimConnection({ name: "Okta", scopes: [] });
		expect(none).toMatchObject({ ok: false, error: { kind: "validation" } });
	});

	it("refuses an org without the entitlement, and an instance without the plugin", async () => {
		h.entitled = false;
		expect(await createScimConnection({ name: "Okta" })).toMatchObject({ ok: false, error: { kind: "entitlement", feature: "scim" } });
		h.entitled = true;
		h.api = {};
		expect(await createScimConnection({ name: "Okta" })).toMatchObject({
			ok: false,
			error: { kind: "entitlement", message: "SCIM provisioning is not set up on this Alethia instance." },
		});
	});

	it("refuses someone who may not manage members", async () => {
		vi.mocked(authorizeQuiet).mockRejectedValueOnce(new ForbiddenError("manage_members", { type: "member" }));
		expect(await createScimConnection({ name: "Okta" })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(h.api.createSCIMManagedConnection).not.toHaveBeenCalled();
	});
});

describe("rotating, revoking and disconnecting", () => {
	it("issues a second credential for the addressed org's connection, named as it was set up", async () => {
		h.profile = [{ name: "Okta", authMode: "bearer" }];
		const result = await issueScimCredential({ connectionId: CONNECTION, expiresInDays: 30 });
		expect(result).toMatchObject({ ok: true, data: { name: "Okta", authMode: "bearer" } });
		expect(lastBody("rotateSCIMManagedCredential")).toMatchObject({ connectionId: CONNECTION, provisioningDomainId: "org-1" });
	});

	it("says the plugin's refusal of a third live credential in the console's words, naming the connection", async () => {
		h.profile = [{ name: "Okta", authMode: "bearer" }];
		h.api.rotateSCIMManagedCredential = vi.fn(async () => {
			throw new APIError("CONFLICT", { message: "Managed SCIM connection has reached its active credential limit" });
		});
		expect(await issueScimCredential({ connectionId: CONNECTION })).toMatchObject({
			ok: false,
			error: {
				kind: "conflict",
				message: "Okta already has two live credentials. Revoke one, then issue the new one. Nothing was issued.",
			},
		});
		// A connection made before names were stored is "This connection".
		h.profile = [];
		expect(await issueScimCredential({ connectionId: CONNECTION })).toMatchObject({
			ok: false,
			error: { kind: "conflict", message: expect.stringMatching(/^This connection already has two live credentials/) },
		});
	});

	it("answers an unknown connection as not found", async () => {
		h.api.revokeSCIMManagedCredential = vi.fn(async () => {
			throw new APIError("NOT_FOUND", { message: "Managed SCIM connection not found" });
		});
		expect(await revokeScimCredential({ connectionId: CONNECTION, credentialId: CREDENTIAL })).toMatchObject({
			ok: false,
			error: { kind: "not-found" },
		});
	});

	it("lets a lapsed org revoke and disconnect, never issue", async () => {
		h.entitled = false;
		expect(await revokeScimCredential({ connectionId: CONNECTION, credentialId: CREDENTIAL })).toEqual({
			ok: true,
			data: { revoked: true },
		});
		expect(lastBody("revokeSCIMManagedCredential")).toMatchObject({ provisioningDomainId: "org-1", credentialId: CREDENTIAL });
		expect(await decommissionScimConnection({ connectionId: CONNECTION })).toEqual({
			ok: true,
			data: { decommissioned: true },
		});
		expect(await issueScimCredential({ connectionId: CONNECTION })).toMatchObject({ ok: false, error: { kind: "entitlement" } });
	});

	it("refuses ids that are not the plugin's", async () => {
		expect(await revokeScimCredential({ connectionId: "x", credentialId: CREDENTIAL })).toMatchObject({
			ok: false,
			error: { kind: "validation" },
		});
	});
});
