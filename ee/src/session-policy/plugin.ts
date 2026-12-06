// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The Better Auth plugin through which the console reaches this module (editions identity spec
// §3.1, §3.3): the person's own second factor, an owner's policy change, and the rule that adding or
// removing a passkey takes a session that has proved a factor. Core has no port for these, so the
// console's server actions (app/server/actions/second-factor.ts, sign-in-policy.ts) dispatch these
// endpoints through `auth.handler` with the caller's cookies, as the SSO actions do for the SSO
// plugin's own endpoints. Every endpoint takes the caller from their session; none takes a user id.
//
// A passkey registered on a session also counts as that session's proof (EDN-E9-UI #8656, Q10):
// registering one takes a user-verifying ceremony (./index asks the authenticator for a PIN or a
// biometric), which is the same proof a passkey sign-in gives. So a person asked to set up a passkey
// by `/step-up/enrol` continues once it is added, without a second browser prompt to use it.
//
// The endpoints, all under the auth base path:
//
//   GET  /alethia/second-factor/status                 the caller's factors, without any secret
//   POST /alethia/second-factor/totp/enrol             start setting up an authenticator app
//   POST /alethia/second-factor/totp/confirm           { code } confirm it; first recovery codes
//   POST /alethia/second-factor/verify                 { code } prove a factor on this session
//   POST /alethia/second-factor/recovery-codes         { code } a new set of recovery codes
//   POST /alethia/second-factor/totp/remove            { code } remove the authenticator app
//   POST /alethia/sign-in-policy/update                { organizationId, ...columns } (owners)
//
// A refusal is an `APIError` whose body carries the refusal's `code` and a sentence safe to show;
// an entitlement refusal also carries the `capability` it needs.

