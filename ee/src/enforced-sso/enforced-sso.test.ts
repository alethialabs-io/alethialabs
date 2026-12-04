// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Enforced single sign-on (EDN-E5): the gate's part, the owners' email-code entry, the invitation
// rule and the last-verified-provider rule, over an in-memory database that answers each statement by
// its text. The SQL itself runs against Postgres in the console's integration suite
// (apps/console/tests/integration/enforced-sso-*.test.ts).

import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInPolicySession } from "@/lib/enterprise";
import type { ScopeQueryRunner } from "../scope";
import { SSO_STEP_UP, enforcedSsoPart, roleIncludesOwner } from "./evaluator";
import { feature } from "./index";
import {
  ENFORCED_SSO_INVITATIONS_PLUGIN_ID,
  INVITATION_OUTSIDE_DOMAINS_MESSAGE,
  INVITE_MEMBER_PATH,
  emailDomain,
  enforcedSsoInvitationsPlugin,
  invitationRefusal,
} from "./invitations";
import { OWNER_BYPASS_ACTION, OWNER_BYPASS_EVENT, OWNER_BYPASS_MEMO_MAX, OWNER_BYPASS_TITLE } from "./owner-bypass";
import { providerLockKey, takesLastVerifiedProvider } from "./provider-guard";

const ORG = "a1e5c7d9-2b4f-4e6a-8c0d-3f5b7d9e1a2c";
const USER = "0c8f6a4e-3a0b-4c9e-8a43-5d1f2e9b7c10";
const SESSION = "5e7a9c1b-3d5f-4a7c-9e1b-6d8f0a2c4e6b";
const PROVIDER_ROW = "6f1c3a52-6a51-4a8e-9d55-3c0f8e1b2a77";

/** Every string inside a built `SQL` (its text and its string parameters), joined. */
function queryText(query: SQL): string {
  const seen = new Set<object>();
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object" && node !== null && !seen.has(node)) {
      seen.add(node);
      for (const value of Object.values(node)) walk(value);
    }
  };
  walk(query);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** What the stand-in database holds. */
interface FakeState {
  /** Whether the organization's policy row enforces single sign-on; undefined = no row. */
  enforced?: boolean;
  /** The organization's verified provider row ids. */
  verifiedProviders: string[];
  /** The verified domains column values of the organization's providers. */
  domains: string[];
  /** The caller's active member role, or null for no active membership. */
  role: string | null;
  /** Whether the activity log already holds the entry. */
  recorded: boolean;
}

/** A policy row as postgres-js returns it. */
function policyRow(enforced: boolean) {
  return {
    sso_enforced: enforced,
    require_second_factor: false,
    second_factor_phishing_resistant_only: false,
    require_idp_mfa_claim: false,
    session_max_age_minutes: null,
    session_idle_minutes: null,
    jit_provisioning: true,
    group_source: "none",
    group_claim: "groups",
  };
}

/** The stand-in: answers each statement by its text and records every one. */
function fakeDb(state: FakeState): { db: ScopeQueryRunner; statements: string[] } {
  const statements: string[] = [];
  const db: ScopeQueryRunner = {
    execute: async (query: SQL): Promise<unknown[]> => {
      const text = queryText(query);
      statements.push(text);
      if (text.includes("from org_sign_in_policy")) return state.enforced === undefined ? [] : [policyRow(state.enforced)];
      if (text.includes("as verified from sso_provider where id")) {
        return state.verifiedProviders.includes(PROVIDER_ROW) && text.includes(PROVIDER_ROW) ? [{ verified: 1 }] : [];
      }
      if (text.includes("count(*)::int as verified")) return [{ verified: Math.max(0, state.verifiedProviders.length - 1) }];
      if (text.startsWith("select domain from sso_provider")) return state.domains.map((domain) => ({ domain }));
      if (text.startsWith("select role from member")) return state.role === null ? [] : [{ role: state.role }];
      if (text.includes("from authz_activity_log")) return state.recorded ? [{ recorded: 1 }] : [];
      if (text.includes("pg_advisory_xact_lock")) return [];
      throw new Error(`unexpected statement: ${text}`);
    },
  };
  return { db, statements };
}

/** A recorded session of USER signed in by `method`. */
function session(patch: Partial<SignInPolicySession> = {}): SignInPolicySession {
  return {
    id: SESSION,
    userId: USER,
    createdAt: new Date("2026-12-01T09:00:00Z"),
    signInMethod: "email_otp",
    signInProvider: null,
    ssoProviderId: null,
    idpMfaAsserted: null,
    secondFactorVerifiedAt: null,
    secondFactorKind: null,
    lastActiveAt: null,
    ...patch,
  };
}

/** The facts of a session that is gone: what lib/auth/step-up.ts hands the gate. */
const ABSENT: SignInPolicySession = session({
  id: "00000000-0000-0000-0000-000000000000",
  createdAt: new Date(0),
  signInMethod: null,
});

const SSO_SESSION = session({ signInMethod: "sso", ssoProviderId: PROVIDER_ROW });

const recordActivity = vi.fn();
const emitAlertEvent = vi.fn();
const emailOrgOwners = vi.fn(async () => 1);

