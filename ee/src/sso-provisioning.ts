// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Access for a member who arrives through single sign-on (#6892).
//
// `@better-auth/sso` adds a person to their organization on their first sign-in through the
// organization's identity provider. It writes that `member` row with the generic adapter, so the
// organization plugin's lifecycle hooks (index.ts) are not part of that write. This module is the
// SSO path's own step: after a sign-in through an identity provider it gives the member the
// organization-wide grant their stored role maps to, reconciles seats, and records it — the same
// three things an accepted invitation does.
//
// What it grants, and to whom, is deliberately narrow:
//
//   * ONE role. Only a member whose stored role is {@link SSO_PROVISIONED_ROLE} — the role the SSO
//     plugin is configured to provision with, which core maps to the read-only viewer bundle — is
//     granted here. Any other stored role is left exactly as it is.
//   * ONLY through the organization's own provider. The organizations considered are the ones
//     that own a domain-verified SSO provider the user holds a sign-in account for. A membership
//     that came from anywhere else is not touched.
//   * ONLY a member with no access decision on record. A member who already holds any
//     user-principal grant in the organization (organization-wide or scoped, allow or deny) is
//     left alone, so a second sign-in writes nothing. So is a member of an organization that has
//     recorded a grant revocation since they joined: the activity log names the organization, not
//     the subject, so that member's state is a person's decision to make (the #3754 operator
//     command asks one), not a sign-in's.
//   * ONLY an active member. Core's `ensureMemberGrant` refuses anyone else, and this module
//     checks before it asks.
//
// It is also the SIGN-IN FAN-OUT of the identity modules (editions identity spec §5, §6; EDN-S4):
//
//   * every completed sign-in through an identity provider is handed, as an `ObservedSsoSignIn`
//     (./feature), to each registered listener — group mapping reads the group claim, the session
//     policy reads `amr`. The claims are captured by the SSO plugin's `provisionUser` callback
//     (which ./index registers with `provisionUserOnEveryLogin`), held by {@link SsoSignInCapture}
//     for the rest of the request, and joined to the session here. ./feature says what is
//     reachable at `@better-auth/sso` 1.7.29 and what is not.
//   * just-in-time provisioning is subject to a predicate the SCIM module supplies (Q19): while it
//     answers false for an organization, the membership the SSO plugin just wrote is withdrawn
//     instead of granted. With no predicate registered, every organization allows it.
//
// Runtime access to core is through the injected capabilities only (see index.ts).

import { createAuthMiddleware } from "better-auth/api";
import { sql } from "drizzle-orm";
import * as jose from "jose";
import type { CoreContext } from "@/lib/enterprise";
import type {
  EnterpriseAuthPlugin,
  JitPredicate,
  ObservedSsoSignIn,
  SsoSignInListener,
} from "./feature";
import type { ScopeQueryRunner } from "./scope";

export type { EnterpriseAuthPlugin } from "./feature";

/**
 * The membership role the SSO plugin provisions a new member with, and the only stored role this
 * module grants. It is better-auth's least-privileged built-in role; core maps it to the viewer
 * bundle. index.ts passes this same constant to the SSO plugin as `defaultRole`, so the role that
 * is written and the role that is granted cannot drift apart.
 */
export const SSO_PROVISIONED_ROLE = "member";

/** The id of the Better Auth plugin {@link ssoProvisioningPlugin} returns. */
export const SSO_PROVISIONING_PLUGIN_ID = "alethia-sso-provisioning";

/**
 * The `@better-auth/sso` endpoints that complete a sign-in through an identity provider, as the
 * route patterns better-auth matches hooks against: the OIDC callback (shared and per-provider)
 * and the SAML assertion consumer. sso-provisioning.test.ts compares this list with the endpoints
 * the installed plugin actually mounts.
 */
export const SSO_SIGN_IN_PATHS: readonly string[] = [
  "/sso/callback",
  "/sso/callback/:providerId",
  "/sso/saml2/sp/acs/:providerId",
];

/** The reason recorded in the activity log beside a grant this module wrote. */
export const SSO_GRANT_REASON =
  "Single sign-on: granted the viewer role on sign-in through the organization's identity provider.";

/** The core capabilities this module uses; `db` only as a tagged-SQL runner. */
export interface SsoProvisioningCore
  extends Pick<
    CoreContext,
    "ensureMemberGrant" | "syncOrgSeats" | "recordActivity" | "emitAlertEvent"
  > {
  db: ScopeQueryRunner;
}

