// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Unit tests for the SCIM module's decisions. The database is a fake that answers by the statement
// it is given (rendered with drizzle's own Postgres dialect), so each test states the rows a real
// database would hold and reads what the module did with them. The real-Postgres, real-plugin
// proofs are apps/console/tests/integration/scim-*.test.ts.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { isKeptUserPath, isUserMutation, minimalUserBody } from "./attributes";
import { scimCredentialSecret, scimRefusal } from "./config";
import { authenticateManagedToken, managedCredentialId, managedTokenDigest, parseScopes } from "./credentials";
import { crossedThreshold, expiryNotice, noticeIdentifier } from "./expiry";
import { emailDomain, providerDomains, resolveScimIdentity } from "./identity";
import { feature, hasActiveScimConnection } from "./index";
import { issueAccessToken, readTokenRequest, verifyAccessToken } from "./oauth";
import { deactivates, scimCompanionPlugin } from "./plugin";
import { isOwnerRole, nonPersonalMemberships, projectScimIdentity, type ProjectionDeps } from "./projection";
import type { ScimQueryRunner } from "./rows";

const dialect = new PgDialect();

/** One canned answer: the rows for the first statement whose text contains `match`. */
interface Canned {
	match: string;
	rows: unknown[] | ((params: unknown[]) => unknown[]);
}

/** A fake database answering canned rows, recording every statement it ran. */
function fakeDb(canned: Canned[]): ScimQueryRunner & { ran: { sql: string; params: unknown[] }[] } {
	const ran: { sql: string; params: unknown[] }[] = [];
	return {
		ran,
		execute: async (query: SQL) => {
			const rendered = dialect.sqlToQuery(query);
			ran.push({ sql: rendered.sql, params: rendered.params });
			const hit = canned.find((entry) => rendered.sql.includes(entry.match));
			if (!hit) return [];
			return typeof hit.rows === "function" ? hit.rows(rendered.params) : hit.rows;
		},
	};
}

const SECRET = "s".repeat(48);
const ORG = "0b8f5c1e-1111-4a4a-8a8a-000000000001";
const USER = "0b8f5c1e-2222-4a4a-8a8a-000000000002";
const CONNECTION = "ba_scim_connection_abc";
const CREDENTIAL = "ba_scim_credential_abc";
const TOKEN = `${CREDENTIAL}.secretpart`;

/** A live credential row, as the join in ./credentials answers it. */
function credentialRow(overrides: Record<string, unknown> = {}) {
	return {
		credential_id: CREDENTIAL,
		token_digest: managedTokenDigest(SECRET, TOKEN),
		serialized_scopes: JSON.stringify(["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"]),
		expires_at: new Date(Date.now() + 90 * 86_400_000),
		connection_id: CONNECTION,
		provisioning_domain_id: ORG,
		...overrides,
	};
}

