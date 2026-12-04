// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E5, #6894): the enforced single sign-on part of the sign-in policy gate, in the
// ENTERPRISE edition, against real Postgres. The gate is the one the enterprise module registered;
// it is asked through core's own entry points — `signInPolicyDecision` (a console request, which
// reads the session row) and `verifyCliToken` (every use of a CLI credential) — so the session facts,
// the policy row, the provider rows and the member rows are all read for real.
//
//  * an organization with no policy row, or with enforcement off, asks nothing of any session;
//  * while enforced, only a session that signed in through one of the organization's VERIFIED
//    providers complies — not another organization's provider, not an unverified one, not an email
//    code, not a session that is gone; other organizations are unaffected;
//  * an active owner may enter by email code: let in, written to the activity log ONCE per session,
//    alerted, and emailed to the owners; an admin may not;
//  * a CLI credential is accepted only while the session that approved it complies (F1): approved by
//    an email-code session, refused on use; approved by a compliant SSO session, accepted;
//  * with no licence the organization does not hold `enforcedSso`, and enforcement keeps enforcing
//    (Q20/Q36): the gate never asks the entitlement. This file runs with NO licence on purpose.
//
// Two stubs, both about what LEAVES the process: the alert emitter is a spy (the claim is that the
// entry was raised, and how many times), and the email transport records recipients instead of
// sending. Everything else is real.
//
// REQUIRES `ee/dist/index.js` (`pnpm -F @alethia/ee build`), as sso-provisioning.test.ts does.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import * as jose from "jose";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

/** Hoisted state: the values to restore, and what left the process. */
interface Hoisted {
	previousEdition: string | undefined;
	previousSecret: string | undefined;
	alerts: { orgId: string; eventKey: string }[];
	emailed: string[];
}

const h = vi.hoisted((): Hoisted => {
	const previousEdition = process.env.ALETHIA_EDITION;
	const previousSecret = process.env.CLI_JWT_SECRET;
	// Before ANY import: the edition is decided on the first read of `lib/enterprise`.
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.CLI_JWT_SECRET = "enforced-sso-integration-secret";
	return { previousEdition, previousSecret, alerts: [], emailed: [] };
});

vi.mock("@/lib/alerts/emit", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/alerts/emit")>()),
	emitAlertEventSafe: (orgId: string, eventKey: string): void => {
		h.alerts.push({ orgId, eventKey });
	},
}));
vi.mock("@/lib/email/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/email/guard")>()),
	sendGuardedEmail: async (args: { to: string | string[] }): Promise<void> => {
		h.emailed.push(...(Array.isArray(args.to) ? args.to : [args.to]));
	},
}));
// The message body and the sender's configuration are the email unit's; what is asserted here is
// who was written to.
vi.mock("@/emails/alert", () => ({ AlertEmail: () => null }));
vi.mock("@repo/email/config", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/email/config")>()),
	getEmailConfig: () => ({ from: { general: "it@example.test" }, configSet: { general: undefined } }),
}));

import { signInPolicyDecision } from "@/lib/auth/step-up";
import { verifyCliToken } from "@/lib/cli/auth";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	member,
	organization,
	orgSignInPolicy,
	session,
	ssoProvider,
	user,
} from "@/lib/db/schema";
import { editionState, getEnterprise } from "@/lib/enterprise";
import { describeIfDb, purgeAuthzActivityLog } from "./db";

afterAll(() => {
	if (h.previousEdition === undefined) delete process.env.ALETHIA_EDITION;
	else process.env.ALETHIA_EDITION = h.previousEdition;
	if (h.previousSecret === undefined) delete process.env.CLI_JWT_SECRET;
	else process.env.CLI_JWT_SECRET = h.previousSecret;
});

const RUN = randomUUID().slice(0, 8);

const ORG = randomUUID(); // enforces single sign-on
const OTHER = randomUUID(); // has a verified provider, no policy row
const ALL_ORGS = [ORG, OTHER];