/**
 * What {@link ensureSsoMemberAccess} did for one member:
 *
 *  - `granted` — the organization-wide grant was written, seats reconciled, the grant recorded.
 *  - `already-granted` — the member holds a user-principal grant already; nothing was written.
 *  - `held` — the organization has recorded a grant revocation since the member joined.
 *  - `other-role` — the stored role is not {@link SSO_PROVISIONED_ROLE}.
 *  - `not-active` — the member row is not active.
 *  - `not-a-member` — there is no member row.
 *  - `refused` — core wrote no grant (the member changed while this ran).
 *  - `jit-withdrawn` — just-in-time provisioning is not allowed for the organization, so the
 *    membership the sign-in wrote (no grant, no decision on record) was removed.
 */
export type SsoAccessOutcome =
  | "granted"
  | "already-granted"
  | "held"
  | "other-role"
  | "not-active"
  | "not-a-member"
  | "refused"
  | "jit-withdrawn";

/** One member's state in one organization, as the grant decision reads it. */
interface MembershipState {
  role: string;
  status: string;
  userGrants: number;
  revocationsSinceJoin: number;
}

/** A string column of a row, or a thrown error naming the column the query did not return. */
function stringColumn(row: object, column: string): string {
  const value: unknown = Reflect.get(row, column);
  if (typeof value === "string") return value;
  throw new Error(`sso-provisioning: row has no string "${column}"`);
}

/** A numeric column of a row, or a thrown error naming the column the query did not return. */
function numberColumn(row: object, column: string): number {
  const value: unknown = Reflect.get(row, column);
  if (typeof value === "number") return value;
  throw new Error(`sso-provisioning: row has no numeric "${column}"`);
}

/**
 * Reads one member's role, status, user-principal grant count and the organization's grant
 * revocations since they joined. Null when there is no member row. A row of a shape this module
 * does not understand throws, so a broken read is never taken for "no grants".
 */
async function readMembership(
  db: ScopeQueryRunner,
  organizationId: string,
  userId: string,
): Promise<MembershipState | null> {
  const rows = await db.execute(sql`
    select
      m.role,
      m.status,
      (select count(*)::int
         from grants g
        where g.org_id = m.organization_id and g.principal_type = 'user'
          and g.principal_id = m.user_id) as user_grants,
      (select count(*)::int
         from authz_activity_log a
        where a.org_id = m.organization_id and a.action = 'revoke'
          and a.resource_type = 'grant' and a.ts >= m.created_at) as revocations_since_join
    from member m
    where m.organization_id = ${organizationId}::uuid and m.user_id = ${userId}::uuid
    limit 1
  `);
  const row: unknown = rows[0];
  if (row === undefined) return null;
  if (typeof row !== "object" || row === null) {
    throw new Error("sso-provisioning: membership query returned a non-object row");
  }
  return {
    role: stringColumn(row, "role"),
    status: stringColumn(row, "status"),
    userGrants: numberColumn(row, "user_grants"),
    revocationsSinceJoin: numberColumn(row, "revocations_since_join"),
  };
}

/**
 * Gives a member who signed in through their organization's identity provider the
 * organization-wide grant for {@link SSO_PROVISIONED_ROLE}, when — and only when — they are an
 * active member on that role with no access decision on record (see the file header).
 *
 * Idempotent: once the grant exists, every later call answers `already-granted` and writes
 * nothing — no grant, no seat reconciliation, no activity row. A member row that predates this
 * step and never received its grant is granted on the member's next sign-in by the same rule.
 *
 * The grant is written by core's `ensureMemberGrant`, the function the invitation path calls, so
 * the row and its OpenFGA mirror are the ones the rest of the product writes. It is recorded in
 * the activity log and raised as a `system.member.joined` event only after a re-read confirms the
 * grant exists, so the log never names a grant core declined to write.
 *
 * @param core the injected core capabilities
 * @param target the member (`userId`) and organization (`organizationId`); `email` only labels the event
 */