describe("minimal attributes (F2)", () => {
	it("keeps only userName, name, displayName, emails, active and externalId on a create", () => {
		const body = minimalUserBody("POST", {
			schemas: [
				"urn:ietf:params:scim:schemas:core:2.0:User",
				"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User",
			],
			userName: "ada@example.com",
			externalId: "00u1",
			displayName: "Ada L",
			name: { givenName: "Ada", familyName: "Lovelace", middleName: "King", honorificPrefix: "Countess" },
			emails: [{ value: "ada@example.com", primary: true, type: "work", display: "Ada" }],
			active: true,
			title: "Engineer",
			phoneNumbers: [{ value: "+1 555", type: "work" }],
			addresses: [{ locality: "London" }],
			password: "hunter2",
			"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { department: "R&D" },
		});
		expect(body).toEqual({
			schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
			userName: "ada@example.com",
			externalId: "00u1",
			displayName: "Ada L",
			name: { givenName: "Ada", familyName: "Lovelace" },
			emails: [{ value: "ada@example.com", primary: true, type: "work" }],
			active: true,
		});
	});

	it("drops PATCH operations on attributes Alethia does not keep, and keeps the rest", () => {
		const body = minimalUserBody("PATCH", {
			schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
			Operations: [
				{ op: "replace", path: "title", value: "CTO" },
				{ op: "replace", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", value: "X" },
				{ op: "replace", path: "name.middleName", value: "K" },
				{ op: "replace", path: "name.givenName", value: "Ada" },
				{ op: "replace", path: 'emails[type eq "work"].value', value: "a@example.com" },
				{ op: "replace", path: "active", value: false },
				{ op: "replace", value: { title: "x", displayName: "Ada" } },
				{ op: "add", value: { phoneNumbers: [{ value: "1" }] } },
			],
		});
		expect(body).toEqual({
			schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
			Operations: [
				{ op: "replace", path: "name.givenName", value: "Ada" },
				{ op: "replace", path: 'emails[type eq "work"].value', value: "a@example.com" },
				{ op: "replace", path: "active", value: false },
				{ op: "replace", value: { displayName: "Ada" } },
			],
		});
	});

	it("reads a schema-qualified core path and a whole name value", () => {
		expect(isKeptUserPath("urn:ietf:params:scim:schemas:core:2.0:User:userName")).toBe(true);
		expect(isKeptUserPath("name")).toBe(true);
		expect(isKeptUserPath("roles")).toBe(false);
		expect(minimalUserBody("PATCH", { Operations: [{ op: "replace", path: "name", value: { middleName: "x" } }] })).toEqual({
			Operations: [],
		});
	});

	it("applies only to User mutations", () => {
		expect(isUserMutation("POST", "/api/auth/scim/v2/Users")).toBe(true);
		expect(isUserMutation("PATCH", "/api/auth/scim/v2/Users/abc")).toBe(true);
		expect(isUserMutation("POST", "/api/auth/scim/v2/Groups")).toBe(false);
		expect(isUserMutation("GET", "/api/auth/scim/v2/Users/abc")).toBe(false);
		expect(minimalUserBody("DELETE", { a: 1 })).toEqual({ a: 1 });
		expect(minimalUserBody("PATCH", "not-json")).toBe("not-json");
	});
});

describe("instance secret", () => {
	it("is off unset or short, on at 32 characters", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(scimCredentialSecret({})).toBeNull();
		expect(scimCredentialSecret({ SCIM_CREDENTIAL_HASH_SECRET: "short" })).toBeNull();
		expect(scimCredentialSecret({ SCIM_CREDENTIAL_HASH_SECRET: "x".repeat(32) })).toBe("x".repeat(32));
	});

	it("refuses in the SCIM error shape", () => {
		const refusal = scimRefusal("CONFLICT", "no");
		expect(refusal.statusCode).toBe(409);
		expect(refusal.body).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "409", detail: "no" });
	});
});

describe("identity resolution (Q16)", () => {
	const verified = { match: "from sso_provider", rows: [{ domain: "example.com, Example.org" }] };

	it("reads domains from a comma list and addresses", () => {
		expect(providerDomains(" A.com,b.com ,")).toEqual(["a.com", "b.com"]);
		expect(emailDomain("x@Ex.com")).toBe("ex.com");
		expect(emailDomain("nope")).toBeNull();
	});

	it("creates a user in a verified domain with no account", async () => {
		const db = fakeDb([verified]);
		await expect(resolveScimIdentity({ db, scimEntitled: async () => true }, ORG, "new@example.org")).resolves.toEqual({
			action: "create",
		});
	});

	it("links an existing account in a verified domain without managing its profile", async () => {
		const db = fakeDb([verified, { match: 'from "user"', rows: [{ id: USER }] }]);
		await expect(resolveScimIdentity({ db, scimEntitled: async () => true }, ORG, "Ada@Example.com")).resolves.toEqual({
			action: "link",
			userId: USER,
			profile: "preserve",
		});
	});

	it("refuses an address outside the verified domains", async () => {
		const db = fakeDb([verified]);
		await expect(resolveScimIdentity({ db, scimEntitled: async () => true }, ORG, "a@evil.test")).rejects.toMatchObject({
			statusCode: 403,
		});
	});

	it("refuses a new identity for an organization without the entitlement", async () => {
		const db = fakeDb([verified]);
		await expect(resolveScimIdentity({ db, scimEntitled: async () => false }, ORG, "a@example.com")).rejects.toMatchObject({
			statusCode: 403,
		});
		expect(db.ran).toHaveLength(0);
	});
});

