// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E7): SCIM provisioning in the ENTERPRISE edition, against real Postgres, through
// the enterprise module's own plugins (./scim-harness).
//
// Three groups of cases:
//
//  1. The plugin's Okta and Entra conformance cases (`@better-auth/scim` 1.7.29,
//     `scim-okta-conformance.test.ts` and `scim-entra-conformance.test.ts`), translated onto our
//     instance: Okta's SPEC test R1-R12, its CRUD wire sequence and its reassignment after
//     deactivation; Entra's PATCH attribute mappings. Two translations are deliberate and stated
//     where they apply: every address is in the organization's VERIFIED domain (Q16), and an
//     attribute Alethia does not keep (phone numbers, addresses, roles, entitlements) is accepted
//     and not stored, so where the plugin's own case reads it back ours reads its absence (F2).
//  2. The projection onto memberships (spec §5): create gives a `member` membership with its grant
//     and a seat reconciliation; deactivation suspends and revokes sessions only without another
//     active membership (Q17); DELETE removes the membership and keeps the user; owners are immune
//     with a 409 and a `detail` (Q18); an address outside the verified domains is refused (Q16).
//  3. What SCIM may change about a person (Q16): never the email, the name only while this is their
//     only organization; and F2 read back from the stored row.
//
// The seat reconciliation is the one stub (`lib/billing/seats` is a Stripe call); the member
// lifecycle, the grant writes, the activity log and the plugin are real.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const keys = ["ALETHIA_EDITION", "ALETHIA_LICENSE_ACTIVE", "SCIM_CREDENTIAL_HASH_SECRET"] as const;
	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	// Before ANY import: the edition and its plugins are decided on the first read of lib/enterprise.
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.ALETHIA_LICENSE_ACTIVE = "true";
	process.env.SCIM_CREDENTIAL_HASH_SECRET = "it-scim-credential-hash-secret-0123456789abcdef";
	return { keys, previous, seatSyncs: [] as string[] };
});

vi.mock("@/lib/billing/seats", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/billing/seats")>()),
	syncOrgSeats: async (orgId: string): Promise<void> => {
		h.seatSyncs.push(orgId);
	},
}));

import { seedAuthz } from "@/lib/authz/seed";
import { getServiceDb } from "@/lib/db";
import { grants, member, organization, scimUser, session, user } from "@/lib/db/schema";
import { editionState } from "@/lib/enterprise";
import { describeIfDb } from "./db";
import {
	createConnection,
	field,
	json,
	removeScimFixture,
	SCIM_ERROR_SCHEMA,
	SCIM_LIST_SCHEMA,
	SCIM_PATCH_SCHEMA,
	SCIM_USER_SCHEMA,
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

const db = () => getServiceDb();

let fx: ScimFixture;
/** Organizations a case created outside the fixture, removed after it. */
const soloOrgs: string[] = [];
let auth: ScimTestAuth;
let token: string;

/** One SCIM request with the connection's credential. */
const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown) =>
	scimRequest(auth, token, method, path, body);

/** An address in the fixture's verified domain. */
const at = (local: string) => `${local}@${fx.domain}`;

/** Creates a User and answers its SCIM id and Alethia user id. */
async function createUser(body: Record<string, unknown>): Promise<{ id: string; userId: string; body: unknown }> {
	const response = await call("POST", "/Users", { schemas: [SCIM_USER_SCHEMA], ...body });
	const created = await json(response);
	expect(response.status).toBe(201);
	const id = field(created, "id");
	const [row] = await db().select({ userId: scimUser.userId }).from(scimUser).where(eq(scimUser.id, id));
	if (!row) throw new Error("the plugin answered 201 and stored no scim_user row");
	return { id, userId: row.userId, body: created };
}

/** A PATCH of a User. */
const patchUser = (id: string, operations: unknown[]) =>
	call("PATCH", `/Users/${id}`, { schemas: [SCIM_PATCH_SCHEMA], Operations: operations });

/** The person's member row in the fixture's organization, or null. */
async function membership(userId: string, orgId = fx.orgId) {
	const [row] = await db()
		.select({ role: member.role, status: member.status })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
	return row ?? null;
}

