// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E7): SCIM credentials and the OAuth 2.0 client-credentials mode (editions
// identity spec Q15, §9.3 item 4), against real Postgres and the real `@better-auth/scim` plugin.
//
//  * A managed credential issued BY THE PLUGIN authenticates at our token endpoint. That is the
//    proof that ee/src/scim/credentials.ts restates the plugin's digest rule correctly at the pinned
//    version: a plugin upgrade that changes it turns this file red.
//  * The client-credentials flow end to end: client id + secret (form body or HTTP Basic) → access
//    token → a SCIM request admitted as the connection; a wrong client id or secret is
//    `invalid_client`; a token is refused by SCIM the moment its credential is revoked.
//  * At most two live credentials per connection, every one with an expiry, scoped to the
//    organization that is the connection's provisioning domain.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const keys = ["ALETHIA_EDITION", "ALETHIA_LICENSE_ACTIVE", "SCIM_CREDENTIAL_HASH_SECRET"] as const;
	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.ALETHIA_LICENSE_ACTIVE = "true";
	process.env.SCIM_CREDENTIAL_HASH_SECRET = "it-scim-credential-hash-secret-0123456789abcdef";
	return { keys, previous };
});

vi.mock("@/lib/billing/seats", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/seats")>()),
	syncOrgSeats: async (): Promise<void> => {},
}));

import { getServiceDb } from "@/lib/db";
import { scimManagedCredential } from "@/lib/db/schema";
import { editionState } from "@/lib/enterprise";
import { describeIfDb } from "./db";
import {
	ALL_SCOPES,
	callServerEndpoint,
	createConnection,
	field,
	json,
	removeScimFixture,
	type ScimFixture,
	type ScimTestAuth,
	scimRequest,
	scimTestAuth,
	seedScimFixture,
} from "./scim-harness";