describe("managed credentials", () => {
	it("parses the token and its scopes", () => {
		expect(managedCredentialId(TOKEN)).toBe(CREDENTIAL);
		expect(managedCredentialId("eyJhbGciOi.x.y")).toBeNull();
		expect(parseScopes('["scim.users.read","bogus"]')).toEqual(["scim.users.read"]);
		expect(parseScopes("not json")).toEqual([]);
		expect(parseScopes('{"a":1}')).toEqual([]);
	});

	it("authenticates a token whose digest matches a live credential, and nothing else", async () => {
		const db = fakeDb([{ match: "from scim_managed_credential", rows: [credentialRow()] }]);
		await expect(authenticateManagedToken(db, SECRET, TOKEN)).resolves.toMatchObject({
			credentialId: CREDENTIAL,
			connectionId: CONNECTION,
			provisioningDomainId: ORG,
		});
		await expect(authenticateManagedToken(db, SECRET, `${CREDENTIAL}.other`)).resolves.toBeNull();
		await expect(authenticateManagedToken(db, "t".repeat(48), TOKEN)).resolves.toBeNull();
		await expect(authenticateManagedToken(fakeDb([]), SECRET, TOKEN)).resolves.toBeNull();
	});
});

describe("OAuth client credentials (§9.3 item 4)", () => {
	const live = () => fakeDb([{ match: "from scim_managed_credential", rows: [credentialRow()] }]);
	const request = (overrides: Partial<ReturnType<typeof readTokenRequest>> = {}) => ({
		grantType: "client_credentials",
		clientId: CONNECTION,
		clientSecret: TOKEN,
		scope: undefined,
		basic: false,
		...overrides,
	});

	it("reads the client from the form body or from HTTP Basic", () => {
		expect(readTokenRequest({ grant_type: "client_credentials", client_id: "a", client_secret: "b" }, undefined)).toEqual({
			grantType: "client_credentials",
			clientId: "a",
			clientSecret: "b",
			scope: undefined,
			basic: false,
		});
		const basic = new Headers({ authorization: `Basic ${Buffer.from(`${CONNECTION}:${TOKEN}`).toString("base64")}` });
		expect(readTokenRequest({ grant_type: "client_credentials" }, basic)).toMatchObject({
			clientId: CONNECTION,
			clientSecret: TOKEN,
			basic: true,
		});
	});

	it("issues a token that the SCIM verifier accepts for the connection", async () => {
		const db = live();
		const issued = await issueAccessToken(db, SECRET, request());
		if (!("access_token" in issued)) throw new Error(`expected a token, got ${issued.error}`);
		expect(issued.token_type).toBe("Bearer");
		expect(issued.expires_in).toBe(3600);
		const verified = await verifyAccessToken(db, SECRET, issued.access_token);
		expect(verified).toMatchObject({
			// The managed id is the plugin's own namespace; an access token is admitted as the OAuth one.
			connection: { id: `oauth_${CONNECTION}`, provisioningDomainId: ORG },
			credentialId: CREDENTIAL,
			scopes: ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"],
		});
	});

	it("narrows to the requested scope and refuses one not granted", async () => {
		const narrowed = await issueAccessToken(live(), SECRET, request({ scope: "scim.users.read" }));
		expect(narrowed).toMatchObject({ scope: "scim.users.read" });
		const db = fakeDb([
			{ match: "from scim_managed_credential", rows: [credentialRow({ serialized_scopes: '["scim.users.read"]' })] },
		]);
		await expect(issueAccessToken(db, SECRET, request({ scope: "scim.users.write" }))).resolves.toMatchObject({
			status: 400,
			error: "invalid_scope",
		});
	});

	it("refuses a wrong grant, a wrong client id and a wrong secret", async () => {
		await expect(issueAccessToken(live(), SECRET, request({ grantType: "password" }))).resolves.toMatchObject({
			error: "unsupported_grant_type",
		});
		await expect(issueAccessToken(live(), SECRET, request({ grantType: undefined }))).resolves.toMatchObject({
			error: "invalid_request",
		});
		await expect(issueAccessToken(live(), SECRET, request({ clientId: "ba_scim_connection_other" }))).resolves.toMatchObject({
			status: 401,
			error: "invalid_client",
		});
		await expect(issueAccessToken(live(), SECRET, request({ clientSecret: `${CREDENTIAL}.wrong` }))).resolves.toMatchObject({
			error: "invalid_client",
		});
	});

	it("never outlives its credential, and dies with it", async () => {
		const soon = new Date(Date.now() + 10 * 60_000);
		const db = fakeDb([{ match: "from scim_managed_credential", rows: [credentialRow({ expires_at: soon })] }]);
		const issued = await issueAccessToken(db, SECRET, request());
		if (!("access_token" in issued)) throw new Error("expected a token");
		expect(issued.expires_in).toBeLessThanOrEqual(600);
		// Revoked: the credential is no longer live, so the token no longer verifies.
		await expect(verifyAccessToken(fakeDb([]), SECRET, issued.access_token)).resolves.toBeNull();
		await expect(verifyAccessToken(db, "t".repeat(48), issued.access_token)).resolves.toBeNull();
		await expect(verifyAccessToken(db, SECRET, "not-a-jwt")).resolves.toBeNull();
	});
});

