// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E9b, #8848): who requiring a second factor would step up, as the sign-in policy
// read (`readSignInPolicy`) answers it against real Postgres. What the unit test cannot hold is the
// SQL: only ACTIVE members of THIS organization are read, a factor counts only when its row is a
// confirmed authenticator app or a passkey, and a factor of a user outside the organization changes
// nothing.
//
// Nothing is stubbed: the caller is injected as the CLI route and MCP inject one (`runWithActor`), and
// the Postgres PDP decides `member:view` and `member:manage_members` from the `grants` rows. The
// member rows below skip better-auth's membership hooks, so their grants are written here by the
// writer those hooks call (`ensureMemberGrant`), and removed in teardown.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runWithActor } from "@/lib/authz/actor-context";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { seedAuthz } from "@/lib/authz/seed";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants, member, organization, orgSignInPolicy, passkey, user, userSecondFactor } from "@/lib/db/schema";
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

/** The policy read as `userId`, addressed to `orgId`. */
function readAs(userId: string, orgId: string = ORG.mine) {
	const actor: Actor = { userId, orgId, credential: "session" };
	return runWithActor(actor, () => readSignInPolicy());
}

describeIfDb("the sign-in policy read: who a second factor would step up", () => {
	beforeAll(async () => {
		await seedAuthz();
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
		await ensureMemberGrant(ORG.mine, U.owner, "owner");
		await ensureMemberGrant(ORG.mine, U.app, "member");
		await ensureMemberGrant(ORG.mine, U.pending, "admin");
		await ensureMemberGrant(ORG.mine, U.key, "member");
		await ensureMemberGrant(ORG.other, U.stranger, "owner");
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
	});

	afterAll(async () => {
		await db().delete(grants).where(inArray(grants.org_id, Object.values(ORG)));
		await db().delete(organization).where(inArray(organization.id, Object.values(ORG)));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	it("names the active members without a factor, owners included, and never a suspended one", async () => {
		const read = await readAs(U.owner);
		expect(read.organizationId).toBe(ORG.mine);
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
		const read = await readAs(U.owner);
		expect(read.wouldStepUp?.count).toBe(3);
		expect(read.wouldStepUp?.members).toContainEqual({
			userId: U.app,
			name: null,
			email: email(U.app),
			reason: "not_phishing_resistant",
		});
		expect(read.wouldStepUp?.members.map((m) => m.userId)).not.toContain(U.key);
	});

	it("names nobody to a plain member, whom the PDP refuses member:manage_members", async () => {
		const read = await readAs(U.key);
		expect(read.organizationId).toBe(ORG.mine);
		expect(read.wouldStepUp).toBeNull();
	});
});
