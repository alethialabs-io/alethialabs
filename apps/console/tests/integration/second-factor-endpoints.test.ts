// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (EDN-E9, #6898): the enterprise session-policy module's endpoints, through the real
// Better Auth instance (`auth.handler`, as the console's server actions reach them) and real
// Postgres.
//
// Each request carries a real session cookie: a `session` row inserted here and its token signed
// with the instance's own secret, exactly as Better Auth signs it, so the module resolves the caller
// the way it does in production.
//
//  * an authenticator app: set up (the seed stored sealed under the keyring, never in the clear),
//    confirmed with a code (ten recovery codes, stored as SHA-256 hashes; the session records the
//    proof), proved on a new session; a code is accepted once;
//  * recovery codes are single use, and a new set replaces the old;
//  * five wrong codes lock the factor, and a locked factor refuses a right code;
//  * the policy write: owners only; Pro may require a second factor and may not set a lifetime,
//    Enterprise may do both (Q35); after a lapse the owner may switch it off but not tighten it;
//    requiring a factor takes an owner who holds one; the other modules' columns are left alone.
//
// REQUIRES `ee/dist/index.js` (`pnpm -F @alethia/ee build`); skips only when the database is down.

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const previousEdition = process.env.ALETHIA_EDITION;
	const previousRateLimit = process.env.ALETHIA_AUTH_RATE_LIMIT;
	const previousCredKey = process.env.ALETHIA_CRED_ENCRYPTION_KEY;
	// Before ANY import: the edition is decided on the first read of `lib/enterprise`, and the
	// auth instance reads its rate limit when it is built. Every request here comes from one
	// address, and the lockout under test is the module's, not the limiter's.
	process.env.ALETHIA_EDITION = "enterprise";
	process.env.ALETHIA_AUTH_RATE_LIMIT = "0";
	// Setting up an authenticator app seals its seed under the keyring (lib/crypto/secrets.ts). A
	// throwaway key generated for this run only, unless the environment already provides one.
	process.env.ALETHIA_CRED_ENCRYPTION_KEY ||= Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
	return { previousEdition, previousRateLimit, previousCredKey };
});

import { auth } from "@/lib/auth";
import { getServiceDb } from "@/lib/db";
import {
	member,
	organization,
	organizationBilling,
	orgSignInPolicy,
	passkey,
	session,
	user,
	userSecondFactor,
} from "@/lib/db/schema";
import { editionState } from "@/lib/enterprise";
import { describeIfDb } from "./db";

afterAll(() => {
	if (h.previousEdition === undefined) delete process.env.ALETHIA_EDITION;
	else process.env.ALETHIA_EDITION = h.previousEdition;
	if (h.previousRateLimit === undefined) delete process.env.ALETHIA_AUTH_RATE_LIMIT;
	else process.env.ALETHIA_AUTH_RATE_LIMIT = h.previousRateLimit;
	if (h.previousCredKey === undefined) delete process.env.ALETHIA_CRED_ENCRYPTION_KEY;
	else process.env.ALETHIA_CRED_ENCRYPTION_KEY = h.previousCredKey;
});

const db = () => getServiceDb();

const U = {
	owner: randomUUID(), // owns every organization; sets up an authenticator app below
	keyOwner: randomUUID(), // owns ORG.enterprise too; holds only a passkey
	bareOwner: randomUUID(), // owns ORG.enterprise too; holds no factor
	member: randomUUID(), // a member, not an owner
	locked: randomUUID(), // used for the lockout
};
const ALL_USERS = Object.values(U);

const ORG = {
	pro: randomUUID(),
	enterprise: randomUUID(),
	lapsed: randomUUID(), // no billing record; a policy set while it was paid
};
const ALL_ORGS = Object.values(ORG);

