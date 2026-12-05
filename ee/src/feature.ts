// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The shape of one enterprise module's registration entry, and the entry of a module that is not
// built yet. It is its own file so that a module's directory can export its entry without
// importing ./index (which imports every module's entry, so the import would be a cycle).
//
// A module provides each thing it adds through one optional member below. ./index composes them:
// it never names a module, so the unit that builds a module flips `built` and fills members inside
// its own directory and never edits ./index.

import type { IdentityGroupsPort, SignInPolicyDecision, SignInPolicyPort } from "@alethia/enterprise-api";
import type { EnterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import type { CoreContext, EnterpriseModule, SignInPolicySession } from "@/lib/enterprise";
import type { EntitlementResolver } from "./agent-policy";

/**
 * One Better Auth plugin as the enterprise module hands it to core. Taken from core's own
 * `EnterpriseModule` type rather than from this package's `better-auth`, so a plugin built here is
 * typed as the thing core mounts.
 */
export type EnterpriseAuthPlugin = NonNullable<EnterpriseModule["authPlugins"]>[number];

/**
 * One part of the sign-in policy gate: what one module's policy asks of a session entering an
 * organization. ./index runs every module's part in registry order and answers with the first
 * step-up, so enforced SSO (asked first) is completed before a second factor is asked for.
 */
export type SignInPolicyPart = (
  session: SignInPolicySession,
  organizationId: string,
) => Promise<SignInPolicyDecision>;

/**
 * What a sign-in through an organization's identity provider was observed to carry, handed to
 * every module that listens (./sso-provisioning builds it after the sign-in completes).
 *
 * Where each value comes from at `@better-auth/sso` 1.7.29:
 *
 * - OIDC: the plugin's `provisionUser` callback receives the token response, whose ID token the
 *   plugin has already verified against the provider's keys, issuer and client id. `groups` and
 *   `amr` are read from that ID token's payload. A provider that returns no ID token yields null
 *   for both.
 * - SAML: the plugin's `provisionUser` callback receives the MAPPED user info only, not the raw
 *   assertion attributes. `groups` is read from that user info, so a SAML group attribute reaches
 *   this record only when the provider's attribute mapping carries it (`mapping.extraFields`,
 *   keyed by the attribute name the organization's `group_claim` names). The AuthnContext is not
 *   extracted by the plugin at all (samlify's login-response fields have no authentication
 *   context), so `authnContextClassRef` is always null at this version.
 */
export interface ObservedSsoSignIn {
  userId: string;
  /** The session the sign-in created. */
  sessionId: string;
  /** The organization that owns the provider. */
  organizationId: string;
  /** The provider's `provider_id` (the public name in its callback URL). */
  providerId: string;
  /** The provider's row id (`sso_provider.id`), what `session.sso_provider_id` records. */
  ssoProviderRowId: string;
  protocol: "oidc" | "saml";
  /** The claim or attribute the groups were read from (`org_sign_in_policy.group_claim`). */
  groupClaim: string;
  /** The raw values of that claim, unmatched and unchanged; null when the sign-in did not carry it. */
  groups: readonly string[] | null;
  /** The OIDC `amr` values (RFC 8176); null for SAML and for an OIDC sign-in without them. */
  amr: readonly string[] | null;
  /** The SAML AuthnContextClassRef; null at `@better-auth/sso` 1.7.29 (see above). */
  authnContextClassRef: string | null;
}

/**
 * Hears one observed sign-in. A listener that throws is logged and does not fail the sign-in or
 * stop the next listener.
 */
export type SsoSignInListener = (signIn: ObservedSsoSignIn) => Promise<void>;

/**
 * Whether a sign-in through an organization's identity provider may give the person a membership
 * they do not have yet (just-in-time provisioning). False while the organization provisions
 * through SCIM (editions identity spec §9.2 Q19).
 */
export type JitPredicate = (organizationId: string) => Promise<boolean>;

/** Stops a background loop a module started. */
export type EnterpriseWorkerStop = () => void | Promise<void>;

/** What every module member below is built from. */
export interface EnterpriseFeatureContext {
  core: CoreContext;
  /** The per-organization entitlement resolver the module's gates decide from. */
  resolveEntitlements: EntitlementResolver;
  /**
   * The identity group port as the registry composes it, so a module that changes group state
   * (SCIM's projection) reconciles through the module that maps groups without importing it.
   * Answers "nothing changed" and "not managed" while no module provides it.
   */
  identityGroups: IdentityGroupsPort;
}

/**
 * One enterprise module's registration entry: what it adds to the instance when `register(core)`
 * runs. Every member but `id`, `built` and `authPlugins` is optional; a module provides only what
 * it has.
 */
export interface EnterpriseFeature {
  /** The module's name; for the ones in ./index it is also its directory under `ee/src/`. */
  id: string;
  /** Whether the module is built. A planned module holds its place with `built: false`. */
  built: boolean;
  /**
   * The Better Auth plugins this module mounts, appended after `organization()` and `sso()` in
   * registry order.
   */
  authPlugins: (core: CoreContext, ctx: EnterpriseFeatureContext) => EnterpriseAuthPlugin[];
  /**
   * The agent policy this module gives the approval engine (core's
   * lib/approvals/enterprise-policy.ts). At most one entry provides it; `register` mounts the first.
   */
  agentPolicy?: (resolveEntitlements: EntitlementResolver) => EnterpriseAgentPolicy;
  /**
   * Starts this module's background loop (the audit-stream delivery worker) and answers how to
   * stop it. Run once per process by core's `startEnterpriseWorkers()` at boot.
   */
  start?: (ctx: EnterpriseFeatureContext) => EnterpriseWorkerStop;
  /** This module's part of the sign-in policy gate (enforced SSO; second factor and session policy). */
  signInPolicy?: (ctx: EnterpriseFeatureContext) => SignInPolicyPart;
  /** The identity group port (group mapping). At most one entry provides it; the first wins. */
  identityGroups?: (ctx: EnterpriseFeatureContext) => IdentityGroupsPort;
  /**
   * The sign-in policy port: an owner's change to the second-factor and session-lifetime policy,
   * for a caller core has authenticated by any credential. At most one entry provides it; the first
   * wins.
   */
  signInPolicyWrite?: (ctx: EnterpriseFeatureContext) => SignInPolicyPort;
  /** Hears every sign-in through an organization's identity provider (group claims, `amr`). */
  onSsoSignIn?: (ctx: EnterpriseFeatureContext) => SsoSignInListener;
  /**
   * Whether just-in-time provisioning is allowed for an organization (SCIM). Every entry that
   * provides one must allow it; with none, it is allowed.
   */
  jitAllowed?: (ctx: EnterpriseFeatureContext) => JitPredicate;
}

/** The entry of a module that is planned and not built: it registers nothing. */
export function notBuilt(id: string): EnterpriseFeature {
  return { id, built: false, authPlugins: () => [] };
}

/**
 * Whether an entry provides anything at all: a plugin, a policy, a worker, a gate part, a port, a
 * listener or a predicate. A built module provides something; a planned one provides nothing.
 */
export function providesAnything(feature: EnterpriseFeature, core: CoreContext, ctx: EnterpriseFeatureContext): boolean {
  return (
    feature.authPlugins(core, ctx).length > 0 ||
    feature.agentPolicy !== undefined ||
    feature.start !== undefined ||
    feature.signInPolicy !== undefined ||
    feature.identityGroups !== undefined ||
    feature.signInPolicyWrite !== undefined ||
    feature.onSsoSignIn !== undefined ||
    feature.jitAllowed !== undefined
  );
}