const U = {
	owner: randomUUID(),
	admin: randomUUID(),
	member: randomUUID(),
};
const ALL_USERS = Object.values(U);

const P = {
	verified: randomUUID(), // ORG's, domain verified
	unverified: randomUUID(), // ORG's, domain not verified
	other: randomUUID(), // OTHER's, domain verified
};

/** Every session this file writes, by what it stands for. */
const S = {
	memberSso: randomUUID(), // member, through ORG's verified provider
	memberSsoUnverified: randomUUID(), // member, through ORG's unverified provider
	memberSsoOther: randomUUID(), // member, through OTHER's provider
	memberEmail: randomUUID(), // member, by email code
	adminEmail: randomUUID(), // admin, by email code
	ownerEmail: randomUUID(), // owner, by email code
	ownerEmail2: randomUUID(), // owner, a second email-code session
	ownerSocial: randomUUID(), // owner, through a social provider
};

const db = () => getServiceDb();

/** A session row of `userId` signed in by `method` (through provider row `ssoProviderId`, if any). */
function sessionRow(id: string, userId: string, method: "sso" | "email_otp" | "social", ssoProviderId: string | null = null) {
	return {
		id,
		userId,
		token: `it-esso-${id}`,
		expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
		signInMethod: method,
		signInProvider: method === "social" ? "github" : null,
		ssoProviderId,
	};
}

/** The gate's answer for `userId` entering `orgId` on `sessionId`, as a console request asks it. */
async function decide(userId: string, orgId: string, sessionId: string | null) {
	return signInPolicyDecision({ userId, organizationId: orgId, sessionId });
}

/** A device-login access token for `userId`, approved by `approvingSessionId` (none: omitted). */
async function cliToken(userId: string, approvingSessionId: string | null): Promise<string> {
	const claims: Record<string, string> = approvingSessionId ? { approving_session_id: approvingSessionId } : {};
	return new jose.SignJWT({ sub: userId, type: "access", ...claims })
		.setProtectedHeader({ alg: "HS256" })
		.setIssuedAt()
		.setIssuer("urn:example:issuer")
		.setAudience("urn:example:audience")
		.setExpirationTime("1h")
		.sign(new TextEncoder().encode(process.env.CLI_JWT_SECRET));
}

/** The status `verifyCliToken` answers a CLI request in `orgId` with: 200 when it passes. */
async function cliStatus(token: string, orgId: string): Promise<number> {
	const req = new Request("https://console.test/api/cli/projects", {
		headers: { Authorization: `Bearer ${token}`, "X-Alethia-Org": orgId },
	});
	const verified = await verifyCliToken(req);
	return verified.error ? verified.error.status : 200;
}

/** The owner-bypass activity rows of `userId` in ORG. */
async function bypassRows(userId: string) {
	return db()
		.select({ resource_id: authzActivityLog.resource_id, resource_type: authzActivityLog.resource_type })
		.from(authzActivityLog)
		.where(
			and(
				eq(authzActivityLog.org_id, ORG),
				eq(authzActivityLog.actor_id, userId),
				eq(authzActivityLog.action, "sso_owner_bypass"),
			),
		);
}

/** Owner-bypass alerts raised for ORG so far. */
const bypassAlerts = () => h.alerts.filter((a) => a.orgId === ORG && a.eventKey === "system.sso.owner_bypass");