export async function ensureSsoMemberAccess(
  core: SsoProvisioningCore,
  target: { userId: string; organizationId: string; email?: string | null },
): Promise<SsoAccessOutcome> {
  const { userId, organizationId } = target;
  const before = await readMembership(core.db, organizationId, userId);
  if (!before) return "not-a-member";
  if (before.status !== "active") return "not-active";
  if (before.userGrants > 0) return "already-granted";
  if (before.role !== SSO_PROVISIONED_ROLE) {
    console.warn(
      `[sso] member ${userId} in org ${organizationId} holds no grant and has role "${before.role}", ` +
        `which single sign-on does not provision — no grant written on sign-in.`,
    );
    return "other-role";
  }
  if (before.revocationsSinceJoin > 0) {
    console.warn(
      `[sso] member ${userId} in org ${organizationId} holds no grant and the organization has ` +
        `recorded a grant revocation since they joined — no grant written on sign-in. An ` +
        `administrator can assign their access.`,
    );
    return "held";
  }

  await core.ensureMemberGrant(organizationId, userId, SSO_PROVISIONED_ROLE);
  const after = await readMembership(core.db, organizationId, userId);
  if (!after || after.userGrants === 0) return "refused";

  await core.syncOrgSeats(organizationId);
  core.recordActivity(
    { userId, orgId: organizationId },
    "join",
    { type: "member", id: userId },
    { reason: SSO_GRANT_REASON },
  );
  core.emitAlertEvent(organizationId, "system.member.joined", {
    title: `Member joined: ${target.email ?? userId}`,
    severity: "info",
    actor_id: userId,
    resource_type: "member",
    resource_id: userId,
  });
  return "granted";
}

/**
 * The organizations a user reaches through single sign-on: each one that owns a domain-verified
 * SSO provider the user holds a sign-in account for, and in which the user has a member row.
 */
async function ssoOrganizationsOf(db: ScopeQueryRunner, userId: string): Promise<string[]> {
  const rows = await db.execute(sql`
    select distinct m.organization_id::text as organization_id
    from member m
    join sso_provider sp
      on sp.organization_id = m.organization_id and sp.domain_verified
    join account a
      on a.user_id = m.user_id and a.provider_id = sp.provider_id
    where m.user_id = ${userId}::uuid
    order by 1
  `);
  return rows.map((row: unknown) => {
    if (typeof row !== "object" || row === null) {
      throw new Error("sso-provisioning: organization query returned a non-object row");
    }
    return stringColumn(row, "organization_id");
  });
}

/**
 * Removes the membership a sign-in just wrote in an organization that does not allow just-in-time
 * provisioning, and only that one: an active member on {@link SSO_PROVISIONED_ROLE} with no
 * user-principal grant and no grant revocation since they joined — the state the SSO plugin's write
 * leaves and nothing else does. Any other membership (a provisioned member holds a grant) is left as
 * it is and answered as {@link ensureSsoMemberAccess} would answer it, without granting.
 */
export async function withdrawJitMembership(
  core: Pick<SsoProvisioningCore, "db">,
  target: { userId: string; organizationId: string },
): Promise<SsoAccessOutcome> {
  const { userId, organizationId } = target;
  const state = await readMembership(core.db, organizationId, userId);
  if (!state) return "not-a-member";
  if (state.status !== "active") return "not-active";
  if (state.userGrants > 0) return "already-granted";
  if (state.role !== SSO_PROVISIONED_ROLE) return "other-role";
  if (state.revocationsSinceJoin > 0) return "held";
  await core.db.execute(sql`
    delete from member m
    where m.organization_id = ${organizationId}::uuid and m.user_id = ${userId}::uuid
      and m.role = ${SSO_PROVISIONED_ROLE} and m.status = 'active'
      and not exists (
        select 1 from grants g
        where g.org_id = m.organization_id and g.principal_type = 'user'
          and g.principal_id = m.user_id)
  `);
  console.info(
    `[sso] org ${organizationId} does not allow just-in-time provisioning — the membership user ` +
      `${userId}'s sign-in wrote was removed.`,
  );
  return "jit-withdrawn";
}

/**
 * Runs {@link ensureSsoMemberAccess} for a user who has just signed in through an identity
 * provider, once per organization they reach through single sign-on, and reports what happened
 * in each. An organization for which `jitAllowed` answers false gets
 * {@link withdrawJitMembership} instead.
 *
 * @param core the injected core capabilities
 * @param user the signed-in user; `email` only labels the event
 * @param jitAllowed the just-in-time predicate; absent = allowed everywhere
 */
