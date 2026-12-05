// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Enforced single sign-on (EDN-E5): members of an organization must sign in through its identity
// provider (editions identity spec §6.1). Capability `enforcedSso`, Enterprise.
//
// What this module provides to ../index's registry:
//
//   signInPolicy  ./evaluator.ts — the gate's part: a session complies iff it signed in through one
//                 of the organization's verified providers; an active owner may enter by email code,
//                 recorded and alerted (./owner-bypass.ts). Asked for console requests and on every
//                 use of a CLI credential (about the session that approved it).
//   authPlugins   ./invitations.ts — refuses an invitation outside the verified domains while
//                 enforcement is on.
//
// And, outside the registry: ./provider-guard.ts, which ../sso-ports/provider-writes.ts asks before
// it removes or un-verifies a provider. Turning enforcement on and off is the console's
// (app/server/actions/sso-enforcement.ts), which writes `org_sign_in_policy` under the `enforcedSso`
// entitlement; this module only reads that row, and never asks the entitlement, so enforcement keeps
// enforcing when the licence lapses (Q20/Q36).

import type { EnterpriseFeature } from "../feature";
import { enforcedSsoPart } from "./evaluator";
import { enforcedSsoInvitationsPlugin } from "./invitations";

/** This module's registry entry. */
export const feature: EnterpriseFeature = {
  id: "enforced-sso",
  built: true,
  authPlugins: (core) => [enforcedSsoInvitationsPlugin(core.db)],
  signInPolicy: ({ core }) =>
    enforcedSsoPart({
      db: core.db,
      recordActivity: core.recordActivity,
      emitAlertEvent: core.emitAlertEvent,
      emailOrgOwners: core.emailOrgOwners,
    }),
};
