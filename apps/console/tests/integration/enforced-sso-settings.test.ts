// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E5, #6894): switching enforced single sign-on on and off, and the rules that hold
// while it is on, in the ENTERPRISE edition with an instance licence, against real Postgres.
//
//  * the switch refuses to turn on without a verified provider, and turns on with one;
//  * a member's CLI credential from before switch-on is accepted before and refused after it —
//    revoked by the switch, on its next use;
//  * the last verified provider cannot be removed while enforcement is on (the SSO port's write
//    path), and can be once another verified provider exists;
//  * an invitation outside the verified domains is refused while enforcement is on (the enterprise
//    module's hook in front of better-auth's invite endpoint), and one inside them is not;
//  * the read the settings surface shows;
//  * a lapsed licence makes the setting read-only: the switch is refused, and the row is unchanged.
//
// The caller is stubbed at `authorizeQuiet` — the PDP's own tests cover who passes `manage_members`;
// the actor it answers carries the entitlements the enterprise module resolves for the organization,
// as the real scope does. The licence is the development switch (`ALETHIA_LICENSE_ACTIVE`), which
// grants Enterprise instance-wide outside production.
//
// REQUIRES `ee/dist/index.js` (`pnpm -F @alethia/ee build`), as sso-provisioning.test.ts does.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import * as jose from "jose";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Entitlements } from "@/lib/authz/types";

/** Hoisted state: the values to restore, and the caller `authorizeQuiet` answers with. */
interface Hoisted {
	previous: { edition?: string; licence?: string; secret?: string };
	caller: { userId: string; orgId: string; entitlements: Entitlements | undefined };
}

const h = vi.hoisted((): Hoisted => {
	const previous = {
		edition: process.env.ALETHIA_EDITION,
		licence: process.env.ALETHIA_LICENSE_ACTIVE,
		secret: process.env.CLI_JWT_SECRET,
	};
	// Before ANY import: the edition is decided on the first read of `lib/enterprise`.
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.ALETHIA_LICENSE_ACTIVE = "true";
	process.env.CLI_JWT_SECRET = "enforced-sso-settings-secret";
	return { previous, caller: { userId: "", orgId: "", entitlements: undefined } };
});

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeQuiet: async () => ({ credential: "session", ...h.caller }),
}));

import { setSsoEnforcement } from "@/app/server/actions/sso-enforcement";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { verifyCliToken } from "@/lib/cli/auth";
import { getServiceDb } from "@/lib/db";
import {
	account,
	authzActivityLog,
	grants,
	invitation,
	member,
	organization,
	orgSignInPolicy,
	session,
	ssoProvider,
	user,
} from "@/lib/db/schema";
import { editionState, getEnterprise, getSsoPort } from "@/lib/enterprise";
import { readSsoEnforcement } from "@/lib/rpc/procedures/sso-enforcement";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

/** Restores one environment variable. */
function restore(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterAll(() => {
	restore("ALETHIA_EDITION", h.previous.edition);
	restore("ALETHIA_LICENSE_ACTIVE", h.previous.licence);
	restore("CLI_JWT_SECRET", h.previous.secret);
});

const RUN = randomUUID().slice(0, 8);
const DOMAIN = `${RUN}.example.test`;

const ORG = randomUUID();
const U = {
	owner: randomUUID(),
	admin: randomUUID(),
	member: randomUUID(),
	// #8835: who switching on would lock out. Outside every verified domain; inside one and linked to
	// a verified provider (never listed); suspended (never counted).
	outsider: randomUUID(),
	linked: randomUUID(),
	suspended: randomUUID(),
};
const ALL_USERS = Object.values(U);
const OUTSIDE = `gmail-${RUN}.test`;
const P = { first: `it-esso-s1-${RUN}`, second: `it-esso-s2-${RUN}` };
const MEMBER_EMAIL_SESSION = randomUUID();

const db = () => getServiceDb();

/** Acts as `userId` in ORG, with the entitlements the enterprise module resolves (or `override`). */
async function actAs(userId: string, override?: Entitlements): Promise<void> {
	h.caller = {
		userId,
		orgId: ORG,
		entitlements: override ?? (await getEnterprise()?.resolveEntitlements?.(ORG)),
	};
}

/** Whether ORG's policy row enforces single sign-on (no row: false). */
async function stored(): Promise<boolean> {
	const [row] = await db()
		.select({ enforced: orgSignInPolicy.sso_enforced })
		.from(orgSignInPolicy)
		.where(eq(orgSignInPolicy.org_id, ORG));
	return row?.enforced ?? false;
}

/** Sets whether provider `providerId` of ORG has a verified domain. */
async function setVerified(providerId: string, verified: boolean): Promise<void> {
	await db().update(ssoProvider).set({ domainVerified: verified }).where(eq(ssoProvider.providerId, providerId));
}

/** The status `verifyCliToken` answers a CLI request in ORG with: 200 when it passes. */
async function cliStatus(token: string): Promise<number> {
	const req = new Request("https://console.test/api/cli/projects", {
		headers: { Authorization: `Bearer ${token}`, "X-Alethia-Org": ORG },
	});
	const verified = await verifyCliToken(req);
	return verified.error ? verified.error.status : 200;
}

/** The enterprise module's before-hook on better-auth's invite endpoint. */
function invitationHook() {
	const plugin = getEnterprise()?.authPlugins?.find((p) => p.id === "alethia-enforced-sso-invitations");
	const hook = plugin?.hooks?.before?.[0];
	if (!hook) throw new Error("the enterprise module registered no invitation rule");
	return hook;
}

/** Runs the invite endpoint's before-hook for `email` into ORG: null when it lets it through. */
async function inviteRefusal(email: string): Promise<string | null> {
	const hook = invitationHook();
	const context = { path: "/organization/invite-member", body: { email, role: "member", organizationId: ORG } };
	if (Reflect.apply(hook.matcher, undefined, [context]) !== true) throw new Error("the rule does not run for the invite endpoint");
	try {
		await Reflect.apply(hook.handler, undefined, [context]);
		return null;
	} catch (error) {
		const message: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "message") : undefined;
		return typeof message === "string" ? message : String(error);
	}
}