export async function provisionSsoSignIn(
  core: SsoProvisioningCore,
  user: { id: string; email?: string | null },
  jitAllowed?: JitPredicate,
): Promise<{ organizationId: string; outcome: SsoAccessOutcome }[]> {
  const results: { organizationId: string; outcome: SsoAccessOutcome }[] = [];
  for (const organizationId of await ssoOrganizationsOf(core.db, user.id)) {
    const outcome =
      jitAllowed && !(await jitAllowed(organizationId))
        ? await withdrawJitMembership(core, { userId: user.id, organizationId })
        : await ensureSsoMemberAccess(core, {
            userId: user.id,
            organizationId,
            email: user.email,
          });
    results.push({ organizationId, outcome });
  }
  return results;
}

// ── The sign-in fan-out ──────────────────────────────────────────────────────────────────────

/** The claims one sign-in carried, as the SSO plugin's `provisionUser` callback saw them. */
export interface CapturedSsoClaims {
  /** The provider's `provider_id`. */
  providerId: string;
  protocol: "oidc" | "saml";
  /**
   * OIDC: the payload of the ID token the plugin verified (empty when it returned none). SAML: the
   * plugin's mapped user info (see ./feature for what that does and does not carry).
   */
  claims: Readonly<Record<string, unknown>>;
  /** When the claims were captured, in milliseconds. */
  capturedAt: number;
}

/** What the SSO plugin hands `provisionUser` that the capture reads. */
export interface ProvisionUserData {
  user: { id: string };
  userInfo: Record<string, unknown>;
  token?: { idToken?: string | undefined } | undefined;
  provider: { providerId: string; samlConfig?: unknown };
}

/** How long captured claims wait for their sign-in's after-hook before they are dropped. */
export const SSO_CAPTURE_TTL_MS = 5 * 60 * 1000;

/** The payload of an ID token the SSO plugin has already verified, or an empty record. */
function idTokenClaims(idToken: string | undefined): Record<string, unknown> {
  if (idToken === undefined || idToken === "") return {};
  try {
    return jose.decodeJwt(idToken);
  } catch {
    return {};
  }
}

/**
 * Holds the claims of each sign-in from the SSO plugin's `provisionUser` callback (which runs
 * inside the callback endpoint, after the identity provider's response verified) until the
 * after-hook of the same request takes them. Keyed by user: a person's two sign-ins in the same
 * process at the same instant keep the later one's claims. Entries are dropped after
 * {@link SSO_CAPTURE_TTL_MS}, so a sign-in whose after-hook never ran leaves nothing behind.
 */
export class SsoSignInCapture {
  private readonly pending = new Map<string, CapturedSsoClaims>();

  /** @param now the clock, in milliseconds */
  constructor(private readonly now: () => number = Date.now) {}

  /** The SSO plugin's `provisionUser` callback: captures and never throws. */
  readonly record = (data: ProvisionUserData): void => {
    this.prune();
    const protocol = data.provider.samlConfig ? "saml" : "oidc";
    this.pending.set(data.user.id, {
      providerId: data.provider.providerId,
      protocol,
      claims: protocol === "oidc" ? idTokenClaims(data.token?.idToken) : { ...data.userInfo },
      capturedAt: this.now(),
    });
  };

  /** Takes (and forgets) the claims captured for `userId`, or null when there are none. */
  take(userId: string): CapturedSsoClaims | null {
    this.prune();
    const captured = this.pending.get(userId) ?? null;
    this.pending.delete(userId);
    return captured;
  }

  /** Drops every entry older than {@link SSO_CAPTURE_TTL_MS}. */
  private prune(): void {
    const oldest = this.now() - SSO_CAPTURE_TTL_MS;
    for (const [userId, captured] of this.pending) {
      if (captured.capturedAt < oldest) this.pending.delete(userId);
    }
  }
}

/** A claim's values as strings: one string, or the strings of an array; null for anything else. */
export function claimValues(value: unknown): string[] | null {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  return entries.filter((entry): entry is string => typeof entry === "string");
}

/**
 * The observed sign-in for a completed sign-in: the captured claims joined to the session and to
 * the provider's row, its organization and that organization's `group_claim` (default `groups`).
 * Null when the provider has no row or no organization.
 */
