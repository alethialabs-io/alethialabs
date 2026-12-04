// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// THE READS FOR enforced single sign-on (EDN-E5): the organization's sign-in policy for SSO.
//
// Empty on purpose (EDN-S4): the seams unit registers this sub-router in lib/rpc/router.ts so the
// feature lane adds its procedures here and never edits the router (ADR 0005 D1, stress test R10).
// Each procedure it adds reads through `query` (lib/rpc/base.ts), whose actor is bound to the
// request's org address, and decides its capability's entitlement as the page does.

/** The sso-enforcement read router; its procedures are added by the lane that builds the feature. */
export const ssoEnforcementRouter = {};