describe("projection onto memberships (§5)", () => {
	/** A projection whose database holds the given sources and member row. */
	function setup(sources: { active: boolean }[], member: { role: string; status: string } | null, otherMemberships = 0) {
		const db = fakeDb([
			{ match: "from scim_user su", rows: sources },
			{ match: "select role, status from member", rows: member ? [member] : [] },
			{ match: "count(*)::int as n", rows: [{ n: otherMemberships }] },
			{ match: "delete from session", rows: [{ id: "s1" }] },
		]);
		type Outcome<T> = { ok: true; value: T } | { ok: false; refusal: { kind: "not-found" | "invalid" | "conflict"; message: string } };
		const ok = <T>(value: T): Promise<Outcome<T>> => Promise.resolve({ ok: true, value });
		const members = {
			provisionMember: vi.fn(() => ok({ memberId: "m", created: true })),
			setMemberSuspended: vi.fn(() => ok({ changed: true })),
			removeMember: vi.fn(() => ok({ removed: true as const })),
			addTeamMember: vi.fn(() => ok({ added: true })),
			removeTeamMember: vi.fn(() => ok({ removed: true })),
			setMemberRole: vi.fn(() => ok({ previousRole: "member", changed: true })),
		};
		const deps: ProjectionDeps = { db, members, scimEntitled: async () => true };
		return { db, members, deps };
	}

	it("provisions an active identity with no membership as a member", async () => {
		const { members, deps } = setup([{ active: true }], null);
		await expect(projectScimIdentity(deps, ORG, USER)).resolves.toBe("provisioned");
		expect(members.provisionMember).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, userId: USER, role: "member" }));
	});

	it("reactivates a suspended member, and leaves an active one", async () => {
		const suspended = setup([{ active: false }, { active: true }], { role: "member", status: "suspended" });
		await expect(projectScimIdentity(suspended.deps, ORG, USER)).resolves.toBe("reactivated");
		expect(suspended.members.setMemberSuspended).toHaveBeenCalledWith(expect.objectContaining({ suspended: false }));
		const active = setup([{ active: true }], { role: "member", status: "active" });
		await expect(projectScimIdentity(active.deps, ORG, USER)).resolves.toBe("unchanged");
	});

	it("gives no access while the organization is lapsed", async () => {
		const { members, deps } = setup([{ active: true }], null);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(projectScimIdentity({ ...deps, scimEntitled: async () => false }, ORG, USER)).resolves.toBe(
			"skipped-lapsed",
		);
		expect(members.provisionMember).not.toHaveBeenCalled();
	});

	it("suspends a deactivated identity and revokes sessions when it has no other membership", async () => {
		const { db, members, deps } = setup([{ active: false }], { role: "member", status: "active" }, 0);
		await expect(projectScimIdentity(deps, ORG, USER)).resolves.toBe("suspended");
		expect(members.setMemberSuspended).toHaveBeenCalledWith(expect.objectContaining({ suspended: true }));
		expect(db.ran.some((statement) => statement.sql.includes("delete from session"))).toBe(true);
	});

	it("keeps sessions of someone active in another organization (Q17)", async () => {
		const { db, deps } = setup([{ active: false }], { role: "member", status: "active" }, 1);
		await expect(projectScimIdentity(deps, ORG, USER)).resolves.toBe("suspended");
		expect(db.ran.some((statement) => statement.sql.includes("delete from session"))).toBe(false);
	});

	it("removes the membership when no source remains, keeping the user", async () => {
		const { db, members, deps } = setup([], { role: "member", status: "active" });
		await expect(projectScimIdentity(deps, ORG, USER)).resolves.toBe("removed");
		expect(members.removeMember).toHaveBeenCalled();
		expect(db.ran.some((statement) => statement.sql.includes('delete from "user"'))).toBe(false);
	});

	it("does nothing for an identity that holds no membership and asks for none", async () => {
		const { members, deps } = setup([], null);
		await expect(projectScimIdentity(deps, ORG, USER)).resolves.toBe("unchanged");
		expect(members.removeMember).not.toHaveBeenCalled();
	});

	it("reports a lifecycle refusal without throwing or revoking sessions", async () => {
		const { db, members, deps } = setup([{ active: false }], { role: "owner", status: "active" });
		vi.spyOn(console, "warn").mockImplementation(() => {});
		members.setMemberSuspended.mockImplementation(() =>
			Promise.resolve({ ok: false, refusal: { kind: "conflict", message: "The owner can't be suspended." } }),
		);
		await expect(projectScimIdentity(deps, ORG, USER)).resolves.toBe("refused");
		expect(db.ran.some((statement) => statement.sql.includes("delete from session"))).toBe(false);
	});

	it("does not count an organization the person owns alone (their sign-up primary org)", async () => {
		const db = fakeDb([{ match: "count(*)::int as n", rows: [{ n: 0 }] }]);
		await expect(nonPersonalMemberships(db, USER, { activeOnly: true, excludeOrganizationId: ORG })).resolves.toBe(0);
		const statement = db.ran[0]?.sql ?? "";
		expect(statement).toContain("'owner' = any(string_to_array(replace(m.role, ' ', ''), ','))");
		expect(statement).toContain("o.user_id <> m.user_id");
	});

	it("knows an owner role in a comma list", () => {
		expect(isOwnerRole("owner")).toBe(true);
		expect(isOwnerRole("admin, owner")).toBe(true);
		expect(isOwnerRole("member")).toBe(false);
	});
});

