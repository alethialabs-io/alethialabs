// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// What an organization's second-factor and session-lifetime policy asks of one session (editions
// identity spec §6.2, §6.3). Pure: every fact it decides from is an argument, so each branch is a
// unit test (./evaluate.test.ts) and the gate part (./gate) only gathers the facts.
//
// The order is fixed: a session past either lifetime limit is sent to sign in again first, because
// proving a second factor on a session that must end anyway is wasted effort.
//
// Nothing here reads an entitlement. A policy is enforced as it is stored: an organization whose
// plan lapses keeps the requirements its owner set (and may still switch them off, ./policy-write),
// rather than having them disappear with the plan.

import { SIGN_IN_POLICY_OK, type SignInPolicyDecision } from "@alethia/enterprise-api";
import type { SignInPolicySession } from "@/lib/enterprise";
import type { OrgSignInPolicy } from "../sign-in-policy";

/** The policy columns this module reads. */
export type SessionPolicyColumns = Pick<
  OrgSignInPolicy,
  | "requireSecondFactor"
  | "secondFactorPhishingResistantOnly"
  | "requireIdpMfaClaim"
  | "sessionMaxAgeMinutes"
  | "sessionIdleMinutes"
>;

/** The sentences a step-up carries, safe to show the person as they are. */
export const SESSION_POLICY_MESSAGES = {
  absolute: "This organization limits how long a session lasts. Sign in again to continue.",
  idle: "You were inactive for longer than this organization allows. Sign in again to continue.",
  secondFactor: "This organization requires a second factor. Confirm yours to continue.",
  enrolSecondFactor: "This organization requires a second factor. Set one up to continue.",
  passkey: "This organization requires a passkey or security key. Use yours to continue.",
  enrolPasskey: "This organization requires a passkey or security key. Add one to continue.",
} as const;

const MINUTE_MS = 60_000;

/**
 * The lifetime limits (§6.3): `reauthenticate` once the session is older than the absolute
 * lifetime (counted from `createdAt`) or has been idle longer than the idle timeout (counted from
 * `lastActiveAt`, or from `createdAt` for a session never marked active). A limit that is NULL is
 * not checked here; the instance's own session lifetime still applies.
 */
export function lifetimeDecision(
  policy: SessionPolicyColumns,
  session: Pick<SignInPolicySession, "createdAt" | "lastActiveAt">,
  now: Date,
): SignInPolicyDecision {
  const { sessionMaxAgeMinutes: maxAge, sessionIdleMinutes: idle } = policy;
  if (maxAge !== null && now.getTime() - session.createdAt.getTime() > maxAge * MINUTE_MS) {
    return { kind: "reauthenticate", capability: "sessionPolicy", message: SESSION_POLICY_MESSAGES.absolute };
  }
  const lastActive = session.lastActiveAt ?? session.createdAt;
  if (idle !== null && now.getTime() - lastActive.getTime() > idle * MINUTE_MS) {
    return { kind: "reauthenticate", capability: "sessionPolicy", message: SESSION_POLICY_MESSAGES.idle };
  }
  return SIGN_IN_POLICY_OK;
}

/**
 * Whether the session satisfies the second-factor requirement (§6.2). It does when any of these
 * holds:
 *
 * - it proved a second factor (`secondFactorVerifiedAt`), and under phishing-resistant-only that
 *   factor was a passkey;
 * - it signed in with a passkey, which is both factors at once;
 * - it signed in through one of the organization's own identity providers (`isOrgSsoSession`), and
 *   either the organization does not ask the provider to assert MFA or the provider did
 *   (`idpMfaAsserted`, recorded at sign-in by ./idp-mfa). A SAML sign-in never records an
 *   assertion (the SSO plugin does not expose the AuthnContext), so with that option on a SAML
 *   session proves Alethia's own factor instead.
 *
 * A session from before the policy columns existed has them all NULL and satisfies none of these.
 */
export function satisfiesSecondFactor(
  policy: SessionPolicyColumns,
  session: Pick<SignInPolicySession, "signInMethod" | "idpMfaAsserted" | "secondFactorVerifiedAt" | "secondFactorKind">,
  isOrgSsoSession: boolean,
): boolean {
  if (session.signInMethod === "passkey") return true;
  if (session.secondFactorVerifiedAt !== null) {
    if (!policy.secondFactorPhishingResistantOnly || session.secondFactorKind === "passkey") return true;
  }
  if (isOrgSsoSession && session.signInMethod === "sso") {
    return !policy.requireIdpMfaClaim || session.idpMfaAsserted === true;
  }
  return false;
}

/** The factors a person holds, as far as the step-up choice needs them. */
export interface HeldFactors {
  /** A confirmed authenticator app. */
  totp: boolean;
  /** At least one passkey or security key. */
  passkey: boolean;
}

/**
 * The step-up for a session that does not satisfy the requirement: prove a factor the person
 * already holds and the policy accepts, else set one up. Under phishing-resistant-only only a
 * passkey is accepted, so a person with an authenticator app and no passkey is asked to add one.
 */
export function secondFactorStepUp(policy: SessionPolicyColumns, held: HeldFactors): SignInPolicyDecision {
  if (policy.secondFactorPhishingResistantOnly) {
    return held.passkey
      ? { kind: "second_factor", capability: "requireSecondFactor", message: SESSION_POLICY_MESSAGES.passkey }
      : { kind: "enrol_second_factor", capability: "requireSecondFactor", message: SESSION_POLICY_MESSAGES.enrolPasskey };
  }
  return held.totp || held.passkey
    ? { kind: "second_factor", capability: "requireSecondFactor", message: SESSION_POLICY_MESSAGES.secondFactor }
    : {
        kind: "enrol_second_factor",
        capability: "requireSecondFactor",
        message: SESSION_POLICY_MESSAGES.enrolSecondFactor,
      };
}

/** Whether a policy asks anything of a session at all. */
export function asksAnything(policy: SessionPolicyColumns): boolean {
  return policy.requireSecondFactor || policy.sessionMaxAgeMinutes !== null || policy.sessionIdleMinutes !== null;
}