afterAll(() => {
	for (const key of h.keys) {
		const value = h.previous[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

let fx: ScimFixture;
let auth: ScimTestAuth;
let connection: { connectionId: string; credentialId: string; token: string };

/** A token request, as Entra sends it: form-encoded, the client in the body or in HTTP Basic. */
async function tokenRequest(form: Record<string, string>, basic?: { id: string; secret: string }): Promise<Response> {
	const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
	if (basic) headers.set("authorization", `Basic ${Buffer.from(`${basic.id}:${basic.secret}`).toString("base64")}`);
	return auth.handler(
		new Request("http://localhost:3000/api/auth/scim/oauth/token", {
			method: "POST",
			headers,
			body: new URLSearchParams(form).toString(),
		}),
	);
}

/** An access token for the connection's first credential. */
async function accessToken(): Promise<string> {
	const response = await tokenRequest({
		grant_type: "client_credentials",
		client_id: connection.connectionId,
		client_secret: connection.token,
	});
	const body = await json(response);
	expect(response.status).toBe(200);
	return field(body, "access_token");
}

describeIfDb("SCIM credentials and OAuth client credentials (enterprise edition)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		fx = await seedScimFixture("scim-oauth");
		auth = scimTestAuth();
		connection = await createConnection(auth, fx.orgId, fx.ownerId);
	});

	afterAll(async () => {
		if (fx) await removeScimFixture(fx);
	});

	it("stores the credential as a digest with a required expiry, never the token", async () => {
		const [row] = await getServiceDb()
			.select({ tokenDigest: scimManagedCredential.tokenDigest, expiresAt: scimManagedCredential.expiresAt })
			.from(scimManagedCredential)
			.where(eq(scimManagedCredential.credentialId, connection.credentialId));
		if (!row) throw new Error("no credential row");
		expect(row.tokenDigest).not.toContain(connection.token.split(".")[1] ?? "");
		expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
	});

	it("authenticates SCIM with the bearer credential itself", async () => {
		const response = await scimRequest(auth, connection.token, "GET", "/Users?count=1");
		expect(response.status).toBe(200);
	});

	it("issues an access token for the client credentials, which SCIM admits", async () => {
		const response = await tokenRequest({
			grant_type: "client_credentials",
			client_id: connection.connectionId,
			client_secret: connection.token,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		const body = await json(response);
		expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: ALL_SCOPES.join(" ") });
		const scim = await scimRequest(auth, field(body, "access_token"), "GET", "/Users?count=1");
		expect(scim.status).toBe(200);
	});

	it("accepts the client in HTTP Basic, and narrows to a requested scope", async () => {
		const response = await tokenRequest(
			{ grant_type: "client_credentials", scope: "scim.users.read" },
			{ id: connection.connectionId, secret: connection.token },
		);
		const body = await json(response);
		expect(response.status).toBe(200);
		expect(body).toMatchObject({ scope: "scim.users.read" });
		// A read-only token may read, and may not write.
		const read = await scimRequest(auth, field(body, "access_token"), "GET", "/Users?count=1");
		expect(read.status).toBe(200);
		const write = await scimRequest(auth, field(body, "access_token"), "POST", "/Users", {
			schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
			userName: `read-only@${fx.domain}`,
		});
		expect(write.status).toBe(403);
	});

	it("refuses a wrong client id, a wrong secret and another grant", async () => {
		const wrongId = await tokenRequest({
			grant_type: "client_credentials",
			client_id: "ba_scim_connection_someoneelse",
			client_secret: connection.token,
		});
		expect(wrongId.status).toBe(401);
		expect(await json(wrongId)).toMatchObject({ error: "invalid_client" });
		const wrongSecret = await tokenRequest(
			{ grant_type: "client_credentials" },
			{ id: connection.connectionId, secret: `${connection.credentialId}.wrong` },
		);
		expect(wrongSecret.status).toBe(401);
		expect(wrongSecret.headers.get("www-authenticate")).toContain("Basic");
		const password = await tokenRequest({ grant_type: "password", username: "a", password: "b" });
		expect(await json(password)).toMatchObject({ error: "unsupported_grant_type" });
	});

	it("holds at most two live credentials, and a revoked one ends its access tokens at once", async () => {
		const rotated = await callServerEndpoint(auth, "rotateSCIMManagedCredential", {
			connectionId: connection.connectionId,
			provisioningDomainId: fx.orgId,
			actorId: fx.ownerId,
			scopes: ALL_SCOPES,
			expiresAt: new Date(Date.now() + 30 * 86_400_000),
		});
		const second = field(rotated, "token");
		await expect(
			callServerEndpoint(auth, "rotateSCIMManagedCredential", {
				connectionId: connection.connectionId,
				provisioningDomainId: fx.orgId,
				actorId: fx.ownerId,
				scopes: ALL_SCOPES,
				expiresAt: new Date(Date.now() + 30 * 86_400_000),
			}),
		).rejects.toMatchObject({ statusCode: 409 });

		const issued = await accessToken();
		await callServerEndpoint(auth, "revokeSCIMManagedCredential", {
			connectionId: connection.connectionId,
			provisioningDomainId: fx.orgId,
			credentialId: connection.credentialId,
			actorId: fx.ownerId,
		});
		expect((await scimRequest(auth, issued, "GET", "/Users?count=1")).status).toBe(401);
		expect((await scimRequest(auth, connection.token, "GET", "/Users?count=1")).status).toBe(401);
		expect((await scimRequest(auth, second, "GET", "/Users?count=1")).status).toBe(200);
	});

	it("refuses another organization's connection by its domain", async () => {
		await expect(
			callServerEndpoint(auth, "revokeSCIMManagedCredential", {
				connectionId: connection.connectionId,
				provisioningDomainId: fx.otherOrgId,
				credentialId: connection.credentialId,
				actorId: fx.ownerId,
			}),
		).rejects.toMatchObject({ statusCode: 404 });
	});
});