describe("owner immunity: what deactivates (Q18)", () => {
	it("reads DELETE, PUT active=false and PATCH active=false, in Entra's spelling too", () => {
		expect(deactivates("DELETE", undefined)).toBe(true);
		expect(deactivates("PUT", { active: false })).toBe(true);
		expect(deactivates("PUT", { active: true })).toBe(false);
		expect(deactivates("PATCH", { Operations: [{ op: "Replace", path: "active", value: "False" }] })).toBe(true);
		expect(deactivates("PATCH", { Operations: [{ op: "replace", value: { active: false } }] })).toBe(true);
		expect(deactivates("PATCH", { Operations: [{ op: "replace", path: "displayName", value: "x" }] })).toBe(false);
		expect(deactivates("PATCH", { Operations: [{ op: "remove", path: "active" }] })).toBe(false);
		expect(deactivates("GET", {})).toBe(false);
	});
});

describe("the companion plugin's database hooks", () => {
	/** The companion's `databaseHooks`, from its `init`. */
	async function hooks() {
		const plugin = scimCompanionPlugin({
			db: Object.create(null),
			members: Object.create(null),
			identityGroups: Object.create(null),
			scimEntitled: async () => true,
			secret: SECRET,
		});
		const init = plugin.init;
		if (!init) throw new Error("the companion plugin has no init");
		const result = await Reflect.apply(init, undefined, [Object.create(null)]);
		return Reflect.get(Reflect.get(Object(result), "options"), "databaseHooks");
	}

	it("vetoes the plugin's own session sweep inside a SCIM request, and nowhere else (Q17)", async () => {
		const before = Reflect.get(Reflect.get(Reflect.get(await hooks(), "session"), "delete"), "before");
		await expect(before({ id: "s" }, { path: "/scim/v2/Users/:userId" })).resolves.toBe(false);
		await expect(before({ id: "s" }, { path: "/sign-out" })).resolves.toBeUndefined();
		await expect(before({ id: "s" }, null)).resolves.toBeUndefined();
	});

	it("never lets SCIM write an email, and drops the name without a single-membership record (Q16)", async () => {
		const before = Reflect.get(Reflect.get(Reflect.get(await hooks(), "user"), "update"), "before");
		await expect(before({ email: "new@x.test", name: "N" }, { path: "/scim/v2/Users", context: {} })).resolves.toEqual({
			data: { email: undefined, emailVerified: undefined, name: undefined },
		});
		await expect(before({ email: "new@x.test" }, { path: "/update-user", context: {} })).resolves.toBeUndefined();
	});
});

