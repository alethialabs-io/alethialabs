// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E9, #6898): the second factor and session lifetime, enforced by the enterprise
// sign-in policy gate, against real Postgres.
//
// Every case asks the decision core asks at org entry and on every CLI credential use
// (`signInPolicyDecision`, lib/auth/step-up.ts): it reads the session row by id and hands it to the
// gate the enterprise module registered. So what is under test is the whole path a request takes:
// the session's recorded facts, the organization's `org_sign_in_policy` row, the person's factors
// (`user_second_factor`, `passkey`) and the organization's identity providers, all as stored.
//
//  * each way a session satisfies the second-factor requirement (§6.2): a proved factor, a passkey
//    sign-in, the organization's own SSO session (and, under "require MFA from the identity
//    provider", only one whose provider asserted it); and what does not: another organization's
//    provider, a code under phishing-resistant-only;
//  * each step-up: `second_factor` for a person holding an accepted factor, `enrol_second_factor`
//    otherwise, `reauthenticate` past the absolute or the idle limit (§6.3);
//  * the idle clock: `last_active_at` written when a session is let in, at most once a minute, and
//    never for a session sent to step up;
//  * a lapsed plan keeps enforcement: an organization with no billing record is held to its policy;
//  * a session that is gone, or was never recorded, satisfies nothing that asks for anything.
//
// REQUIRES `ee/dist/index.js` (`pnpm -F @alethia/ee build`), as sso-provisioning.test.ts does; it
// skips only when the database is down.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const previousEdition = process.env.ALETHIA_EDITION;
	// Before ANY import: the edition is decided on the first read of `lib/enterprise`.
	process.env.ALETHIA_EDITION = "enterprise";
	return { previousEdition };
});

import { signInPolicyDecision } from "@/lib/auth/step-up";
import { getServiceDb } from "@/lib/db";
import {
	member,
	orgSignInPolicy,
	organization,
	passkey,
	session,
	ssoProvider,
	user,
	userSecondFactor,
} from "@/lib/db/schema";
import { editionState, getEnterprise } from "@/lib/enterprise";
import { describeIfDb } from "./db";

afterAll(() => {
	if (h.previousEdition === undefined) delete process.env.ALETHIA_EDITION;
	else process.env.ALETHIA_EDITION = h.previousEdition;
});

const RUN = randomUUID().slice(0, 8);
const db = () => getServiceDb();
const MINUTE = 60_000;

/** The organizations, each with the policy it is created with. */
const ORG = {
	none: randomUUID(), // no policy row
	factor: randomUUID(), // require a second factor
	phishing: randomUUID(), // require a passkey or security key
	idpMfa: randomUUID(), // require a second factor; the SSO session only with the IdP's MFA
	absolute: randomUUID(), // a one-hour lifetime
	idle: randomUUID(), // a fifteen-minute idle timeout
	other: randomUUID(), // owns a provider of its own
};
const ALL_ORGS = Object.values(ORG);

/** The people, by the factors they hold. */
const U = {
	bare: randomUUID(), // no factor
	app: randomUUID(), // a confirmed authenticator app
	pending: randomUUID(), // an unconfirmed authenticator app only
	key: randomUUID(), // a passkey
};
const ALL_USERS = Object.values(U);

/** The identity providers: ORG.factor's, ORG.idpMfa's, and ORG.other's. */
const ORG_IDP = randomUUID();
const MFA_IDP = randomUUID();
const OTHER_IDP = randomUUID();

/** The facts a test session is created with. */
interface SessionFacts {
	userId: string;
	ageMinutes?: number;
	idleMinutes?: number | null;
	signInMethod?: "email_otp" | "social" | "sso" | "passkey" | null;
	ssoProviderId?: string | null;
	idpMfaAsserted?: boolean | null;
	secondFactorKind?: "totp" | "recovery_code" | "passkey" | null;
}

