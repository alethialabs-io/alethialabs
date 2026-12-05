// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Second factor and session policy (EDN-E9; editions identity spec §3.3, §3.4, §6.2, §6.3, §9.2
// Q30-Q34, §9.3 Q35): what a session must prove before it acts in an organization, and how long it
// may live.
//
// What this module registers (../feature `EnterpriseFeature`):
//
// - `authPlugins`: `@better-auth/passkey` (passkeys and security keys, as a phishing-resistant
//   second factor and as a sign-in that counts as both factors) and ./plugin (the person's
//   authenticator app and recovery codes, an owner's policy change, and the guard on changing a
//   passkey).
// - `signInPolicy`: ./gate, the lifetime limits and the second-factor requirement, asked after
//   enforced SSO for every session entering a real organization and on every use of a CLI
//   credential.
// - `onSsoSignIn`: ./idp-mfa, recording whether the identity provider asserted MFA.
// - `signInPolicyWrite`: ./policy-write's port, an owner's policy change for a caller core has
//   authenticated by any credential (the console, a CLI token, the approver of an agent's request),
//   under the same rules as the plugin's endpoint.
//
// Factors are TOTP, recovery codes and passkeys; no SMS and no email (Q32). Better Auth's
// `twoFactor` plugin is not used (Q31): its hook never runs on Alethia's sign-in paths, and it seals
// outside the instance keyring. The TOTP seed is sealed with `core.sealSecret`, which
// scripts/reencrypt-secrets.ts re-seals on a key rotation. Enrolling a personal factor is a console
// operation only; the CLI and MCP have no command for it.

import { passkey } from "@better-auth/passkey";
import type { CoreContext } from "@/lib/enterprise";
import type { EnterpriseFeature, EnterpriseFeatureContext } from "../feature";
import { readOrgSignInPolicy } from "../sign-in-policy";
import { sessionPolicyPart } from "./gate";
import { idpMfaListener } from "./idp-mfa";
import { sessionPolicyPlugin } from "./plugin";
import { sessionPolicyPort } from "./policy-write";
import { sqlSessionPolicyStore } from "./store";

/** The relying party name a passkey prompt shows. */
export const PASSKEY_RP_NAME = "Alethia";

/** The plugin dependencies over core: SQL through `core.db`, the keyring through core. */
function pluginDeps(core: CoreContext, ctx: EnterpriseFeatureContext) {
  const store = sqlSessionPolicyStore(core.db);
  return {
    factors: {
      store,
      seal: (fields: Record<string, string>) => core.sealSecret(fields),
      open: core.openSecret,
      now: () => new Date(),
    },
    policy: {
      store,
      readPolicy: (organizationId: string) => readOrgSignInPolicy(core.db, organizationId),
      resolveEntitlements: ctx.resolveEntitlements,
    },
  };
}

/** This module's registry entry. */
export const feature: EnterpriseFeature = {
  id: "session-policy",
  built: true,
  authPlugins: (core, ctx) => [
    passkey({
      rpName: PASSKEY_RP_NAME,
      // A passkey sign-in counts as both factors, so the authenticator must verify the person (a
      // PIN or a biometric), not only be present.
      authenticatorSelection: { userVerification: "required" },
    }),
    sessionPolicyPlugin(pluginDeps(core, ctx)),
  ],
  signInPolicy: ({ core }) =>
    sessionPolicyPart({
      store: sqlSessionPolicyStore(core.db),
      readPolicy: (organizationId) => readOrgSignInPolicy(core.db, organizationId),
      now: () => new Date(),
    }),
  onSsoSignIn: ({ core }) => idpMfaListener(sqlSessionPolicyStore(core.db)),
  signInPolicyWrite: (ctx) => sessionPolicyPort(pluginDeps(ctx.core, ctx).policy),
};