import { APIError, createAuthEndpoint, createAuthMiddleware, getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import type { FactorCaller, FactorRefusalCode, FactorResult, SecondFactorDeps } from "./second-factor";
import {
  confirmTotpEnrolment,
  FACTOR_REFUSALS,
  factorStatus,
  mayAddFactor,
  regenerateRecoveryCodes,
  removeTotpFactor,
  startTotpEnrolment,
  verifySecondFactor,
} from "./second-factor";
import type { PolicyRefusalCode, PolicyWriteDeps, SessionPolicyPatch } from "./policy-write";
import { writeSessionPolicy } from "./policy-write";

/** The id of the plugin {@link sessionPolicyPlugin} returns. */
export const SESSION_POLICY_PLUGIN_ID = "alethia-session-policy";

/** The passkey plugin's endpoints that add or remove a passkey. */
export const PASSKEY_CHANGE_PATHS: readonly string[] = [
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
];

/** The passkey plugin's endpoint that stores a new passkey; a success counts as a proof on the session. */
export const PASSKEY_REGISTERED_PATH = "/passkey/verify-registration";

/** The HTTP status each refusal answers with. */
const REFUSAL_STATUS: Record<FactorRefusalCode | PolicyRefusalCode, "BAD_REQUEST" | "FORBIDDEN" | "CONFLICT" | "TOO_MANY_REQUESTS" | "PAYMENT_REQUIRED"> = {
  FACTOR_ALREADY_SET_UP: "CONFLICT",
  NO_FACTOR: "CONFLICT",
  NO_PENDING_ENROLMENT: "CONFLICT",
  INVALID_CODE: "BAD_REQUEST",
  FACTOR_LOCKED: "TOO_MANY_REQUESTS",
  SECOND_FACTOR_REQUIRED: "FORBIDDEN",
  PERSONAL_ORGANIZATION: "BAD_REQUEST",
  NOT_AN_OWNER: "FORBIDDEN",
  OUT_OF_BOUNDS: "BAD_REQUEST",
  ENTITLEMENT_REQUIRED: "PAYMENT_REQUIRED",
  OWNER_NEEDS_SECOND_FACTOR: "CONFLICT",
  OWNER_NEEDS_PASSKEY: "CONFLICT",
};

/** What the plugin needs: the person's factor operations and the owner's policy write. */
export interface SessionPolicyPluginDeps {
  factors: SecondFactorDeps;
  policy: PolicyWriteDeps;
}

/** A refusal as the endpoint's error. */
function refusalError(refusal: { code: FactorRefusalCode | PolicyRefusalCode; message: string; capability?: string }): APIError {
  const body: { code: string; message: string; capability?: string } = { code: refusal.code, message: refusal.message };
  if (refusal.capability) body.capability = refusal.capability;
  return new APIError(REFUSAL_STATUS[refusal.code], body);
}

/** An operation's value, or its refusal thrown as the endpoint's error. */
function unwrap<T>(result: FactorResult<T>): T {
  if (result.ok) return result.value;
  throw refusalError(result.refusal);
}

/** A field of a request body, when the body is an object that has it. */
function field(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
}

/** The `code` a factor endpoint is given: a short string, else a 400. */
function codeOf(body: unknown): string {
  const code = field(body, "code");
  if (typeof code !== "string" || code.trim().length === 0 || code.length > 64) {
    throw new APIError("BAD_REQUEST", { code: "INVALID_CODE", message: FACTOR_REFUSALS.INVALID_CODE });
  }
  return code.trim();
}

/** A boolean policy field: absent, or a boolean; anything else is a 400. */
function optionalBoolean(body: unknown, name: string): boolean | undefined {
  const value = field(body, name);
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  throw new APIError("BAD_REQUEST", { code: "INVALID_POLICY", message: `"${name}" must be true or false.` });
}

/** A minutes policy field: absent, null, or an integer; anything else is a 400 (bounds are the rule's). */
function optionalMinutes(body: unknown, name: string): number | null | undefined {
  const value = field(body, name);
  if (value === undefined || value === null) return value;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new APIError("BAD_REQUEST", { code: "INVALID_POLICY", message: `"${name}" must be a whole number of minutes.` });
}

/** The change a policy request asks for: only the columns it names. */
function policyPatchOf(body: unknown): SessionPolicyPatch {
  const patch: SessionPolicyPatch = {};
  const requireSecondFactor = optionalBoolean(body, "requireSecondFactor");
  if (requireSecondFactor !== undefined) patch.requireSecondFactor = requireSecondFactor;
  const phishingResistant = optionalBoolean(body, "secondFactorPhishingResistantOnly");
  if (phishingResistant !== undefined) patch.secondFactorPhishingResistantOnly = phishingResistant;
  const idpMfa = optionalBoolean(body, "requireIdpMfaClaim");
  if (idpMfa !== undefined) patch.requireIdpMfaClaim = idpMfa;
  const maxAge = optionalMinutes(body, "sessionMaxAgeMinutes");
  if (maxAge !== undefined) patch.sessionMaxAgeMinutes = maxAge;
  const idle = optionalMinutes(body, "sessionIdleMinutes");
  if (idle !== undefined) patch.sessionIdleMinutes = idle;
  return patch;
}

/** The organization a policy request names: a uuid, else a 400. */
function organizationIdOf(body: unknown): string {
  const id = field(body, "organizationId");
  if (typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  throw new APIError("BAD_REQUEST", { code: "INVALID_POLICY", message: "Name the organization." });
}

/** The signed-in caller as the factor operations see them. */
async function callerOf(
  deps: SessionPolicyPluginDeps,
  signedIn: { session: { id: string }; user: { id: string; email: string } },
): Promise<FactorCaller> {
  return {
    userId: signedIn.user.id,
    email: signedIn.user.email,
    sessionId: signedIn.session.id,
    sessionProvedFactor: await deps.factors.store.sessionProvedFactor(signedIn.session.id),
  };
}

/**
 * After a passkey was registered: records the registering session as having proved a factor, of
 * kind `passkey`. Nothing for a refused registration (`returned` is the endpoint's error) or for a
 * registration with no session behind it (the passkey plugin's pre-auth registration, which this
 * instance does not enable).
 */
export async function recordPasskeyRegistration(
  store: SecondFactorDeps["store"],
  returned: unknown,
  signedIn: { session: { id: string }; user: { id: string } } | null,
): Promise<boolean> {
  if (returned instanceof APIError || returned instanceof Error || !signedIn) return false;
  await store.markSessionVerified(signedIn.session.id, signedIn.user.id, "passkey");
  return true;
}

/**
 * The plugin: the endpoints above, the guard on adding or removing a passkey, and the proof a new
 * passkey records on its session. Typed as this
 * package's own Better Auth plugin, as `sso()` and `passkey()` are where ./index mounts them.
 */
export function sessionPolicyPlugin(deps: SessionPolicyPluginDeps): BetterAuthPlugin {
  return {
    id: SESSION_POLICY_PLUGIN_ID,
    endpoints: {
      alethiaSecondFactorStatus: createAuthEndpoint(
        "/alethia/second-factor/status",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx) => ctx.json(await factorStatus(deps.factors, ctx.context.session.user.id)),
      ),
      alethiaTotpEnrol: createAuthEndpoint(
        "/alethia/second-factor/totp/enrol",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const caller = await callerOf(deps, ctx.context.session);
          return ctx.json(unwrap(await startTotpEnrolment(deps.factors, caller)));
        },
      ),
      alethiaTotpConfirm: createAuthEndpoint(
        "/alethia/second-factor/totp/confirm",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const caller = await callerOf(deps, ctx.context.session);
          return ctx.json(unwrap(await confirmTotpEnrolment(deps.factors, caller, codeOf(ctx.body))));
        },
      ),
      alethiaSecondFactorVerify: createAuthEndpoint(
        "/alethia/second-factor/verify",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const caller = await callerOf(deps, ctx.context.session);
          return ctx.json(unwrap(await verifySecondFactor(deps.factors, caller, codeOf(ctx.body))));
        },
      ),
      alethiaRecoveryCodesRegenerate: createAuthEndpoint(
        "/alethia/second-factor/recovery-codes",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const caller = await callerOf(deps, ctx.context.session);
          return ctx.json(unwrap(await regenerateRecoveryCodes(deps.factors, caller, codeOf(ctx.body))));
        },
      ),
      alethiaTotpRemove: createAuthEndpoint(
        "/alethia/second-factor/totp/remove",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const caller = await callerOf(deps, ctx.context.session);
          const code = field(ctx.body, "code");
          return ctx.json(unwrap(await removeTotpFactor(deps.factors, caller, typeof code === "string" ? code.trim() : "")));
        },
      ),
      alethiaSignInPolicyUpdate: createAuthEndpoint(
        "/alethia/sign-in-policy/update",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const body: unknown = ctx.body;
          const result = await writeSessionPolicy(
            deps.policy,
            { userId: ctx.context.session.user.id, organizationId: organizationIdOf(body) },
            policyPatchOf(body),
          );
          if (!result.ok) throw refusalError(result.refusal);
          return ctx.json(result.value);
        },
      ),
    },
    hooks: {
      before: [
        {
          matcher: (context) => context.path !== undefined && PASSKEY_CHANGE_PATHS.includes(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            const signedIn = await getSessionFromCtx(ctx, { disableRefresh: true });
            // No session: the passkey plugin refuses the request itself.
            if (!signedIn) return;
            const caller = await callerOf(deps, signedIn);
            const allowed =
              ctx.path === "/passkey/delete-passkey"
                ? caller.sessionProvedFactor
                : await mayAddFactor(deps.factors.store, caller);
            if (!allowed) {
              throw new APIError("FORBIDDEN", {
                code: "SECOND_FACTOR_REQUIRED",
                message: FACTOR_REFUSALS.SECOND_FACTOR_REQUIRED,
              });
            }
          }),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === PASSKEY_REGISTERED_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const signedIn = await getSessionFromCtx(ctx, { disableRefresh: true });
            await recordPasskeyRegistration(deps.factors.store, ctx.context.returned, signedIn);
          }),
        },
      ],
    },
  };
}