/** Inserts a session with `facts`, a member of every organization above; answers its id. */
async function newSession(facts: SessionFacts): Promise<string> {
	const now = Date.now();
	const [row] = await db()
		.insert(session)
		.values({
			userId: facts.userId,
			token: `it-e9-${randomUUID()}`,
			expiresAt: new Date(now + 24 * 60 * MINUTE),
			createdAt: new Date(now - (facts.ageMinutes ?? 5) * MINUTE),
			updatedAt: new Date(now),
			signInMethod: facts.signInMethod === undefined ? "email_otp" : facts.signInMethod,
			ssoProviderId: facts.ssoProviderId ?? null,
			idpMfaAsserted: facts.idpMfaAsserted ?? null,
			secondFactorKind: facts.secondFactorKind ?? null,
			secondFactorVerifiedAt: facts.secondFactorKind ? new Date(now) : null,
			lastActiveAt:
				facts.idleMinutes === undefined || facts.idleMinutes === null ? null : new Date(now - facts.idleMinutes * MINUTE),
		})
		.returning({ id: session.id });
	if (!row) throw new Error("no session row");
	return row.id;
}

/** The gate's step-up for session `sessionId` of `userId` entering `organizationId`, or "ok". */
async function decide(userId: string, organizationId: string, sessionId: string | null): Promise<string> {
	return (await signInPolicyDecision({ userId, organizationId, sessionId })).kind;
}

/** The session's `last_active_at`. */
async function lastActive(sessionId: string): Promise<Date | null> {
	const [row] = await db().select({ at: session.lastActiveAt }).from(session).where(eq(session.id, sessionId));
	return row?.at ?? null;
}