/** How many grants the person holds in the fixture's organization. */
async function grantCount(userId: string): Promise<number> {
	const rows = await db()
		.select({ id: grants.id })
		.from(grants)
		.where(and(eq(grants.org_id, fx.orgId), eq(grants.principal_id, userId)));
	return rows.length;
}

/** A live session row for the person. */
async function giveSession(userId: string): Promise<void> {
	await db()
		.insert(session)
		.values({ userId, token: `it-scim-${randomUUID()}`, expiresAt: new Date(Date.now() + 86_400_000) });
}

/** How many sessions the person has. */
async function sessionCount(userId: string): Promise<number> {
	return (await db().select({ id: session.id }).from(session).where(eq(session.userId, userId))).length;
}

describeIfDb("SCIM provisioning (enterprise edition)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		await seedAuthz();
		fx = await seedScimFixture("scim-prov");
		auth = scimTestAuth();
		({ token } = await createConnection(auth, fx.orgId, fx.ownerId));
	});

	afterAll(async () => {
		if (soloOrgs.length > 0) {
			await db().delete(member).where(inArray(member.organizationId, soloOrgs));
			await db().delete(organization).where(inArray(organization.id, soloOrgs));
		}
		if (fx) await removeScimFixture(fx);
	});

	// ── 1a. Okta SCIM 2.0 SPEC test (R1-R12) ─────────────────────────────────────────────────────

	describe("Okta SCIM 2.0 SPEC test", () => {
		let seededId = "";
		let idUserOne = "";
		const randomUsername = () => at("jordan.rivera");

		beforeAll(async () => {
			seededId = (
				await createUser({
					userName: at("morgan.chen"),
					name: { givenName: "Morgan", familyName: "Chen" },
					emails: [{ value: at("morgan.chen"), type: "work", primary: true }],
					displayName: "Morgan Chen",
					active: true,
				})
			).id;
		});

		it("R1 — lists Users as a ListResponse", async () => {
			const response = await call("GET", "/Users?count=1&startIndex=1");
			const body = await json(response);
			expect(response.status).toBe(200);
			expect(body).toMatchObject({ schemas: [SCIM_LIST_SCHEMA], startIndex: 1, itemsPerPage: 1 });
			expect(Reflect.get(Object(body), "Resources")).toHaveLength(1);
		});

		it("R2 — gets Users/{id}", async () => {
			const response = await call("GET", `/Users/${seededId}`);
			expect(response.status).toBe(200);
			expect(await json(response)).toMatchObject({ id: seededId, userName: at("morgan.chen"), active: true });
		});

		it("R3 — finds no User for an unknown userName", async () => {
			const response = await call("GET", `/Users?filter=${encodeURIComponent(`userName eq "invalid-${fx.run}@example.test"`)}`);
			expect(response.status).toBe(200);
			expect(await json(response)).toMatchObject({ totalResults: 0 });
		});

		it("R4 — answers an invalid User id with 404", async () => {
			const response = await call("GET", "/Users/00000000000000000000");
			expect(response.status).toBe(404);
			expect(await json(response)).toMatchObject({ schemas: [SCIM_ERROR_SCHEMA], status: "404" });
		});

		it("R5 — the random user does not exist yet", async () => {
			const response = await call("GET", `/Users?filter=${encodeURIComponent(`userName eq "${randomUsername()}"`)}`);
			expect(await json(response)).toMatchObject({ totalResults: 0 });
		});

		it("R6 — creates a user with realistic values", async () => {
			const created = await createUser({
				userName: randomUsername(),
				name: { givenName: "Jordan", familyName: "Rivera" },
				emails: [{ value: randomUsername(), type: "work", primary: true }],
				active: true,
			});
			idUserOne = created.id;
			expect(created.body).toMatchObject({ active: true, userName: randomUsername(), name: { givenName: "Jordan", familyName: "Rivera" } });
		});

		it("R7 — the user was created", async () => {
			const response = await call("GET", `/Users/${idUserOne}`);
			expect(await json(response)).toMatchObject({ userName: randomUsername(), name: { familyName: "Rivera" } });
		});

		it("R8 — refuses to recreate the same user with 409", async () => {
			const response = await call("POST", "/Users", {
				schemas: [SCIM_USER_SCHEMA],
				userName: randomUsername(),
				emails: [{ value: randomUsername(), type: "work", primary: true }],
			});
			expect(response.status).toBe(409);
		});

		it("R9 — matches userName without regard to case", async () => {
			const response = await call(
				"GET",
				`/Users?filter=${encodeURIComponent(`userName eq "${randomUsername().toUpperCase()}"`)}`,
			);
			expect(await json(response)).toMatchObject({ totalResults: 1, Resources: [{ userName: randomUsername() }] });
		});

		it("R10 — serves the Groups endpoint", async () => {
			const response = await call("GET", "/Groups?count=1&startIndex=1");
			expect(response.status).toBe(200);
		});

		it("R11 — answers a bad token with 401", async () => {
			const response = await scimRequest(auth, "not-a-token", "GET", "/Users?count=1");
			expect(response.status).toBe(401);
			expect(await json(response)).toMatchObject({ status: "401" });
		});

		it("R12 — answers an unknown id with 404, and Basic credentials with 401", async () => {
			const response = await call("GET", "/Users/00919288221112222");
			expect(response.status).toBe(404);
			const basic = await scimRequest(auth, token, "GET", "/Users", undefined, `Basic ${Buffer.from("a:b").toString("base64")}`);
			expect(basic.status).toBe(401);
		});
	});

	// ── 1b. Okta CRUD wire sequence, with what each step does to the membership ──────────────────

	describe("Okta SCIM 2.0 CRUD sequence, projected onto the membership", () => {
		it("creates, replaces, deactivates, reactivates and deactivates a user", async () => {
			const email = at("riley.ortiz");
			const seatsBefore = h.seatSyncs.filter((id) => id === fx.orgId).length;
			const created = await createUser({
				userName: email,
				externalId: `okta-${fx.run}-riley`,
				name: { givenName: "Riley", familyName: "Ortiz" },
				emails: [{ value: email, type: "work", primary: true }],
				active: true,
			});
			// Create → a `member` membership with its grant, and a seat reconciliation (§5; §9.3 item 3:
			// never refused over the contract).
			expect(await membership(created.userId)).toEqual({ role: "member", status: "active" });
			expect(await grantCount(created.userId)).toBeGreaterThan(0);
			expect(h.seatSyncs.filter((id) => id === fx.orgId).length).toBeGreaterThan(seatsBefore);

			const filtered = await call("GET", `/Users?filter=${encodeURIComponent(`userName eq "${email}"`)}`);
			expect(await json(filtered)).toMatchObject({ Resources: [{ id: created.id }] });

			const put = await call("PUT", `/Users/${created.id}`, {
				schemas: [SCIM_USER_SCHEMA],
				userName: email,
				externalId: `okta-${fx.run}-riley`,
				name: { givenName: "Rileyupdate", familyName: "Ortiz" },
				emails: [{ value: email, type: "work", primary: true }],
				active: true,
			});
			expect(put.status).toBe(200);
			expect(await json(put)).toMatchObject({ name: { givenName: "Rileyupdate" } });

			await giveSession(created.userId);
			const deactivate = await patchUser(created.id, [{ op: "replace", value: { active: false } }]);
			expect(deactivate.status).toBe(200);
			expect(await json(deactivate)).toMatchObject({ active: false });
			// Deactivate → suspended, its grants revoked, and (no other membership) its sessions (Q17).
			expect(await membership(created.userId)).toEqual({ role: "member", status: "suspended" });
			expect(await grantCount(created.userId)).toBe(0);
			expect(await sessionCount(created.userId)).toBe(0);

			const reactivate = await patchUser(created.id, [{ op: "replace", value: { active: true } }]);
			expect(await json(reactivate)).toMatchObject({ active: true });
			expect(await membership(created.userId)).toEqual({ role: "member", status: "active" });
			expect(await grantCount(created.userId)).toBeGreaterThan(0);

			const again = await patchUser(created.id, [{ op: "replace", path: "active", value: false }]);
			expect(await json(again)).toMatchObject({ active: false });
			expect(await membership(created.userId)).toEqual({ role: "member", status: "suspended" });
		});
	});

	describe("Okta SCIM 2.0 reassignment after deactivation", () => {
		it("reprovisions the inactive user when Okta POSTs the same externalId, and reactivates the member", async () => {
			const email = at("casey.lee");
			const externalId = `okta-${fx.run}-casey`;
			const created = await createUser({ userName: email, externalId, emails: [{ value: email, primary: true }] });
			await patchUser(created.id, [{ op: "replace", path: "active", value: false }]);
			expect(await membership(created.userId)).toMatchObject({ status: "suspended" });

			const again = await call("POST", "/Users", {
				schemas: [SCIM_USER_SCHEMA],
				userName: email,
				externalId,
				emails: [{ value: email, primary: true }],
				active: true,
			});
			expect(again.status).toBe(201);
			expect(await json(again)).toMatchObject({ id: created.id, active: true });
			expect(await membership(created.userId)).toEqual({ role: "member", status: "active" });

			const duplicate = await call("POST", "/Users", {
				schemas: [SCIM_USER_SCHEMA],
				userName: email,
				externalId,
				emails: [{ value: email, primary: true }],
			});
			expect(duplicate.status).toBe(409);
		});
	});

	// ── 1c. Entra PATCH attribute mappings (F2-adapted) ───────────────────────────────────────────

	describe("SCIM User PATCH against Microsoft Entra ID attribute mappings", () => {
		it("applies the kept operation bundled with a dropped phone number, and stores no phone number", async () => {
			const created = await createUser({ userName: at("bundled-phone"), name: { givenName: "Ada", familyName: "Lovelace" } });
			const response = await patchUser(created.id, [
				{ op: "Replace", path: 'phoneNumbers[type eq "work"].value', value: "+1-555-0100" },
				{ op: "Replace", path: "name.familyName", value: "King" },
			]);
			const patched = await json(response);
			expect(response.status).toBe(200);
			expect(patched).toMatchObject({ name: { familyName: "King" } });
			expect(Reflect.get(Object(patched), "phoneNumbers")).toBeUndefined();
		});

		it("accepts address, role and entitlement mappings without storing them", async () => {
			const created = await createUser({ userName: at("mapped-extras") });
			const response = await patchUser(created.id, [
				{ op: "Replace", path: 'addresses[type eq "work"].postalCode', value: "94105" },
				{ op: "Replace", path: 'roles[type eq "work"].value', value: "engineer" },
				{ op: "Replace", path: 'entitlements[type eq "work"].value', value: "vpn" },
				{ op: "Replace", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", value: "R&D" },
			]);
			const patched = await json(response);
			expect(response.status).toBe(200);
			for (const dropped of ["addresses", "roles", "entitlements", "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"]) {
				expect(Reflect.get(Object(patched), dropped)).toBeUndefined();
			}
		});

		it("adds a filtered email without moving the primary address", async () => {
			const created = await createUser({
				userName: at("primary-email"),
				emails: [{ value: at("primary-email"), type: "work", primary: true }],
			});
			const response = await patchUser(created.id, [
				{ op: "Replace", path: 'emails[type eq "other"].value', value: at("other-email") },
			]);
			expect(await json(response)).toMatchObject({
				emails: [
					{ value: at("primary-email"), type: "work", primary: true },
					{ value: at("other-email"), type: "other", primary: false },
				],
			});
		});

		it("deactivates with Entra's string boolean", async () => {
			const created = await createUser({ userName: at("entra-false") });
			const response = await patchUser(created.id, [{ op: "Replace", path: "active", value: "False" }]);
			expect(await json(response)).toMatchObject({ active: false });
			expect(await membership(created.userId)).toMatchObject({ status: "suspended" });
		});

		it("rejects a remove operation without a path", async () => {
			const created = await createUser({ userName: at("pathless-remove") });
			const response = await patchUser(created.id, [{ op: "Remove", value: { displayName: "Ada" } }]);
			expect(response.status).toBe(400);
			expect(await json(response)).toMatchObject({ scimType: "noTarget" });
		});

		it("accepts Entra's legacy Group schema marker", async () => {
			const response = await call("POST", "/Groups", {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group", "http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group"],
				displayName: `Engineering ${fx.run}`,
				externalId: `entra-group-${fx.run}`,
			});
			expect(response.status).toBe(201);
		});
	});

	// ── 2. The projection's refusals and deprovisioning ───────────────────────────────────────────

	describe("projection rules", () => {
		it("refuses an address outside the verified domains, and creates no user (Q16)", async () => {
			const email = `stranger-${fx.run}@unverified.example.test`;
			const response = await call("POST", "/Users", { schemas: [SCIM_USER_SCHEMA], userName: email });
			expect(response.status).toBe(403);
			expect(await json(response)).toMatchObject({ schemas: [SCIM_ERROR_SCHEMA], status: "403" });
			expect(await db().select({ id: user.id }).from(user).where(eq(user.email, email))).toHaveLength(0);
		});

		it("links the existing owner without changing them, and refuses to deactivate or delete them (Q18)", async () => {
			const linked = await createUser({ userName: fx.ownerEmail, emails: [{ value: fx.ownerEmail, primary: true }] });
			expect(linked.userId).toBe(fx.ownerId);
			expect(await membership(fx.ownerId)).toEqual({ role: "owner", status: "active" });

			const deactivate = await patchUser(linked.id, [{ op: "replace", path: "active", value: false }]);
			expect(deactivate.status).toBe(409);
			expect(await json(deactivate)).toMatchObject({
				schemas: [SCIM_ERROR_SCHEMA],
				status: "409",
				detail: "Owners are not changed by the identity provider. Change an owner in Alethia.",
			});
			const remove = await call("DELETE", `/Users/${linked.id}`);
			expect(remove.status).toBe(409);
			expect(await membership(fx.ownerId)).toEqual({ role: "owner", status: "active" });
			// Refused before the plugin wrote: the identity is still active in SCIM too.
			expect(await json(await call("GET", `/Users/${linked.id}`))).toMatchObject({ active: true });
		});

		it("DELETE removes the membership and keeps the user (§5)", async () => {
			const created = await createUser({ userName: at("leaver") });
			const response = await call("DELETE", `/Users/${created.id}`);
			expect(response.status).toBe(204);
			expect(await membership(created.userId)).toBeNull();
			expect(await db().select({ id: user.id }).from(user).where(eq(user.id, created.userId))).toHaveLength(1);
		});

		it("keeps the sessions of someone active in another organization (Q17)", async () => {
			const created = await createUser({ userName: at("two-hats") });
			await db().insert(member).values({ organizationId: fx.otherOrgId, userId: created.userId, role: "member" });
			await giveSession(created.userId);
			await patchUser(created.id, [{ op: "replace", path: "active", value: false }]);
			expect(await membership(created.userId)).toMatchObject({ status: "suspended" });
			expect(await sessionCount(created.userId)).toBe(1);
		});

		it("revokes sessions when the only other organization is one the person owns alone", async () => {
			const created = await createUser({ userName: at("solo-org") });
			// The primary org sign-up creates for an account (before SCIM stopped creating one).
			const soloOrg = randomUUID();
			await db().insert(organization).values({ id: soloOrg, name: `it-solo-${fx.run}` });
			soloOrgs.push(soloOrg);
			await db().insert(member).values({ organizationId: soloOrg, userId: created.userId, role: "owner" });
			await giveSession(created.userId);
			await patchUser(created.id, [{ op: "replace", path: "active", value: false }]);
			expect(await membership(created.userId)).toMatchObject({ status: "suspended" });
			expect(await sessionCount(created.userId)).toBe(0);
		});
	});

	// ── 3. What SCIM may change about a person, and what it stores ────────────────────────────────

	describe("profile and storage", () => {
		it("never changes the email, and the name only while this is the person's only organization (Q16)", async () => {
			const email = at("rename-me");
			const created = await createUser({ userName: email, displayName: "First Name", emails: [{ value: email, primary: true }] });
			const replace = (displayName: string, address: string) =>
				call("PUT", `/Users/${created.id}`, {
					schemas: [SCIM_USER_SCHEMA],
					userName: email,
					displayName,
					emails: [{ value: address, primary: true }],
				});

			expect((await replace("Second Name", at("moved"))).status).toBe(200);
			const [single] = await db().select({ email: user.email, name: user.name }).from(user).where(eq(user.id, created.userId));
			expect(single).toEqual({ email, name: "Second Name" });

			await db().insert(member).values({ organizationId: fx.otherOrgId, userId: created.userId, role: "member" });
			expect((await replace("Third Name", at("moved-again"))).status).toBe(200);
			const [multi] = await db().select({ email: user.email, name: user.name }).from(user).where(eq(user.id, created.userId));
			expect(multi).toEqual({ email, name: "Second Name" });
		});

		it("keeps the name in step when the only other organization is one the person owns alone", async () => {
			const email = at("solo-rename");
			const created = await createUser({ userName: email, displayName: "Before", emails: [{ value: email, primary: true }] });
			const soloOrg = randomUUID();
			await db().insert(organization).values({ id: soloOrg, name: `it-solo-name-${fx.run}` });
			soloOrgs.push(soloOrg);
			await db().insert(member).values({ organizationId: soloOrg, userId: created.userId, role: "owner" });
			const put = await call("PUT", `/Users/${created.id}`, {
				schemas: [SCIM_USER_SCHEMA],
				userName: email,
				displayName: "After",
				emails: [{ value: email, primary: true }],
			});
			expect(put.status).toBe(200);
			const [row] = await db().select({ name: user.name }).from(user).where(eq(user.id, created.userId));
			expect(row?.name).toBe("After");
		});

		it("stores only the minimal attributes (F2), read back from the row", async () => {
			const email = at("minimal");
			const created = await createUser({
				schemas: [SCIM_USER_SCHEMA, "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"],
				userName: email,
				externalId: `ext-${fx.run}-minimal`,
				displayName: "Min Imal",
				name: { givenName: "Min", familyName: "Imal", middleName: "Secret", honorificPrefix: "Dr" },
				emails: [{ value: email, type: "work", primary: true }],
				title: "Chief Secret Officer",
				phoneNumbers: [{ value: "+1-555-0100", type: "work" }],
				addresses: [{ locality: "Secretville", type: "work" }],
				roles: [{ value: "secret-role" }],
				locale: "en-US",
				"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { department: "Secrets", employeeNumber: "EMPLOYEE-NUMBER-X" },
			});
			const [row] = await db()
				.select({
					userName: scimUser.userName,
					displayName: scimUser.displayName,
					givenName: scimUser.givenName,
					familyName: scimUser.familyName,
					serializedEmails: scimUser.serializedEmails,
					serializedAttributes: scimUser.serializedAttributes,
					externalId: scimUser.externalId,
				})
				.from(scimUser)
				.where(eq(scimUser.id, created.id));
			if (!row) throw new Error("no stored row");
			expect(row).toMatchObject({ userName: email, displayName: "Min Imal", givenName: "Min", familyName: "Imal" });
			const stored = `${row.serializedAttributes ?? ""} ${row.serializedEmails}`;
			const dropped = ["Secret", "Dr", "+1-555-0100", "Secretville", "secret-role", "en-US", "Secrets", "EMPLOYEE-NUMBER-X", "enterprise"];
			expect(dropped.filter((value) => stored.includes(value))).toEqual([]);
			const attributes: unknown = JSON.parse(row.serializedAttributes ?? "{}");
			const kept = new Set(["schemas", "name", "emails", "userName", "displayName", "active", "externalId"]);
			expect(Object.keys(Object(attributes)).filter((key) => !kept.has(key))).toEqual([]);
		});
	});
});
