// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The plugin over HTTP: a real Better Auth instance (memory adapter, email-code sign-in, the passkey
// plugin and this one), driven through `auth.handler` the way the console's server actions drive it.
// The rules behind each endpoint have their own tests; this one is about the wiring: the caller is
// the session's, a refusal answers with its code and status, the request body is checked, and adding
// a passkey takes a session that has proved a factor once the person holds one.

import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import { APIError } from "better-auth/api";
import { beforeEach, describe, expect, it } from "vitest";
import type { EncryptedSecret } from "@/types/jsonb.types";
import { DEFAULT_ORG_SIGN_IN_POLICY } from "../sign-in-policy";
import { memorySessionPolicyStore, memoryTables, type MemoryTables } from "./memory-store";
import { PASSKEY_REGISTERED_PATH, recordPasskeyRegistration, sessionPolicyPlugin } from "./plugin";
import { totpCode, totpStep } from "./totp";

const ORIGIN = "https://app.test";
const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";

let tables: MemoryTables;

/** A reversible stand-in for the keyring. */
function seal(fields: Record<string, string>): EncryptedSecret {
  return { v: 1, iv: "", tag: "", data: JSON.stringify(fields) };
}

/** Opens what {@link seal} sealed. */
function open(envelope: EncryptedSecret): Record<string, string> {
  const parsed: unknown = JSON.parse(envelope.data);
  if (typeof parsed !== "object" || parsed === null) throw new Error("not sealed here");
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}