describeIfDb("enforced single sign-on: the gate (enterprise edition, no licence)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);

		await db()
			.insert(user)
			.values(ALL_USERS.map((id) => ({ id, email: `it-esso-${id.slice(0, 8)}@${RUN}.example.test` })));
		await db()
			.insert(organization)
			.values(ALL_ORGS.map((id) => ({ id, name: `it-esso-${id.slice(0, 8)}` })));
		await db()
			.insert(ssoProvider)
			.values([
				{ id: P.verified, issuer: "https://idp.example.test", domain: `${RUN}.example.test`, providerId: `it-esso-${RUN}`, userId: U.owner, organizationId: ORG, domainVerified: true },
				{ id: P.unverified, issuer: "https://idp2.example.test", domain: `u-${RUN}.example.test`, providerId: `it-esso-u-${RUN}`, userId: U.owner, organizationId: ORG, domainVerified: false },
				{ id: P.other, issuer: "https://idp3.example.test", domain: `o-${RUN}.example.test`, providerId: `it-esso-o-${RUN}`, userId: U.owner, organizationId: OTHER, domainVerified: true },
			]);
		await db()
			.insert(member)
			.values([
				{ organizationId: ORG, userId: U.owner, role: "owner" },
				{ organizationId: ORG, userId: U.admin, role: "admin" },
				{ organizationId: ORG, userId: U.member, role: "member" },
				{ organizationId: OTHER, userId: U.member, role: "member" },
			]);
		await db()
			.insert(session)
			.values([
				sessionRow(S.memberSso, U.member, "sso", P.verified),
				sessionRow(S.memberSsoUnverified, U.member, "sso", P.unverified),
				sessionRow(S.memberSsoOther, U.member, "sso", P.other),
				sessionRow(S.memberEmail, U.member, "email_otp"),
				sessionRow(S.adminEmail, U.admin, "email_otp"),
				sessionRow(S.ownerEmail, U.owner, "email_otp"),
				sessionRow(S.ownerEmail2, U.owner, "email_otp"),
				sessionRow(S.ownerSocial, U.owner, "social"),
			]);
	});

	beforeEach(async () => {
		await db().delete(orgSignInPolicy).where(inArray(orgSignInPolicy.org_id, ALL_ORGS));
	});

	afterAll(async () => {
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, ALL_ORGS));
		await db().delete(orgSignInPolicy).where(inArray(orgSignInPolicy.org_id, ALL_ORGS));
		await db().delete(session).where(inArray(session.userId, ALL_USERS));
		await db().delete(member).where(inArray(member.organizationId, ALL_ORGS));
		await db().delete(ssoProvider).where(inArray(ssoProvider.organizationId, ALL_ORGS));
		await db().delete(organization).where(inArray(organization.id, ALL_ORGS));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	/** Turns enforcement on for ORG, as the switch writes it. */
	async function enforce(on = true): Promise<void> {
		await db()
			.insert(orgSignInPolicy)
			.values({ org_id: ORG, sso_enforced: on })
			.onConflictDoUpdate({ target: orgSignInPolicy.org_id, set: { sso_enforced: on } });
	}

	it("registers a gate", () => {
		expect(getEnterprise()?.signInPolicyGate).toBeTypeOf("function");
	});

	it("asks nothing of any session while the organization has no policy row, or enforcement off", async () => {
		for (const setup of [async () => undefined, async () => enforce(false)]) {
			await setup();
			expect(await decide(U.member, ORG, S.memberEmail)).toEqual({ kind: "ok" });
			expect(await decide(U.member, ORG, null)).toEqual({ kind: "ok" });
			expect(await decide(U.admin, ORG, S.adminEmail)).toEqual({ kind: "ok" });
		}
	});

	it("lets in a session through one of the organization's verified providers", async () => {
		await enforce();
		expect(await decide(U.member, ORG, S.memberSso)).toEqual({ kind: "ok" });
	});

	it.each([
		["an unverified provider of the organization", "memberSsoUnverified"],
		["another organization's provider", "memberSsoOther"],
		["an email code", "memberEmail"],
	] as const)("asks a member's session through %s to sign in through the identity provider", async (_label, key) => {
		await enforce();
		expect(await decide(U.member, ORG, S[key])).toMatchObject({ kind: "sso", capability: "enforcedSso" });
	});

	it("asks a session that is gone, or someone else's, to sign in through the identity provider", async () => {
		await enforce();
		expect(await decide(U.member, ORG, null)).toMatchObject({ kind: "sso" });
		expect(await decide(U.member, ORG, randomUUID())).toMatchObject({ kind: "sso" });
		// The owner's session, presented for the member, is not the member's.
		expect(await decide(U.member, ORG, S.ownerEmail)).toMatchObject({ kind: "sso" });
	});

	it("leaves other organizations, and the personal organization, unaffected", async () => {
		await enforce();
		expect(await decide(U.member, OTHER, S.memberEmail)).toEqual({ kind: "ok" });
		expect(await decide(U.member, U.member, S.memberEmail)).toEqual({ kind: "ok" });
	});

	it("exempts no admin", async () => {
		await enforce();
		expect(await decide(U.admin, ORG, S.adminEmail)).toMatchObject({ kind: "sso" });
		expect(await bypassRows(U.admin)).toEqual([]);
	});

	it("lets an owner in by email code, logged once per session, alerted and emailed to the owners", async () => {
		await enforce();
		const alertsBefore = bypassAlerts().length;
		const emailedBefore = h.emailed.length;

		expect(await decide(U.owner, ORG, S.ownerEmail)).toEqual({ kind: "ok" });
		expect(await decide(U.owner, ORG, S.ownerEmail)).toEqual({ kind: "ok" });
		expect(await decide(U.owner, ORG, S.ownerEmail)).toEqual({ kind: "ok" });

		// The activity write is fire-and-forget in core, so wait for it to land.
		await vi.waitFor(async () => {
			expect(await bypassRows(U.owner)).toEqual([{ resource_id: S.ownerEmail, resource_type: "session" }]);
		});
		expect(bypassAlerts().length - alertsBefore).toBe(1);
		await vi.waitFor(() => {
			expect(h.emailed.slice(emailedBefore)).toEqual([`it-esso-${U.owner.slice(0, 8)}@${RUN}.example.test`]);
		});

		// A second email-code session is its own entry.
		expect(await decide(U.owner, ORG, S.ownerEmail2)).toEqual({ kind: "ok" });
		await vi.waitFor(async () => {
			expect((await bypassRows(U.owner)).map((r) => r.resource_id).sort()).toEqual([S.ownerEmail, S.ownerEmail2].sort());
		});
	});

	it("does not let an owner in on a session that is not an email code", async () => {
		await enforce();
		expect(await decide(U.owner, ORG, S.ownerSocial)).toMatchObject({ kind: "sso" });
	});

	it("keeps enforcing without the entitlement: a lapsed licence does not switch enforcement off", async () => {
		await enforce();
		const entitlements = await getEnterprise()?.resolveEntitlements?.(ORG);
		expect(entitlements?.enforcedSso).toBe(false);
		expect(await decide(U.member, ORG, S.memberEmail)).toMatchObject({ kind: "sso" });
		expect(await decide(U.member, ORG, S.memberSso)).toEqual({ kind: "ok" });
	});

	it("refuses a CLI credential approved by a session that does not comply, on every use (F1)", async () => {
		const token = await cliToken(U.member, S.memberEmail);
		expect(await cliStatus(token, ORG)).toBe(200);
		await enforce();
		expect(await cliStatus(token, ORG)).toBe(403);
		expect(await cliStatus(token, ORG)).toBe(403);
		// The same credential in an organization that does not enforce is untouched.
		expect(await cliStatus(token, OTHER)).toBe(200);
		// A credential from before the approving session was recorded complies with nothing.
		expect(await cliStatus(await cliToken(U.member, null), ORG)).toBe(403);
	});

	it("accepts a CLI credential approved by a compliant session, and an owner's approved by email code", async () => {
		await enforce();
		expect(await cliStatus(await cliToken(U.member, S.memberSso), ORG)).toBe(200);
		expect(await cliStatus(await cliToken(U.owner, S.ownerEmail), ORG)).toBe(200);
	});
});
