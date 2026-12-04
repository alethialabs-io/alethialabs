// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Claim capture (editions identity spec §3.5, Q12): at each sign-in through an organization's
// identity provider, the user's `idp_claim_group_member` rows for THAT provider's claim groups are
// replaced with the groups the sign-in carried, then the member is reconciled.
//
//   - Only while the organization's `group_source` is `sso_claim`. With SCIM as the source (or none)
//     claims are ignored.
//   - A value matches a claim group only by `claim_value`, exactly: never case-insensitively, never
//     by the admin's label. An unknown value is not recorded; it maps to nothing.
//   - A sign-in that carried NO group claim is recorded as such and replaces the rows with none (it
//     grants nothing). This is how Microsoft Entra's group OVERAGE arrives — past 150 groups in a SAML
//     assertion or 200 in a JWT, Entra omits the claim and sends a link to Microsoft Graph instead.
//     Overage is unsupported: the module neither follows the link nor keeps the previous sign-in's
//     groups, both of which would be a guess about membership the token does not state.

import { type SQL, sql } from "drizzle-orm";
import type { ObservedSsoSignIn, SsoSignInListener } from "../feature";
import { groupSource } from "./reconcile";
import type { GroupMappingDeps } from "./store";

/** The activity-log action a sign-in without the group claim is recorded under. */
export const GROUP_CLAIM_MISSING_ACTION = "sso_group_claim_missing";

/** Microsoft Entra's group-claim limits, past which it omits the claim (overage). */
export const ENTRA_GROUP_CLAIM_LIMIT = { saml: 150, oidc: 200 } as const;

/** The sentence recorded for a sign-in that carried no group claim. */
export function groupClaimMissingReason(signIn: Pick<ObservedSsoSignIn, "groupClaim" | "protocol">): string {
  const limit = ENTRA_GROUP_CLAIM_LIMIT[signIn.protocol];
  return (
    `The sign-in carried no "${signIn.groupClaim}" claim, so it grants no mapped group. ` +
    `Microsoft Entra omits the claim for a user in more than ${limit} groups (group overage), ` +
    "which Alethia does not support: send only the groups assigned to the application, or use SCIM."
  );
}

/** `a, b, c` as SQL parameters. */
function paramList(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
}

/**
 * Replaces the user's claim-group rows for the provider the sign-in came through with the groups it
 * carried, in one transaction. Answers how many rows were written.
 */
export async function replaceClaimMemberships(
  deps: GroupMappingDeps,
  signIn: Pick<ObservedSsoSignIn, "userId" | "organizationId" | "ssoProviderRowId">,
  groups: readonly string[],
): Promise<number> {
  const values = [...new Set(groups)];
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`
      delete from idp_claim_group_member cgm
      using idp_claim_group g
      where g.id = cgm.group_id
        and g.sso_provider_id = ${signIn.ssoProviderRowId}::uuid
        and cgm.org_id = ${signIn.organizationId}::uuid
        and cgm.user_id = ${signIn.userId}::uuid
    `);
    if (values.length === 0) return 0;
    const inserted = await tx.execute(sql`
      insert into idp_claim_group_member (group_id, user_id, org_id)
      select g.id, ${signIn.userId}::uuid, g.org_id
      from idp_claim_group g
      where g.org_id = ${signIn.organizationId}::uuid
        and g.sso_provider_id = ${signIn.ssoProviderRowId}::uuid
        and g.claim_value in (${paramList(values)})
      on conflict (group_id, user_id) do update set observed_at = now()
      returning group_id
    `);
    return inserted.length;
  });
}

/**
 * The sign-in listener: captures the groups (see the file header), then reconciles the member. A
 * reconcile refused for want of the entitlement changes nothing; the captured rows wait for it.
 */
export function claimCaptureListener(
  deps: GroupMappingDeps,
  reconcile: (ref: { organizationId: string; userId: string }) => Promise<unknown>,
): SsoSignInListener {
  return async (signIn) => {
    if ((await groupSource(deps.db, signIn.organizationId)) !== "sso_claim") return;
    if (signIn.groups === null) {
      deps.recordActivity(
        { userId: signIn.userId, orgId: signIn.organizationId },
        GROUP_CLAIM_MISSING_ACTION,
        { type: "sso_provider", id: signIn.ssoProviderRowId },
        { decision: false, reason: groupClaimMissingReason(signIn) },
      );
      console.warn(
        `[group-mapping] sign-in for user ${signIn.userId} in org ${signIn.organizationId} carried no "${signIn.groupClaim}" claim`,
      );
    }
    await replaceClaimMemberships(deps, signIn, signIn.groups ?? []);
    await reconcile({ organizationId: signIn.organizationId, userId: signIn.userId });
  };
}
