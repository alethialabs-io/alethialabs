// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The last verified identity provider of an organization that enforces single sign-on cannot be taken
// away (editions identity spec §3.1): not removed, and not un-verified by a change of its domain.
// Members could then satisfy enforcement through nothing, and only the owners' email-code route would
// still open the organization.
//
// ../sso-ports/provider-writes.ts asks this inside the transaction that holds the provider's row,
// after taking the organization's provider lock — the same advisory lock a registration takes, and the
// one the console's switch-on (app/server/actions/sso-enforcement.ts) takes before it checks for a
// verified provider. So a removal and a switch-on cannot both pass against the same moment: whichever
// takes the lock second sees what the first one wrote.
//
// The rule holds whatever the organization's entitlement: when the licence lapses, enforcement keeps
// enforcing (Q20/Q36), and so does this.

import { sql } from "drizzle-orm";
import type { ScopeQueryRunner } from "../scope";
import { readOrgSignInPolicy } from "../sign-in-policy";

/** The refusal for removing the last verified provider while enforcement is on. */
export const LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE =
  "This organization requires single sign-on, and this is its last verified identity provider. " +
  "Turn off enforced single sign-on before removing it.";

/** The refusal for un-verifying the last verified provider (a domain change) while enforcement is on. */
export const LAST_VERIFIED_PROVIDER_DOMAIN_MESSAGE =
  "This organization requires single sign-on, and this is its last verified identity provider. " +
  "Changing its domain would un-verify it. Add and verify another provider, or turn off enforced " +
  "single sign-on first.";

/**
 * The advisory-lock key of an organization's providers: what a registration, a removal guarded here
 * and the console's switch-on each hold for the rest of their transaction.
 */
export function providerLockKey(organizationId: string): string {
  return `sso_provider:${organizationId}`;
}

/** Takes organization `organizationId`'s provider lock for the rest of the transaction `tx` runs. */
export async function lockOrgProviders(tx: ScopeQueryRunner, organizationId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${providerLockKey(organizationId)}))`);
}

/** How many verified providers organization `organizationId` holds besides row `exceptRowId`. */
async function otherVerifiedProviders(tx: ScopeQueryRunner, organizationId: string, exceptRowId: string): Promise<number> {
  const rows = await tx.execute(sql`
    select count(*)::int as verified from sso_provider
    where organization_id = ${organizationId}::uuid and domain_verified and id <> ${exceptRowId}::uuid
  `);
  const row: unknown = rows[0];
  const n: unknown = typeof row === "object" && row !== null ? Reflect.get(row, "verified") : undefined;
  if (typeof n !== "number") throw new Error("enforced-sso: the verified-provider count returned no number");
  return n;
}

/**
 * Whether taking provider row `rowId` away from organization `organizationId` — removing it, or
 * un-verifying it — leaves an organization that enforces single sign-on with no verified provider.
 * Takes the organization's provider lock first; call it inside the write's transaction.
 *
 * @param tx the write's transaction
 * @param organizationId the provider's organization
 * @param rowId the provider's row id
 */
export async function takesLastVerifiedProvider(
  tx: ScopeQueryRunner,
  organizationId: string,
  rowId: string,
): Promise<boolean> {
  await lockOrgProviders(tx, organizationId);
  const policy = await readOrgSignInPolicy(tx, organizationId);
  if (!policy.ssoEnforced) return false;
  return (await otherVerifiedProviders(tx, organizationId, rowId)) === 0;
}