/** The gate's part over `state`. */
function part(state: Partial<FakeState> = {}) {
  const full: FakeState = { verifiedProviders: [PROVIDER_ROW], domains: [], role: "member", recorded: false, ...state };
  const { db, statements } = fakeDb(full);
  return { decide: enforcedSsoPart({ db, recordActivity, emitAlertEvent, emailOrgOwners }), statements, state: full };
}

beforeEach(() => {
  recordActivity.mockReset();
  emitAlertEvent.mockReset();
  emailOrgOwners.mockReset();
  emailOrgOwners.mockResolvedValue(1);
});

describe("the gate's part while the organization does not enforce single sign-on", () => {
  it.each([
    ["no policy row", undefined],
    ["enforcement off", false],
  ])("answers ok for every session with %s, reading nothing but the policy", async (_label, enforced) => {
    const { decide, statements } = part({ enforced, role: null });
    for (const s of [ABSENT, session(), SSO_SESSION, session({ signInMethod: "passkey" })]) {
      expect(await decide(s, ORG)).toEqual({ kind: "ok" });
    }
    expect(statements.every((s) => s.includes("org_sign_in_policy"))).toBe(true);
  });
});

describe("the gate's part while single sign-on is enforced", () => {
  it("answers ok for a session that signed in through one of the organization's verified providers", async () => {
    expect(await part({ enforced: true }).decide(SSO_SESSION, ORG)).toEqual({ kind: "ok" });
  });

  it.each([
    ["a session that is gone", ABSENT],
    ["a member's email-code session", session()],
    ["a social session", session({ signInMethod: "social", signInProvider: "github" })],
    ["a passkey session", session({ signInMethod: "passkey" })],
    ["an SSO session with no provider recorded", session({ signInMethod: "sso" })],
    ["a session from before the columns", session({ signInMethod: null })],
  ])("asks %s to sign in through the identity provider", async (_label, s) => {
    expect(await part({ enforced: true }).decide(s, ORG)).toEqual(SSO_STEP_UP);
  });

  it("asks an SSO session through a provider that is not one of the organization's verified ones", async () => {
    expect(await part({ enforced: true, verifiedProviders: [] }).decide(SSO_SESSION, ORG)).toEqual(SSO_STEP_UP);
  });

  it("names the capability and a sentence safe to show", () => {
    expect(SSO_STEP_UP).toMatchObject({ kind: "sso", capability: "enforcedSso" });
  });

  it("does not exempt an admin or a suspended owner on an email-code session", async () => {
    expect(await part({ enforced: true, role: "admin" }).decide(session(), ORG)).toEqual(SSO_STEP_UP);
    // A suspended owner has no ACTIVE member row, which is what the role read answers.
    expect(await part({ enforced: true, role: null }).decide(session(), ORG)).toEqual(SSO_STEP_UP);
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it("does not let an owner in on a session that is not an email code", async () => {
    const { decide } = part({ enforced: true, role: "owner" });
    expect(await decide(session({ signInMethod: "social" }), ORG)).toEqual(SSO_STEP_UP);
    expect(await decide(session({ signInMethod: "passkey" }), ORG)).toEqual(SSO_STEP_UP);
    expect(await decide(ABSENT, ORG)).toEqual(SSO_STEP_UP);
  });
});

describe("an owner's email-code entry", () => {
  it("is let in, written to the activity log, alerted and emailed to the owners", async () => {
    const { decide } = part({ enforced: true, role: "owner" });
    expect(await decide(session(), ORG)).toEqual({ kind: "ok" });
    expect(recordActivity).toHaveBeenCalledTimes(1);
    expect(recordActivity).toHaveBeenCalledWith(
      { userId: USER, orgId: ORG },
      OWNER_BYPASS_ACTION,
      { type: "session", id: SESSION },
      { reason: expect.any(String) },
    );
    expect(emitAlertEvent).toHaveBeenCalledWith(
      ORG,
      OWNER_BYPASS_EVENT,
      expect.objectContaining({ title: OWNER_BYPASS_TITLE, severity: "warning", actor_id: USER, resource_id: SESSION }),
    );
    expect(emailOrgOwners).toHaveBeenCalledWith(ORG, expect.objectContaining({ title: OWNER_BYPASS_TITLE }));
  });

  it("reads `owner,admin` as an owner", async () => {
    expect(await part({ enforced: true, role: "owner, admin" }).decide(session(), ORG)).toEqual({ kind: "ok" });
    expect(roleIncludesOwner("admin,owner")).toBe(true);
    expect(roleIncludesOwner("co-owner")).toBe(false);
  });

  it("is recorded once per session and organization, however many requests it makes", async () => {
    const { decide, statements } = part({ enforced: true, role: "owner" });
    await decide(session(), ORG);
    await decide(session(), ORG);
    await decide(session(), ORG);
    expect(recordActivity).toHaveBeenCalledTimes(1);
    expect(emitAlertEvent).toHaveBeenCalledTimes(1);
    // The activity log is asked once; the memo answers the rest.
    expect(statements.filter((s) => s.includes("authz_activity_log"))).toHaveLength(1);
  });

  it("records a second session of the same owner as its own entry", async () => {
    const { decide } = part({ enforced: true, role: "owner" });
    await decide(session(), ORG);
    await decide(session({ id: "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" }), ORG);
    expect(recordActivity).toHaveBeenCalledTimes(2);
  });

  it("is not recorded again when the activity log already holds it (another process, a restart)", async () => {
    const { decide } = part({ enforced: true, role: "owner", recorded: true });
    expect(await decide(session(), ORG)).toEqual({ kind: "ok" });
    expect(recordActivity).not.toHaveBeenCalled();
    expect(emitAlertEvent).not.toHaveBeenCalled();
  });

  it("is still let in when emailing the owners fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    emailOrgOwners.mockRejectedValue(new Error("smtp down"));
    expect(await part({ enforced: true, role: "owner" }).decide(session(), ORG)).toEqual({ kind: "ok" });
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    error.mockRestore();
  });

  it("keeps its memo bounded, reading the log again once it has started over", async () => {
    const { decide, statements } = part({ enforced: true, role: "owner" });
    const nth = (i: number) => session({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` });
    for (let i = 0; i <= OWNER_BYPASS_MEMO_MAX; i += 1) await decide(nth(i), ORG);
    const reads = () => statements.filter((s) => s.includes("authz_activity_log")).length;
    const before = reads();
    await decide(nth(0), ORG);
    expect(reads()).toBe(before + 1);
  });
});

describe("invitations while single sign-on is enforced", () => {
  /** The invitation rule over `state`. */
  function refusal(email: string, state: Partial<FakeState>) {
    const { db } = fakeDb({ verifiedProviders: [], domains: [], role: null, recorded: false, ...state });
    return invitationRefusal(db, ORG, email);
  }

  it("allows any address while enforcement is off", async () => {
    expect(await refusal("someone@elsewhere.test", { enforced: false })).toBeNull();
    expect(await refusal("someone@elsewhere.test", {})).toBeNull();
  });

  it("allows an address in a verified domain, whatever its case", async () => {
    expect(await refusal("Ana@ACME.test", { enforced: true, domains: ["acme.test"] })).toBeNull();
    expect(await refusal("bo@eu.acme.test", { enforced: true, domains: ["acme.test, eu.acme.test"] })).toBeNull();
  });

  it("refuses an address outside the verified domains, a subdomain included", async () => {
    expect(await refusal("x@elsewhere.test", { enforced: true, domains: ["acme.test"] })).toBe(INVITATION_OUTSIDE_DOMAINS_MESSAGE);
    expect(await refusal("x@eu.acme.test", { enforced: true, domains: ["acme.test"] })).toBe(INVITATION_OUTSIDE_DOMAINS_MESSAGE);
    expect(await refusal("x@acme.test", { enforced: true, domains: [] })).toBe(INVITATION_OUTSIDE_DOMAINS_MESSAGE);
    expect(await refusal("no-at-sign", { enforced: true, domains: ["acme.test"] })).toBe(INVITATION_OUTSIDE_DOMAINS_MESSAGE);
  });

  it("reads an address's domain from its last @", () => {
    expect(emailDomain("a@b@Acme.Test")).toBe("acme.test");
    expect(emailDomain("trailing@")).toBeNull();
  });
});

describe("the last verified provider", () => {
  it("is guarded only while enforcement is on, after the organization's provider lock", async () => {
    const enforced = fakeDb({ enforced: true, verifiedProviders: [PROVIDER_ROW], domains: [], role: null, recorded: false });
    expect(await takesLastVerifiedProvider(enforced.db, ORG, PROVIDER_ROW)).toBe(true);
    expect(enforced.statements[0]).toContain(providerLockKey(ORG));

    const off = fakeDb({ enforced: false, verifiedProviders: [PROVIDER_ROW], domains: [], role: null, recorded: false });
    expect(await takesLastVerifiedProvider(off.db, ORG, PROVIDER_ROW)).toBe(false);

    const two = fakeDb({ enforced: true, verifiedProviders: [PROVIDER_ROW, "x"], domains: [], role: null, recorded: false });
    expect(await takesLastVerifiedProvider(two.db, ORG, PROVIDER_ROW)).toBe(false);
  });
});

describe("the registry entry", () => {
  it("is built, and provides the gate's part and the invitation rule", () => {
    expect(feature.built).toBe(true);
    expect(feature.signInPolicy).toBeTypeOf("function");
  });

  it("guards the invite endpoint and nothing else", () => {
    const { db } = fakeDb({ verifiedProviders: [], domains: [], role: null, recorded: false });
    const plugin = enforcedSsoInvitationsPlugin(db);
    expect(plugin.id).toBe(ENFORCED_SSO_INVITATIONS_PLUGIN_ID);
    const hook = plugin.hooks?.before?.[0];
    if (!hook) throw new Error("the plugin has no before-hook");
    expect(Reflect.apply(hook.matcher, undefined, [{ path: INVITE_MEMBER_PATH }])).toBe(true);
    expect(Reflect.apply(hook.matcher, undefined, [{ path: "/organization/add-member" }])).toBe(false);
  });
});
