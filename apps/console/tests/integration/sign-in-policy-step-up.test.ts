// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E9b, #8848): who requiring a second factor would step up, as the sign-in policy
// read (`readSignInPolicy`) answers it against real Postgres. What the unit test cannot hold is the
// SQL: only ACTIVE members of THIS organization are read, a factor counts only when its row is a
// confirmed authenticator app or a passkey, and a factor of a user outside the organization changes
// nothing.
//
// The caller is stubbed at `authorizeQuiet`, and the PDP's `member:manage_members` answer at
// `getPdp` — the PDP's own tests cover who passes it, and tests/actions/sign-in-policy-read.test.ts
// holds that a caller refused it reads `null`.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ caller: { userId: "", orgId: "" } }));

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeQuiet: async () => ({
		credential: "session",
		...h.caller,
		entitlements: { requireSecondFactor: true, sessionPolicy: false },
	}),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({ can: async () => ({ allowed: true }) }),
}));
vi.mock("@/lib/authz/entitlements", () => ({
	getEntitlements: (actor: { entitlements: unknown }) => actor.entitlements,
}));

import { getServiceDb } from "@/lib/db";
import { member, organization, orgSignInPolicy, passkey, user, userSecondFactor } from "@/lib/db/schema";
import { readSignInPolicy } from "@/lib/rpc/procedures/sign-in-policy";
import { describeIfDb } from "./db";

const RUN = randomUUID().slice(0, 8);
const db = () => getServiceDb();

const ORG = { mine: randomUUID(), other: randomUUID() };
const U = {
	owner: randomUUID(), // owner, no factor: listed
	app: randomUUID(), // confirmed authenticator app: listed only under passkeys-only
	pending: randomUUID(), // an app never confirmed: no factor
	key: randomUUID(), // a passkey: never listed
	suspended: randomUUID(), // suspended, no factor: never counted
	stranger: randomUUID(), // a member of the other organization only, no factor
};
const ALL_USERS = Object.values(U);
const email = (id: string) => `it-e9b-${id.slice(0, 8)}@${RUN}.example.test`;

describeIfDb("the sign-in policy read: who a second factor would step up", () => {
	beforeAll(async () => {
		await db()
			.insert(user)
			.values(ALL_USERS.map((id) => ({ id, email: email(id), name: id === U.owner ? "Olga Owner" : null })));
		await db()
			.insert(organization)
			.values([
				{ id: ORG.mine, name: `it-e9b-${RUN}` },
				{ id: ORG.other, name: `it-e9b-other-${RUN}` },
			]);
		await db()
			.insert(member)
			.values([
				{ organizationId: ORG.mine, userId: U.owner, role: "owner" },
				{ organizationId: ORG.mine, userId: U.app, role: "member" },
				{ organizationId: ORG.mine, userId: U.pending, role: "admin" },
				{ organizationId: ORG.mine, userId: U.key, role: "member" },
				{ organizationId: ORG.mine, userId: U.suspended, role: "member", status: "suspended" },
				{ organizationId: ORG.other, userId: U.stranger, role: "owner" },
			]);
		const envelope = { v: 1, kid: "it", iv: "aXY=", tag: "dGFn", data: "ZGF0YQ==" };
		await db()
			.insert(userSecondFactor)
			.values([
				{ user_id: U.app, secret: envelope, verified_at: new Date() },
				{ user_id: U.pending, secret: envelope, verified_at: null },
			]);
		await db().insert(passkey).values({
			userId: U.key,
			publicKey: "cHVibGlj",
			credentialID: `it-e9b-${RUN}`,
			counter: 0,
			deviceType: "singleDevice",
			backedUp: false,
			createdAt: new Date(),
		});
		h.caller = { userId: U.owner, orgId: ORG.mine };
	});

	afterAll(async () => {
		await db().delete(organization).where(inArray(organization.id, Object.values(ORG)));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	it("names the active members without a factor, owners included, and never a suspended one", async () => {
		const read = await readSignInPolicy();
		expect(read.wouldStepUp).toEqual({
			count: 2,
			members: [
				{ userId: U.pending, name: null, email: email(U.pending), reason: "no_second_factor" },
				{ userId: U.owner, name: "Olga Owner", email: email(U.owner), reason: "no_second_factor" },
			],
		});
	});

	it("adds the member with only an authenticator app once only a passkey counts", async () => {
		await db()
			.insert(orgSignInPolicy)
			.values({ org_id: ORG.mine, require_second_factor: true, second_factor_phishing_resistant_only: true });
		const read = await readSignInPolicy();
		expect(read.wouldStepUp?.count).toBe(3);
		expect(read.wouldStepUp?.members).toContainEqual({
			userId: U.app,
			name: null,
			email: email(U.app),
			reason: "not_phishing_resistant",
		});
		expect(read.wouldStepUp?.members.map((m) => m.userId)).not.toContain(U.key);
	});
});
