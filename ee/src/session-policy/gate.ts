// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// This module's part of the sign-in policy gate (editions identity spec §6.2, §6.3): asked by
// ../index for every session entering a real organization — a console request, and every use of a
// CLI credential, about the web session that approved it. It gathers the facts ./evaluate decides
// from and answers `ok` or one step-up.
//
// It also keeps the idle timeout's clock. `session.last_active_at` is written here, after a session
// has been let in, at most once a minute (./store `touchSession`). Written after the decision, not
// before, so the request being decided never counts as the activity it is measured against; and
// only on `ok`, so a session that must sign in again is never kept alive by asking. Activity is
// therefore a request that enters a real organization; a session used only in its personal
// workspace is not marked active.

import { SIGN_IN_POLICY_OK } from "@alethia/enterprise-api";
import type { SignInPolicySession } from "@/lib/enterprise";
import type { OrgSignInPolicy } from "../sign-in-policy";
import type { SignInPolicyPart } from "../feature";
import { asksAnything, lifetimeDecision, satisfiesSecondFactor, secondFactorStepUp } from "./evaluate";
import type { SessionPolicyStore } from "./store";

/** The id of a session that does not exist (lib/auth/step-up.ts `absentSignInSession`). */
const NO_SESSION_ID = "00000000-0000-0000-0000-000000000000";

/** What the part needs. */
export interface SessionPolicyGateDeps {
  store: SessionPolicyStore;
  readPolicy: (organizationId: string) => Promise<OrgSignInPolicy>;
  now: () => Date;
}

/** Whether the session signed in through one of the organization's own identity providers. */
async function isOrgSsoSession(
  store: SessionPolicyStore,
  session: SignInPolicySession,
  organizationId: string,
): Promise<boolean> {
  if (session.signInMethod !== "sso" || session.ssoProviderId === null) return false;
  return store.isOrgSsoProvider(session.ssoProviderId, organizationId);
}

/**
 * The gate part: the lifetime limits first, then the second factor; `ok` when the policy asks
 * nothing or the session satisfies it, and then the session is marked active.
 */
export function sessionPolicyPart(deps: SessionPolicyGateDeps): SignInPolicyPart {
  return async (session, organizationId) => {
    const policy = await deps.readPolicy(organizationId);
    if (asksAnything(policy)) {
      const lifetime = lifetimeDecision(policy, session, deps.now());
      if (lifetime.kind !== "ok") return lifetime;
      if (policy.requireSecondFactor) {
        const viaSso = await isOrgSsoSession(deps.store, session, organizationId);
        if (!satisfiesSecondFactor(policy, session, viaSso)) {
          return secondFactorStepUp(policy, await deps.store.heldFactors(session.userId));
        }
      }
    }
    if (session.id !== NO_SESSION_ID) {
      // The clock is bookkeeping for a later decision; failing to move it must not refuse this one.
      await deps.store.touchSession(session.id).catch((err: unknown) => {
        console.error("[session-policy] could not mark the session active", err);
      });
    }
    return SIGN_IN_POLICY_OK;
  };
}