// ── TOTP, as an authenticator app computes it (RFC 6238: SHA-1, six digits, 30 seconds) ──────

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The seed's bytes. */
function base32Bytes(seed: string): Buffer {
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (const char of seed) {
		value = (value << 5) | BASE32.indexOf(char);
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	return Buffer.from(out);
}

/** The code `seed` shows `offset` steps from now. */
function code(seed: string, offset = 0): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
	const digest = createHmac("sha1", base32Bytes(seed)).update(counter).digest();
	const at = (digest[digest.length - 1] ?? 0) & 0x0f;
	return String((digest.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A six-digit code that is none of the codes `seed` accepts now. */
function wrongCode(seed: string): string {
	const accepted = new Set([code(seed, -1), code(seed), code(seed, 1)]);
	for (let n = 0; ; n += 1) {
		const candidate = String(n).padStart(6, "0");
		if (!accepted.has(candidate)) return candidate;
	}
}

// ── A signed-in caller ───────────────────────────────────────────────────────────────────────

/** A new session row for `userId`, and the cookie that carries it. */
async function signIn(userId: string): Promise<{ sessionId: string; cookie: string }> {
	const ctx = await auth.$context;
	const token = randomBytes(24).toString("hex");
	const [row] = await db()
		.insert(session)
		.values({
			userId,
			token,
			// A full default lifetime (7 days), so reading it is not a refresh that sets a cookie.
			expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
			signInMethod: "email_otp",
		})
		.returning({ id: session.id });
	if (!row) throw new Error("no session row");
	const signature = createHmac("sha256", ctx.secret).update(token).digest("base64");
	const cookie = `${ctx.authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}`;
	return { sessionId: row.id, cookie };
}

/** One request to the auth handler as `caller`: a GET without `body`, a POST with one. */
async function call(caller: { cookie: string }, path: string, body?: object): Promise<{ status: number; body: unknown }> {
	const origin = (await auth.$context).baseURL.replace(/\/api\/auth\/?$/, "");
	const res = await auth.handler(
		new Request(`${origin}/api/auth${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { origin, cookie: caller.cookie, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
	const text = await res.text();
	return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** A property of an unknown value. */
function prop(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** The person's stored factor row. */
async function factorRow(userId: string) {
	const [row] = await db().select().from(userSecondFactor).where(eq(userSecondFactor.user_id, userId));
	return row;
}

/** The session's recorded proof. */
async function proofOf(sessionId: string) {
	const [row] = await db()
		.select({ kind: session.secondFactorKind, at: session.secondFactorVerifiedAt })
		.from(session)
		.where(eq(session.id, sessionId));
	return row;
}

/** Sets up and confirms an authenticator app for `userId`; answers its seed and recovery codes. */
async function enrol(userId: string): Promise<{ seed: string; recoveryCodes: string[] }> {
	const caller = await signIn(userId);
	const started = await call(caller, "/alethia/second-factor/totp/enrol", {});
	expect(started.status).toBe(200);
	const seed = String(prop(started.body, "secret"));
	const confirmed = await call(caller, "/alethia/second-factor/totp/confirm", { code: code(seed) });
	expect(confirmed.status).toBe(200);
	const codes = prop(confirmed.body, "recoveryCodes");
	if (!Array.isArray(codes)) throw new Error("no recovery codes");
	return { seed, recoveryCodes: codes.map(String) };
}

describeIfDb("the session-policy module's endpoints (enterprise edition)", () => {
	let owner: { seed: string; recoveryCodes: string[] };

	beforeAll(async () => {
		const edition = editionState();
		if (edition.kind !== "enterprise") throw new Error(`expected the enterprise edition, got ${edition.kind}`);

		await db()
			.insert(user)
			.values(ALL_USERS.map((id) => ({ id, email: `it-e9-sf-${id}@example.test` })));
		await db()
			.insert(organization)
			.values(ALL_ORGS.map((id) => ({ id, name: `it-e9-sf-${id.slice(0, 8)}` })));
		await db()
			.insert(member)
			.values([
				...ALL_ORGS.map((organizationId) => ({ organizationId, userId: U.owner, role: "owner" })),
				{ organizationId: ORG.enterprise, userId: U.keyOwner, role: "owner" },
				{ organizationId: ORG.enterprise, userId: U.bareOwner, role: "owner" },
				{ organizationId: ORG.enterprise, userId: U.member, role: "member" },
			]);
		await db()
			.insert(organizationBilling)
			.values([
				{ organizationId: ORG.pro, plan: "pro", status: "active" },
				{ organizationId: ORG.enterprise, plan: "enterprise", status: "active" },
			]);
		await db().insert(orgSignInPolicy).values({
			org_id: ORG.lapsed,
			require_second_factor: true,
			require_idp_mfa_claim: true,
			session_idle_minutes: 30,
		});
		await db().insert(passkey).values({
			userId: U.keyOwner,
			publicKey: "cHVibGlj",
			credentialID: `it-e9-sf-${U.keyOwner}`,
			counter: 0,
			deviceType: "singleDevice",
			backedUp: false,
			createdAt: new Date(),
		});
		owner = await enrol(U.owner);
	});

	afterAll(async () => {
		await db().delete(organization).where(inArray(organization.id, ALL_ORGS));
		await db().delete(user).where(inArray(user.id, ALL_USERS));
	});

	describe("an authenticator app", () => {
		it("is stored sealed under the keyring, confirmed, with ten recovery codes kept only as hashes", async () => {
			const row = await factorRow(U.owner);
			expect(row?.verified_at).not.toBeNull();
			expect(row?.secret).toMatchObject({ v: expect.any(Number), kid: expect.any(String), iv: expect.any(String) });
			expect(JSON.stringify(row?.secret)).not.toContain(owner.seed);
			expect(row?.recovery_code_hashes).toHaveLength(10);
			for (const hash of row?.recovery_code_hashes ?? []) expect(hash).toMatch(/^[0-9a-f]{64}$/);
			expect(JSON.stringify(row?.recovery_code_hashes)).not.toContain(owner.recoveryCodes[0]);
		});

		it("is proved on a new session, which records the proof; a code is accepted once", async () => {
			const caller = await signIn(U.owner);
			expect((await proofOf(caller.sessionId))?.kind).toBeNull();
			// The confirmation used the current step's code; the next step's is still unused.
			const next = code(owner.seed, 1);
			const proved = await call(caller, "/alethia/second-factor/verify", { code: next });
			expect(proved).toEqual({ status: 200, body: { kind: "totp", recoveryCodesLeft: null } });
			expect((await proofOf(caller.sessionId))?.kind).toBe("totp");
			const replay = await call(caller, "/alethia/second-factor/verify", { code: next });
			expect(replay).toEqual({ status: 400, body: expect.objectContaining({ code: "INVALID_CODE" }) });
		});

		it("cannot be replaced from a session that has not proved the factor already held", async () => {
			const caller = await signIn(U.owner);
			const again = await call(caller, "/alethia/second-factor/totp/enrol", {});
			expect(again.status).toBe(403);
			expect(prop(again.body, "code")).toBe("SECOND_FACTOR_REQUIRED");
		});

		it("answers the person's own status", async () => {
			const status = await call(await signIn(U.owner), "/alethia/second-factor/status");
			expect(status.status).toBe(200);
			expect(status.body).toMatchObject({ totp: { verified: true, locked: false }, passkey: false });
		});
	});

	describe("recovery codes", () => {
		it("are used once", async () => {
			const caller = await signIn(U.owner);
			const first = owner.recoveryCodes[0] ?? "";
			const used = await call(caller, "/alethia/second-factor/verify", { code: first });
			expect(used.status).toBe(200);
			expect(prop(used.body, "kind")).toBe("recovery_code");
			expect((await proofOf(caller.sessionId))?.kind).toBe("recovery_code");
			const again = await call(await signIn(U.owner), "/alethia/second-factor/verify", { code: first });
			expect(again).toEqual({ status: 400, body: expect.objectContaining({ code: "INVALID_CODE" }) });
			expect((await factorRow(U.owner))?.recovery_code_hashes).toHaveLength(9);
		});

		it("are used once even when two requests carry the same code at the same time", async () => {
			const second = owner.recoveryCodes[1] ?? "";
			const [a, b] = await Promise.all([
				call(await signIn(U.owner), "/alethia/second-factor/verify", { code: second }),
				call(await signIn(U.owner), "/alethia/second-factor/verify", { code: second }),
			]);
			expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 400]);
			expect((await factorRow(U.owner))?.recovery_code_hashes).toHaveLength(8);
		});
	});

	describe("the lockout", () => {
		it("locks after five wrong codes, and a locked factor refuses a right one", async () => {
			const { seed, recoveryCodes } = await enrol(U.locked);
			const caller = await signIn(U.locked);
			for (let i = 0; i < 5; i += 1) {
				const wrong = await call(caller, "/alethia/second-factor/verify", { code: wrongCode(seed) });
				expect(prop(wrong.body, "code")).toBe("INVALID_CODE");
			}
			const row = await factorRow(U.locked);
			expect(row?.locked_until?.getTime()).toBeGreaterThan(Date.now());
			const refused = await call(caller, "/alethia/second-factor/verify", { code: recoveryCodes[0] ?? "" });
			expect(refused).toEqual({ status: 429, body: expect.objectContaining({ code: "FACTOR_LOCKED" }) });
			expect((await proofOf(caller.sessionId))?.kind).toBeNull();
			expect((await factorRow(U.locked))?.recovery_code_hashes).toHaveLength(10);

			// Once the lock has passed, a right code is accepted and the count starts again.
			await db()
				.update(userSecondFactor)
				.set({ locked_until: new Date(Date.now() - 1000) })
				.where(eq(userSecondFactor.user_id, U.locked));
			const accepted = await call(caller, "/alethia/second-factor/verify", { code: recoveryCodes[0] ?? "" });
			expect(accepted.status).toBe(200);
			expect((await factorRow(U.locked))?.failed_count).toBe(0);
		});
	});

	describe("the policy write", () => {
		/** The stored row of `organizationId`. */
		async function policyRow(organizationId: string) {
			const [row] = await db().select().from(orgSignInPolicy).where(eq(orgSignInPolicy.org_id, organizationId));
			return row;
		}

		it("refuses anyone but an owner, and the personal workspace", async () => {
			const asMember = await call(await signIn(U.member), "/alethia/sign-in-policy/update", {
				organizationId: ORG.enterprise,
				requireSecondFactor: true,
			});
			expect(asMember).toEqual({ status: 403, body: expect.objectContaining({ code: "NOT_AN_OWNER" }) });
			const personal = await call(await signIn(U.owner), "/alethia/sign-in-policy/update", {
				organizationId: U.owner,
				requireSecondFactor: true,
			});
			expect(personal).toEqual({ status: 400, body: expect.objectContaining({ code: "PERSONAL_ORGANIZATION" }) });
			expect(await policyRow(ORG.enterprise)).toBeUndefined();
		});

		it("lets Pro require a second factor, and not set a lifetime (Q35)", async () => {
			const caller = await signIn(U.owner);
			const factor = await call(caller, "/alethia/sign-in-policy/update", {
				organizationId: ORG.pro,
				requireSecondFactor: true,
			});
			expect(factor.status).toBe(200);
			const lifetime = await call(caller, "/alethia/sign-in-policy/update", {
				organizationId: ORG.pro,
				sessionMaxAgeMinutes: 720,
			});
			expect(lifetime).toEqual({
				status: 402,
				body: expect.objectContaining({ code: "ENTITLEMENT_REQUIRED", capability: "sessionPolicy" }),
			});
			expect(await policyRow(ORG.pro)).toMatchObject({
				require_second_factor: true,
				session_max_age_minutes: null,
				updated_by: U.owner,
			});
		});

		it("lets Enterprise set both, within the bounds, and leaves the other modules' columns alone", async () => {
			await db()
				.insert(orgSignInPolicy)
				.values({ org_id: ORG.enterprise, jit_provisioning: false, group_claim: "roles" });
			const caller = await signIn(U.owner);
			const written = await call(caller, "/alethia/sign-in-policy/update", {
				organizationId: ORG.enterprise,
				requireSecondFactor: true,
				sessionMaxAgeMinutes: 43200,
				sessionIdleMinutes: 15,
			});
			expect(written.status).toBe(200);
			expect(await policyRow(ORG.enterprise)).toMatchObject({
				require_second_factor: true,
				session_max_age_minutes: 43200,
				session_idle_minutes: 15,
				jit_provisioning: false,
				group_claim: "roles",
			});
			const tooShort = await call(caller, "/alethia/sign-in-policy/update", {
				organizationId: ORG.enterprise,
				sessionIdleMinutes: 14,
			});
			expect(tooShort).toEqual({ status: 400, body: expect.objectContaining({ code: "OUT_OF_BOUNDS" }) });
		});

		it("requires an owner to hold the factor they require", async () => {
			await db()
				.update(orgSignInPolicy)
				.set({ require_second_factor: false, second_factor_phishing_resistant_only: false })
				.where(eq(orgSignInPolicy.org_id, ORG.enterprise));
			const bare = await call(await signIn(U.bareOwner), "/alethia/sign-in-policy/update", {
				organizationId: ORG.enterprise,
				requireSecondFactor: true,
			});
			expect(bare).toEqual({ status: 409, body: expect.objectContaining({ code: "OWNER_NEEDS_SECOND_FACTOR" }) });
			const appOnly = await call(await signIn(U.owner), "/alethia/sign-in-policy/update", {
				organizationId: ORG.enterprise,
				requireSecondFactor: true,
				secondFactorPhishingResistantOnly: true,
			});
			expect(appOnly).toEqual({ status: 409, body: expect.objectContaining({ code: "OWNER_NEEDS_PASSKEY" }) });
			const withKey = await call(await signIn(U.keyOwner), "/alethia/sign-in-policy/update", {
				organizationId: ORG.enterprise,
				requireSecondFactor: true,
				secondFactorPhishingResistantOnly: true,
			});
			expect(withKey.status).toBe(200);
			expect(
				await db()
					.select({ by: orgSignInPolicy.updated_by })
					.from(orgSignInPolicy)
					.where(and(eq(orgSignInPolicy.org_id, ORG.enterprise), eq(orgSignInPolicy.second_factor_phishing_resistant_only, true))),
			).toEqual([{ by: U.keyOwner }]);
		});

		it("after a lapse, lets the owner switch the policy off but not tighten it", async () => {
			const caller = await signIn(U.owner);
			const tighter = await call(caller, "/alethia/sign-in-policy/update", {
				organizationId: ORG.lapsed,
				sessionIdleMinutes: 15,
			});
			expect(tighter).toEqual({
				status: 402,
				body: expect.objectContaining({ code: "ENTITLEMENT_REQUIRED", capability: "sessionPolicy" }),
			});
			const off = await call(caller, "/alethia/sign-in-policy/update", {
				organizationId: ORG.lapsed,
				requireSecondFactor: false,
				requireIdpMfaClaim: false,
				sessionIdleMinutes: null,
			});
			expect(off.status).toBe(200);
			expect(await policyRow(ORG.lapsed)).toMatchObject({
				require_second_factor: false,
				require_idp_mfa_claim: false,
				session_idle_minutes: null,
			});
		});
	});
});