export async function observeSsoSignIn(
  db: ScopeQueryRunner,
  signIn: { userId: string; sessionId: string; captured: CapturedSsoClaims },
): Promise<ObservedSsoSignIn | null> {
  const rows = await db.execute(sql`
    select sp.id::text as id, sp.organization_id::text as organization_id,
           coalesce(p.group_claim, 'groups') as group_claim
    from sso_provider sp
    left join org_sign_in_policy p on p.org_id = sp.organization_id
    where sp.provider_id = ${signIn.captured.providerId}
    limit 1
  `);
  const row: unknown = rows[0];
  if (typeof row !== "object" || row === null) return null;
  const organizationId: unknown = Reflect.get(row, "organization_id");
  if (typeof organizationId !== "string") return null;
  const groupClaim = stringColumn(row, "group_claim");
  const { claims, protocol } = signIn.captured;
  return {
    userId: signIn.userId,
    sessionId: signIn.sessionId,
    organizationId,
    providerId: signIn.captured.providerId,
    ssoProviderRowId: stringColumn(row, "id"),
    protocol,
    groupClaim,
    groups: claimValues(claims[groupClaim]),
    amr: protocol === "oidc" ? claimValues(claims.amr) : null,
    authnContextClassRef: null,
  };
}

/**
 * Hands one observed sign-in to every listener in turn. A listener that throws is logged and the
 * next one still runs; nothing here fails the sign-in.
 */
export async function fanOutSsoSignIn(
  listeners: readonly SsoSignInListener[],
  signIn: ObservedSsoSignIn,
): Promise<void> {
  for (const listener of listeners) {
    try {
      await listener(signIn);
    } catch (err) {
      console.error(
        `[sso] a sign-in listener failed for user ${signIn.userId} in org ${signIn.organizationId}`,
        err,
      );
    }
  }
}

/** What the plugin below fans a sign-in out to. */
export interface SsoSignInFanOut {
  /** Holds the claims `provisionUser` captured. */
  capture: SsoSignInCapture;
  /** The listeners of the identity modules, in registry order; empty while none is built. */
  listeners: readonly SsoSignInListener[];
  /** The just-in-time predicate; absent while no module supplies one. */
  jitAllowed?: JitPredicate;
}

/** Whether a better-auth route pattern is one of {@link SSO_SIGN_IN_PATHS}. */
export function isSsoSignInPath(path: string | undefined): boolean {
  return path !== undefined && SSO_SIGN_IN_PATHS.includes(path);
}

/**
 * The Better Auth plugin that runs {@link provisionSsoSignIn} after a sign-in through an identity
 * provider, then hands the sign-in to the identity modules' listeners. It must be listed AFTER
 * `sso()`: better-auth runs plugin after-hooks in plugin order, and the SSO endpoint has by then
 * created the session and the member row this step reads.
 *
 * A request that created no session (a refused or failed sign-in) does nothing. A failure of the
 * step itself is logged and does not fail the sign-in: the member is signed in without the grant,
 * and their next sign-in runs the step again. With no listener registered, no claims are read and
 * no query beyond the grant step's is made.
 *
 * @param core the injected core capabilities
 * @param fanOut the claims capture, the listeners and the just-in-time predicate
 */
export function ssoProvisioningPlugin(
  core: SsoProvisioningCore,
  fanOut?: SsoSignInFanOut,
): EnterpriseAuthPlugin {
  return {
    id: SSO_PROVISIONING_PLUGIN_ID,
    hooks: {
      after: [
        {
          matcher: (context: { path?: string }) => isSsoSignInPath(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            const user = ctx.context.newSession?.user;
            if (!user) return;
            const captured = fanOut?.capture.take(user.id) ?? null;
            try {
              await provisionSsoSignIn(core, { id: user.id, email: user.email }, fanOut?.jitAllowed);
            } catch (err) {
              console.error(
                `[sso] could not provision access for user ${user.id} after sign-in — they are ` +
                  `signed in without a grant; the next sign-in retries.`,
                err,
              );
            }
            const sessionId = ctx.context.newSession?.session?.id;
            if (!fanOut || fanOut.listeners.length === 0 || !captured || !sessionId) return;
            try {
              const observed = await observeSsoSignIn(core.db, { userId: user.id, sessionId, captured });
              if (observed) await fanOutSsoSignIn(fanOut.listeners, observed);
            } catch (err) {
              console.error(`[sso] could not observe the sign-in of user ${user.id}`, err);
            }
          }),
        },
      ],
    },
  };
}