describe("credential expiry notices (Q15)", () => {
	const now = new Date("2027-01-01T00:00:00Z");
	const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000);

	it("crosses 30 days, then 7, and nothing after expiry", () => {
		expect(crossedThreshold(inDays(45), now)).toBeNull();
		expect(crossedThreshold(inDays(30), now)).toBe(30);
		expect(crossedThreshold(inDays(8), now)).toBe(30);
		expect(crossedThreshold(inDays(7), now)).toBe(7);
		expect(crossedThreshold(inDays(0.5), now)).toBe(7);
		expect(crossedThreshold(inDays(-1), now)).toBeNull();
	});

	it("names the connection, its expiry as the console writes it, and where to rotate (#8652 Q12)", () => {
		const notice = expiryNotice(
			{ credentialId: CREDENTIAL, organizationId: ORG, expiresAt: inDays(7), connectionName: "Okta", organizationSlug: "acme" },
			now,
		);
		expect(notice.title).toBe("Okta's SCIM credential expires in 7 days");
		expect(notice.summary).toContain("expires on 8 Jan 2027");
		expect(notice.summary).toContain("issue a new credential, give it to Okta, then revoke the old one");
		// The credential's id is not a thing an owner can act on; the page is.
		expect(notice.summary).not.toContain(CREDENTIAL);
		expect(notice.link).toBe("/acme/~/settings/sso#scim");
		expect(noticeIdentifier(CREDENTIAL, 7)).toBe(`scim-credential-expiry:${CREDENTIAL}:7`);
	});

	it("says your identity provider for a connection that was never named, and links nowhere without a slug", () => {
		const notice = expiryNotice(
			{ credentialId: CREDENTIAL, organizationId: ORG, expiresAt: inDays(1), connectionName: null, organizationSlug: null },
			now,
		);
		expect(notice.title).toBe("A SCIM credential expires in 1 day");
		expect(notice.summary).toContain("your identity provider can no longer add or remove members");
		expect(notice.link).toBeUndefined();
	});
});

describe("just-in-time provisioning while SCIM is connected (Q19)", () => {
	it("asks for an active connection of the organization", async () => {
		const db = fakeDb([{ match: "from scim_managed_connection", rows: [{ "?column?": 1 }] }]);
		await expect(hasActiveScimConnection(db, ORG)).resolves.toBe(true);
		expect(db.ran[0]?.params).toContain(ORG);
		await expect(hasActiveScimConnection(fakeDb([]), ORG)).resolves.toBe(false);
	});

	it("allows it while SCIM is off on the instance, and forbids it while a connection is active", async () => {
		const previous = process.env.SCIM_CREDENTIAL_HASH_SECRET;
		const connected = fakeDb([{ match: "from scim_managed_connection", rows: [{ "?column?": 1 }] }]);
		const ctx = { core: { db: connected } };
		const predicate = feature.jitAllowed;
		if (!predicate) throw new Error("the scim entry provides no just-in-time predicate");
		try {
			delete process.env.SCIM_CREDENTIAL_HASH_SECRET;
			await expect(Reflect.apply(predicate, undefined, [ctx])(ORG)).resolves.toBe(true);
			process.env.SCIM_CREDENTIAL_HASH_SECRET = SECRET;
			await expect(Reflect.apply(predicate, undefined, [ctx])(ORG)).resolves.toBe(false);
		} finally {
			if (previous === undefined) delete process.env.SCIM_CREDENTIAL_HASH_SECRET;
			else process.env.SCIM_CREDENTIAL_HASH_SECRET = previous;
		}
	});
});

describe("the registry entry", () => {
	it("is built and mounts nothing while the instance secret is unset", () => {
		const previous = process.env.SCIM_CREDENTIAL_HASH_SECRET;
		delete process.env.SCIM_CREDENTIAL_HASH_SECRET;
		try {
			expect(feature.built).toBe(true);
			expect(feature.id).toBe("scim");
			// Neither argument is read when the secret is unset.
			expect(feature.authPlugins(Object.create(null), Object.create(null))).toEqual([]);
		} finally {
			if (previous !== undefined) process.env.SCIM_CREDENTIAL_HASH_SECRET = previous;
		}
	});
});