/** A property of an unknown value. */
function prop(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** A real instance with the plugin, a signed-in caller, and the signed-in user and session ids. */
async function signedIn() {
  let lastCode = "";
  const store = memorySessionPolicyStore(tables, () => new Date());
  const auth = betterAuth({
    secret: "test-secret-test-secret-test-secret-0123",
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    database: memoryAdapter({ user: [], session: [], account: [], verification: [], passkey: [] }),
    rateLimit: { enabled: false },
    plugins: [
      emailOTP({
        async sendVerificationOTP({ otp }) {
          lastCode = otp;
        },
      }),
      passkey({ rpName: "Alethia" }),
      sessionPolicyPlugin({
        factors: { store, seal, open, now: () => new Date() },
        policy: {
          store,
          readPolicy: async () => ({ ...DEFAULT_ORG_SIGN_IN_POLICY }),
          resolveEntitlements: async () => ({ requireSecondFactor: true, sessionPolicy: true }),
        },
      }),
    ],
  });
  const json = (body: object, cookie = "") => ({
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
  await auth.handler(
    new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, json({ email: "ana@example.com", type: "sign-in" })),
  );
  const signIn = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/email-otp`, json({ email: "ana@example.com", otp: lastCode })),
  );
  expect(signIn.status).toBe(200);
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const body: unknown = await signIn.json();
  const userId = String(prop(prop(body, "user"), "id"));
  const sessionRes = await auth.handler(new Request(`${ORIGIN}/api/auth/get-session`, { headers: { cookie } }));
  const sessionId = String(prop(prop(await sessionRes.json(), "session"), "id"));
  tables.sessions.push({
    id: sessionId,
    userId,
    signInMethod: "email_otp",
    secondFactorVerifiedAt: null,
    secondFactorKind: null,
    lastActiveAt: null,
    idpMfaAsserted: null,
  });

  /** One call to the instance as the signed-in person (or, with `anonymous`, as nobody). */
  const call = async (path: string, body?: object, anonymous = false) => {
    const res = await auth.handler(
      new Request(
        `${ORIGIN}/api/auth${path}`,
        body === undefined
          ? { headers: { origin: ORIGIN, cookie: anonymous ? "" : cookie } }
          : json(body, anonymous ? "" : cookie),
      ),
    );
    const text = await res.text();
    const parsed: unknown = text ? JSON.parse(text) : null;
    return { status: res.status, body: parsed };
  };
  return { call, userId, sessionId };
}

beforeEach(() => {
  tables = memoryTables();
});

describe("the session policy plugin over HTTP", () => {
  it("refuses a caller with no session", async () => {
    const { call } = await signedIn();
    expect((await call("/alethia/second-factor/status", undefined, true)).status).toBe(401);
    expect((await call("/alethia/second-factor/totp/enrol", {}, true)).status).toBe(401);
    expect((await call("/alethia/sign-in-policy/update", { organizationId: ORG }, true)).status).toBe(401);
  });

  it("sets up, confirms and proves an authenticator app as the session's own person", async () => {
    const { call, userId, sessionId } = await signedIn();
    expect(await call("/alethia/second-factor/status")).toEqual({ status: 200, body: { totp: null, passkey: false } });

    const enrol = await call("/alethia/second-factor/totp/enrol", {});
    expect(enrol.status).toBe(200);
    const secret = String(prop(enrol.body, "secret"));
    expect(tables.factors[0]?.userId).toBe(userId);

    const now = totpStep(new Date());
    const confirm = await call("/alethia/second-factor/totp/confirm", { code: totpCode(secret, now) });
    expect(confirm.status).toBe(200);
    expect(prop(confirm.body, "recoveryCodes")).toHaveLength(10);
    expect(tables.sessions.find((s) => s.id === sessionId)?.secondFactorKind).toBe("totp");

    const reused = await call("/alethia/second-factor/verify", { code: totpCode(secret, now) });
    expect(reused).toEqual({ status: 400, body: expect.objectContaining({ code: "INVALID_CODE" }) });
    const codes = prop(confirm.body, "recoveryCodes");
    const recovery = Array.isArray(codes) ? String(codes[0]) : "";
    const verify = await call("/alethia/second-factor/verify", { code: recovery });
    expect(verify).toEqual({ status: 200, body: { kind: "recovery_code", recoveryCodesLeft: 9 } });
  });

  it("answers a missing or malformed body with a 400", async () => {
    const { call } = await signedIn();
    expect((await call("/alethia/second-factor/verify", {})).status).toBe(400);
    expect((await call("/alethia/second-factor/verify", { code: 123456 })).status).toBe(400);
    expect((await call("/alethia/sign-in-policy/update", { organizationId: "acme" })).status).toBe(400);
    expect(
      (await call("/alethia/sign-in-policy/update", { organizationId: ORG, requireSecondFactor: "yes" })).status,
    ).toBe(400);
    expect(
      (await call("/alethia/sign-in-policy/update", { organizationId: ORG, sessionIdleMinutes: "30" })).status,
    ).toBe(400);
  });

  it("answers a policy refusal with its status, code and capability", async () => {
    const { call, userId } = await signedIn();
    const notOwner = await call("/alethia/sign-in-policy/update", { organizationId: ORG, requireSecondFactor: true });
    expect(notOwner).toEqual({ status: 403, body: expect.objectContaining({ code: "NOT_AN_OWNER" }) });

    tables.owners.add(`${ORG}:${userId}`);
    tables.passkeys.add(userId);
    const written = await call("/alethia/sign-in-policy/update", {
      organizationId: ORG,
      requireSecondFactor: true,
      sessionMaxAgeMinutes: null,
    });
    expect(written.status).toBe(200);
    expect(prop(written.body, "requireSecondFactor")).toBe(true);
    expect(tables.policies.get(ORG)?.updatedBy).toBe(userId);

    const outOfBounds = await call("/alethia/sign-in-policy/update", { organizationId: ORG, sessionIdleMinutes: 5 });
    expect(outOfBounds).toEqual({ status: 400, body: expect.objectContaining({ code: "OUT_OF_BOUNDS" }) });
  });

  it("lets a person with no factor add a passkey, and asks one who holds a factor to prove it first", async () => {
    const { call, userId, sessionId } = await signedIn();
    expect((await call("/passkey/generate-register-options")).status).toBe(200);

    tables.passkeys.add(userId);
    const refused = await call("/passkey/generate-register-options");
    expect(refused).toEqual({ status: 403, body: expect.objectContaining({ code: "SECOND_FACTOR_REQUIRED" }) });
    expect((await call("/passkey/delete-passkey", { id: "nope" })).status).toBe(403);

    const row = tables.sessions.find((s) => s.id === sessionId);
    if (row) Object.assign(row, { secondFactorVerifiedAt: new Date(), secondFactorKind: "passkey" });
    expect((await call("/passkey/generate-register-options")).status).toBe(200);
  });

  it("counts a passkey registered on a session as that session's proof, and nothing for a refused one", async () => {
    const { userId, sessionId } = await signedIn();
    const store = memorySessionPolicyStore(tables, () => new Date());
    const signedInAs = { session: { id: sessionId }, user: { id: userId } };
    const row = () => tables.sessions.find((s) => s.id === sessionId);

    expect(await recordPasskeyRegistration(store, new APIError("FORBIDDEN", { code: "SECOND_FACTOR_REQUIRED" }), signedInAs)).toBe(false);
    expect(await recordPasskeyRegistration(store, { passkey: { id: "k" } }, null)).toBe(false);
    expect(row()?.secondFactorVerifiedAt).toBeNull();
    expect(await store.sessionProvedFactor(sessionId)).toBe(false);

    expect(await recordPasskeyRegistration(store, { passkey: { id: "k" } }, signedInAs)).toBe(true);
    expect(row()?.secondFactorKind).toBe("passkey");
    expect(await store.sessionProvedFactor(sessionId)).toBe(true);
  });

  it("hooks the proof onto the passkey plugin's registration endpoint only", () => {
    const plugin = sessionPolicyPlugin({
      factors: { store: memorySessionPolicyStore(tables, () => new Date()), seal, open, now: () => new Date() },
      policy: {
        store: memorySessionPolicyStore(tables, () => new Date()),
        readPolicy: async () => ({ ...DEFAULT_ORG_SIGN_IN_POLICY }),
        resolveEntitlements: async () => ({ requireSecondFactor: true, sessionPolicy: true }),
      },
    });
    const after = plugin.hooks?.after ?? [];
    expect(after).toHaveLength(1);
    const matcher = after[0]?.matcher;
    expect(PASSKEY_REGISTERED_PATH).toBe("/passkey/verify-registration");
    // The matcher only reads `path`; a context carrying just that is enough to ask it.
    const ask = (path: string) => matcher?.(Object.assign(Object.create(null), { path }));
    expect(ask("/passkey/verify-registration")).toBe(true);
    expect(ask("/passkey/verify-authentication")).toBe(false);
    expect(ask("/passkey/generate-register-options")).toBe(false);
  });
});