describeIfDb("enforced single sign-on: the switch and its rules (enterprise edition, licensed)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		const entitlements = await getEnterprise()?.resolveEntitlements?.(ORG);
		if (!entitlements?.enforcedSso || !entitlements.sso) {
			throw new Error("expected the development licence to grant single sign-on and its enforcement");
		}

		await db()
			.insert(user)
			.values(
				ALL_USERS.map((id) => ({
					id,
					email: `it-esso-${id.slice(0, 8)}@${id === U.outsider || id === U.suspended ? OUTSIDE : DOMAIN}`,
					name: id === U.outsider ? "Out Sider" : null,
				})),
			);
		await db().insert(organization).values({ id: ORG, name: `it-esso-s-${RUN}` });
		await db()
			.insert(member)
			.values([
				{ organizationId: ORG, userId: U.owner, role: "owner" },
				{ organizationId: ORG, userId: U.admin, role: "admin" },
				{ organizationId: ORG, userId: U.member, role: "member" },
				{ organizationId: ORG, userId: U.outsider, role: "member" },
				{ organizationId: ORG, userId: U.linked, role: "member" },
				{ organizationId: ORG, userId: U.suspended, role: "member", status: "suspended" },
			]);
		// The member rows above skip better-auth's membership hooks, so their grants are written here by
		// the same writer those hooks call. The read asks the PDP `member:manage_members` before it
		// names who would be locked out (#8835), and the Postgres PDP answers from these rows.
		await ensureMemberGrant(ORG, U.owner, "owner");
		await ensureMemberGrant(ORG, U.admin, "admin");
		await db()
			.insert(ssoProvider)
			.values([
				{ issuer: "https://idp.example.test", domain: DOMAIN, providerId: P.first, userId: U.owner, organizationId: ORG, domainVerified: false },
				{ issuer: "https://idp2.example.test", domain: `two-${DOMAIN}`, providerId: P.second, userId: U.owner, organizationId: ORG, domainVerified: false },
			]);
		await db().insert(account).values({ userId: U.linked, accountId: `idp-${U.linked}`, providerId: P.first });
		await db()
			.insert(session)
			.values({
				id: MEMBER_EMAIL_SESSION,
				userId: U.member,
				token: `it-esso-s-${MEMBER_EMAIL_SESSION}`,
				expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
				signInMethod: "email_otp",
			});
	});

	beforeEach(async () => {
		await actAs(U.owner);
	});

	afterAll(async () => {
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG]));
		await db().delete(invitation).where(eq(invitation.organizationId, ORG));
		await db().delete(orgSignInPolicy).where(eq(orgSignInPolicy.org_id, ORG));
		await db().delete(session).where(inArray(session.userId, ALL_USERS));
		await db().delete(account).where(inArray(account.providerId, [P.first, P.second]));
		await db().delete(grants).where(eq(grants.org_id, ORG));
		await db().delete(member).where(eq(member.organizationId, ORG));
		await db().delete(ssoProvider).where(eq(ssoProvider.organizationId, ORG));
		await db().delete(organization).where(eq(organization.id, ORG));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	// The cases run in order: each leaves the organization in the state the next one starts from.

	it("refuses to switch on while no provider has a verified domain", async () => {
		const result = await setSsoEnforcement({ enforced: true });
		expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
		expect(await stored()).toBe(false);
	});

	it("refuses a caller who is not an owner", async () => {
		await setVerified(P.first, true);
		await actAs(U.admin);
		expect(await setSsoEnforcement({ enforced: true })).toMatchObject({ ok: false, error: { kind: "forbidden" } });
		expect(await stored()).toBe(false);
	});

	it("revokes a member's CLI credential from before switch-on: accepted before, refused after", async () => {
		const token = await new jose.SignJWT({ sub: U.member, type: "access", approving_session_id: MEMBER_EMAIL_SESSION })
			.setProtectedHeader({ alg: "HS256" })
			.setIssuedAt()
			.setIssuer("urn:example:issuer")
			.setAudience("urn:example:audience")
			.setExpirationTime("1h")
			.sign(new TextEncoder().encode(process.env.CLI_JWT_SECRET));
		expect(await cliStatus(token)).toBe(200);

		expect(await setSsoEnforcement({ enforced: true })).toEqual({ ok: true, data: { enforced: true, changed: true } });
		expect(await stored()).toBe(true);

		expect(await cliStatus(token)).toBe(403);
	});

	it("records the switch-on in the activity log", async () => {
		await vi.waitFor(async () => {
			const rows = await db()
				.select({ action: authzActivityLog.action, actor: authzActivityLog.actor_id })
				.from(authzActivityLog)
				.where(eq(authzActivityLog.org_id, ORG));
			expect(rows).toContainEqual({ action: "sso_enforcement_on", actor: U.owner });
		});
	});

	it("shows the settings surface what is enforced, and who may change it", async () => {
		expect(await readSsoEnforcement()).toEqual({
			entitled: true,
			enforced: true,
			readOnly: false,
			canManage: true,
			ownerEmailCodeBypass: true,
			verifiedProviders: 1,
			verifiedDomains: [DOMAIN],
			updatedAt: expect.any(Date),
			// The owner switched it on in the case above; the read names them (#8650 Q1).
			updatedBy: { name: null, email: `it-esso-${U.owner.slice(0, 8)}@${DOMAIN}` },
			wouldLockOut: {
				count: 3,
				byReason: { outside_verified_domains: 1, no_sso_identity: 2 },
				members: expect.arrayContaining([
					{ userId: U.admin, name: null, email: `it-esso-${U.admin.slice(0, 8)}@${DOMAIN}`, reason: "no_sso_identity" },
					{ userId: U.member, name: null, email: `it-esso-${U.member.slice(0, 8)}@${DOMAIN}`, reason: "no_sso_identity" },
					{ userId: U.outsider, name: "Out Sider", email: `it-esso-${U.outsider.slice(0, 8)}@${OUTSIDE}`, reason: "outside_verified_domains" },
				]),
			},
		});
		await actAs(U.admin);
		expect(await readSsoEnforcement()).toMatchObject({ canManage: false });
	});

	it("refuses to remove the last verified provider while enforcement is on", async () => {
		const port = getSsoPort();
		if (!port) throw new Error("the enterprise module registered no SSO port");
		const refused = await port.delete({ providerId: P.first, organizationId: ORG });
		expect(refused).toMatchObject({ ok: false, refusal: { reason: "conflict" } });
		expect(await db().select({ id: ssoProvider.id }).from(ssoProvider).where(eq(ssoProvider.providerId, P.first))).toHaveLength(1);

		// With a second verified provider, the first may go.
		await setVerified(P.second, true);
		expect(await port.delete({ providerId: P.first, organizationId: ORG })).toEqual({ ok: true, value: { deleted: true } });
	});

	it("refuses an invitation outside the verified domains while enforcement is on", async () => {
		expect(await inviteRefusal(`new@two-${DOMAIN}`)).toBeNull();
		expect(await inviteRefusal(`new@NOT-${DOMAIN}`)).toMatch(/verified domains/);
		expect(await inviteRefusal("new@gmail.com")).toMatch(/verified domains/);
	});

	it("makes the setting read-only once the entitlement lapses, and enforcement stays on", async () => {
		const lapsed = await getEnterprise()?.resolveEntitlements?.(ORG);
		if (!lapsed) throw new Error("no entitlement resolver");
		await actAs(U.owner, { ...lapsed, enforcedSso: false });
		expect(await setSsoEnforcement({ enforced: false })).toMatchObject({
			ok: false,
			error: { kind: "entitlement", feature: "enforcedSso" },
		});
		expect(await stored()).toBe(true);
		expect(await readSsoEnforcement()).toMatchObject({ entitled: false, enforced: true, readOnly: true, canManage: false });
	});

	it("allows any invitation once enforcement is off", async () => {
		expect(await setSsoEnforcement({ enforced: false })).toEqual({ ok: true, data: { enforced: false, changed: true } });
		expect(await inviteRefusal("new@gmail.com")).toBeNull();
	});
});
