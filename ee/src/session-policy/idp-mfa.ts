// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Whether the identity provider asserted multi-factor authentication for a sign-in (editions
// identity spec §9.2 Q33), recorded on the session the sign-in created (`session.idp_mfa_asserted`)
// for the second-factor check under "require MFA from the identity provider" (./evaluate).
//
// - OIDC: the ID token's `amr` (RFC 8176) names `mfa` or `hwk`.
// - SAML: `@better-auth/sso` 1.7.29 does not hand the assertion's AuthnContext to anything
//   (../feature `ObservedSsoSignIn`), so `authnContextClassRef` is always null and a SAML sign-in is
//   recorded as NOT asserting MFA. The consequence is deliberate: with the option on, a SAML session
//   proves Alethia's own second factor. Were the plugin to expose the class reference, the values
//   below that name multi-factor would count.

import type { ObservedSsoSignIn, SsoSignInListener } from "../feature";
import type { SessionPolicyStore } from "./store";

/** The RFC 8176 `amr` values that assert more than one factor. */
const MFA_AMR_VALUES: ReadonlySet<string> = new Set(["mfa", "hwk"]);

/** SAML AuthnContextClassRef values that name multi-factor authentication. */
const MFA_AUTHN_CONTEXTS: ReadonlySet<string> = new Set([
  "https://refeds.org/profile/mfa",
  "http://schemas.microsoft.com/claims/multipleauthn",
  "urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract",
]);

/** Whether an observed sign-in asserted MFA. */
export function assertsMfa(signIn: Pick<ObservedSsoSignIn, "protocol" | "amr" | "authnContextClassRef">): boolean {
  if (signIn.protocol === "oidc") return (signIn.amr ?? []).some((value) => MFA_AMR_VALUES.has(value));
  return signIn.authnContextClassRef !== null && MFA_AUTHN_CONTEXTS.has(signIn.authnContextClassRef);
}

/** The listener that records the assertion on the session the sign-in created. */
export function idpMfaListener(store: SessionPolicyStore): SsoSignInListener {
  return async (signIn) => {
    await store.recordIdpMfa(signIn.sessionId, assertsMfa(signIn));
  };
}