describeIfDb("the second factor and session lifetime at the sign-in gate (enterprise edition)", () => {
	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);
		if (!getEnterprise()?.signInPolicyGate) throw new Error("the enterprise module registered no sign-in policy gate");

		await db()
			.insert(user)
			.values(ALL_USERS.map((id) => ({ id, email: `it-e9-gate-${id}@example.test` })));
		await db()
			.insert(organization)
			.values(ALL_ORGS.map((id) => ({ id, name: `it-e9-gate-${id.slice(0, 8)}` })));
		await db()
			.insert(member)
			.values(ALL_ORGS.flatMap((organizationId) => ALL_USERS.map((userId) => ({ organizationId, userId, role: "member" }))));
		await db()
			.insert(ssoProvider)
			.values([
				{
					id: ORG_IDP,
					issuer: "https://idp.example.test",
					domain: `e9-${RUN}.example.test`,
					providerId: `it-e9-${RUN}`,
					userId: U.bare,
					organizationId: ORG.factor,
					domainVerified: true,
				},
				{
					id: MFA_IDP,
					issuer: "https://mfa.example.test",
					domain: `e9-mfa-${RUN}.example.test`,
					providerId: `it-e9-mfa-${RUN}`,
					userId: U.bare,
					organizationId: ORG.idpMfa,
					domainVerified: true,
				},
				{
					id: OTHER_IDP,
					issuer: "https://other.example.test",
					domain: `e9-other-${RUN}.example.test`,
					providerId: `it-e9-other-${RUN}`,
					userId: U.bare,
					organizationId: ORG.other,
					domainVerified: true,
				},
			]);
		await db()
			.insert(orgSignInPolicy)
			.values([
				{ org_id: ORG.factor, require_second_factor: true },
				{ org_id: ORG.phishing, require_second_factor: true, second_factor_phishing_resistant_only: true },
				{ org_id: ORG.idpMfa, require_second_factor: true, require_idp_mfa_claim: true },
				{ org_id: ORG.absolute, session_max_age_minutes: 60 },
				{ org_id: ORG.idle, session_idle_minutes: 15 },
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
			credentialID: `it-e9-${RUN}`,
			counter: 0,
			deviceType: "singleDevice",
			backedUp: false,
			createdAt: new Date(),
		});
	});

	afterAll(async () => {
		await db().delete(organization).where(inArray(organization.id, ALL_ORGS));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	it("asks nothing of any session where the organization has no policy", async () => {
		expect(await decide(U.bare, ORG.none, await newSession({ userId: U.bare, ageMinutes: 60 * 24 * 6 }))).toBe("ok");
		expect(await decide(U.bare, ORG.none, null)).toBe("ok");
	});

	describe("requiring a second factor (§6.2)", () => {
		it("lets in a session that proved a factor, of any kind", async () => {
			for (const kind of ["totp", "recovery_code", "passkey"] as const) {
				expect(await decide(U.app, ORG.factor, await newSession({ userId: U.app, secondFactorKind: kind }))).toBe("ok");
			}
		});

		it("lets in a passkey sign-in, which is both factors", async () => {
			expect(await decide(U.key, ORG.factor, await newSession({ userId: U.key, signInMethod: "passkey" }))).toBe("ok");
		});

		it("lets in the organization's own SSO session, and not another organization's", async () => {
			const own = await newSession({ userId: U.bare, signInMethod: "sso", ssoProviderId: ORG_IDP });
			expect(await decide(U.bare, ORG.factor, own)).toBe("ok");
			const foreign = await newSession({ userId: U.bare, signInMethod: "sso", ssoProviderId: OTHER_IDP });
			expect(await decide(U.bare, ORG.factor, foreign)).toBe("enrol_second_factor");
		});

		it("asks a person with a confirmed app or a passkey to prove it", async () => {
			expect(await decide(U.app, ORG.factor, await newSession({ userId: U.app }))).toBe("second_factor");
			expect(await decide(U.key, ORG.factor, await newSession({ userId: U.key }))).toBe("second_factor");
		});

		it("asks a person with no factor, or only an unconfirmed app, to set one up", async () => {
			expect(await decide(U.bare, ORG.factor, await newSession({ userId: U.bare }))).toBe("enrol_second_factor");
			expect(await decide(U.pending, ORG.factor, await newSession({ userId: U.pending }))).toBe("enrol_second_factor");
		});

		it("holds a session with no record of how it signed in, and one that is gone", async () => {
			expect(await decide(U.app, ORG.factor, await newSession({ userId: U.app, signInMethod: null }))).toBe(
				"second_factor",
			);
			expect(await decide(U.app, ORG.factor, randomUUID())).toBe("second_factor");
			expect(await decide(U.bare, ORG.factor, null)).toBe("enrol_second_factor");
		});

		it("does not let one person's session stand in for another's", async () => {
			const theirs = await newSession({ userId: U.app, secondFactorKind: "totp" });
			expect(await decide(U.bare, ORG.factor, theirs)).toBe("enrol_second_factor");
		});

		it("keeps enforcing after the plan lapses: the organization has no billing record at all", async () => {
			expect(await decide(U.bare, ORG.factor, await newSession({ userId: U.bare }))).toBe("enrol_second_factor");
		});
	});

	describe("requiring a passkey or security key (Q32)", () => {
		it("accepts a passkey proof or a passkey sign-in, and not a code", async () => {
			expect(await decide(U.key, ORG.phishing, await newSession({ userId: U.key, secondFactorKind: "passkey" }))).toBe("ok");
			expect(await decide(U.key, ORG.phishing, await newSession({ userId: U.key, signInMethod: "passkey" }))).toBe("ok");
			expect(await decide(U.key, ORG.phishing, await newSession({ userId: U.key, secondFactorKind: "totp" }))).toBe(
				"second_factor",
			);
		});

		it("asks a person with only an authenticator app to add a passkey", async () => {
			expect(await decide(U.app, ORG.phishing, await newSession({ userId: U.app, secondFactorKind: "totp" }))).toBe(
				"enrol_second_factor",
			);
		});
	});

	describe("requiring MFA from the identity provider (Q33)", () => {
		it("lets in the organization's SSO session only when its provider asserted MFA", async () => {
			const sso = { userId: U.bare, signInMethod: "sso" as const, ssoProviderId: MFA_IDP };
			expect(await decide(U.bare, ORG.idpMfa, await newSession({ ...sso, idpMfaAsserted: true }))).toBe("ok");
			expect(await decide(U.bare, ORG.idpMfa, await newSession({ ...sso, idpMfaAsserted: false }))).toBe(
				"enrol_second_factor",
			);
			// A SAML sign-in records no assertion: its session proves Alethia's own factor instead.
			expect(await decide(U.bare, ORG.idpMfa, await newSession({ ...sso, idpMfaAsserted: null }))).toBe(
				"enrol_second_factor",
			);
			expect(
				await decide(U.app, ORG.idpMfa, await newSession({ ...sso, userId: U.app, idpMfaAsserted: false, secondFactorKind: "totp" })),
			).toBe("ok");
		});
	});

	describe("the session lifetime (§6.3)", () => {
		it("sends a session past the absolute lifetime to sign in again", async () => {
			expect(await decide(U.bare, ORG.absolute, await newSession({ userId: U.bare, ageMinutes: 59 }))).toBe("ok");
			expect(await decide(U.bare, ORG.absolute, await newSession({ userId: U.bare, ageMinutes: 61 }))).toBe(
				"reauthenticate",
			);
			expect(await decide(U.key, ORG.absolute, await newSession({ userId: U.key, signInMethod: "passkey", ageMinutes: 61 }))).toBe(
				"reauthenticate",
			);
			expect(await decide(U.bare, ORG.absolute, randomUUID())).toBe("reauthenticate");
		});

		it("sends a session idle past the timeout to sign in again, counting from its last activity", async () => {
			const old = { userId: U.bare, ageMinutes: 600 };
			expect(await decide(U.bare, ORG.idle, await newSession({ ...old, idleMinutes: 10 }))).toBe("ok");
			expect(await decide(U.bare, ORG.idle, await newSession({ ...old, idleMinutes: 20 }))).toBe("reauthenticate");
			// Never marked active: idle since it was created.
			expect(await decide(U.bare, ORG.idle, await newSession({ ...old, idleMinutes: null }))).toBe("reauthenticate");
			expect(await decide(U.bare, ORG.idle, await newSession({ userId: U.bare, ageMinutes: 10 }))).toBe("ok");
		});
	});

	describe("the idle clock", () => {
		it("marks a session active when it is let in, at most once a minute", async () => {
			const stale = await newSession({ userId: U.bare, idleMinutes: 5 });
			const before = Date.now();
			expect(await decide(U.bare, ORG.none, stale)).toBe("ok");
			expect((await lastActive(stale))?.getTime()).toBeGreaterThanOrEqual(before - 1000);

			const fresh = await newSession({ userId: U.bare });
			await db()
				.update(session)
				.set({ lastActiveAt: new Date(Date.now() - 30_000) })
				.where(eq(session.id, fresh));
			const marked = await lastActive(fresh);
			expect(await decide(U.bare, ORG.none, fresh)).toBe("ok");
			expect(await lastActive(fresh)).toEqual(marked);
		});

		it("never marks a session it sends to step up", async () => {
			const expired = await newSession({ userId: U.bare, ageMinutes: 61 });
			expect(await decide(U.bare, ORG.absolute, expired)).toBe("reauthenticate");
			expect(await lastActive(expired)).toBeNull();
			const unproved = await newSession({ userId: U.bare });
			expect(await decide(U.bare, ORG.factor, unproved)).toBe("enrol_second_factor");
			expect(await lastActive(unproved)).toBeNull();
		});

		it("never gates or marks the personal workspace", async () => {
			const s = await newSession({ userId: U.bare, ageMinutes: 60 * 24 * 6 });
			expect(await decide(U.bare, U.bare, s)).toBe("ok");
			expect(await lastActive(s)).toBeNull();
		});
	});
});
