// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The daily reconcile sweep (editions identity spec §5; GitHub reconciles IdP-linked teams daily,
// §9.2 Q13). It re-applies identity-provider state to every active member of every organization
// that maps groups, so drift — a hand change the reconcile reverts, a reconcile that failed half
// way, a SCIM change whose reconcile never ran — does not outlive a day.
//
// It also keeps the SAML half of claim capture in place: `@better-auth/sso` hands the sign-in a
// SAML attribute only through the provider's `mapping.extraFields` (../feature `ObservedSsoSignIn`),
// so every SAML provider of an organization whose source is `sso_claim` carries
// `extraFields[group_claim] = group_claim`. The settings action writes it when the claim changes;
// the sweep restores it on a provider registered or edited since.
//
// It also forgets group-claim values no sign-in has carried for CLAIM_VALUE_RETENTION_DAYS
// (`idp_claim_value_seen`, #8651 Q7), so the values an admin picks from are the ones still sent.
//
// One sweep runs at a time across every process: it holds a transaction-scoped advisory lock for
// its whole run, and a process that cannot take it skips its turn.

import { sql } from "drizzle-orm";
import type { EnterpriseWorkerStop } from "../feature";
import type { ScopeQueryRunner } from "../scope";
import { groupMappingEntitled, type GroupMappingDeps, requiredText, textColumn } from "./store";

/** How often the sweep runs. */
export const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How long a group-claim value no sign-in carries is still offered to pick. */
export const CLAIM_VALUE_RETENTION_DAYS = 90;

/** The advisory-lock key the sweep holds while it runs. */
const SWEEP_LOCK_KEY = "alethia:group-mapping-sweep";

/**
 * The user-info keys better-auth's SAML sign-in computes itself. An attribute mapped under one of
 * them is overridden by the plugin, and must never be read as the group claim.
 */
export const RESERVED_SAML_USER_INFO_KEYS: readonly string[] = ["id", "email", "name", "emailVerified"];

/** What one sweep did. */
export interface SweepReport {
  organizations: number;
  members: number;
  failed: number;
}

/** A plain object's own entries, or null when `value` is not a plain object. */
function objectEntries(value: unknown): [string, unknown][] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.entries(value);
}

/**
 * A stored SAML config with `mapping.extraFields[groupClaim] = groupClaim` added, or null when it
 * already carries it, cannot be read, or the claim is a reserved user-info key. Every other member
 * of the config is kept as stored.
 */
export function withGroupAttribute(samlConfig: string, groupClaim: string): string | null {
  if (RESERVED_SAML_USER_INFO_KEYS.includes(groupClaim)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(samlConfig);
  } catch {
    return null;
  }
  const config = objectEntries(parsed);
  if (config === null) return null;
  const configObject: Record<string, unknown> = Object.fromEntries(config);
  const mapping: Record<string, unknown> = Object.fromEntries(objectEntries(configObject.mapping) ?? []);
  const extraFields: Record<string, unknown> = Object.fromEntries(objectEntries(mapping.extraFields) ?? []);
  if (extraFields[groupClaim] === groupClaim) return null;
  extraFields[groupClaim] = groupClaim;
  mapping.extraFields = extraFields;
  configObject.mapping = mapping;
  return JSON.stringify(configObject);
}

/**
 * Writes the group attribute into every SAML provider of the organization while its source is
 * `sso_claim`. Answers how many providers were changed.
 */
export async function ensureSamlGroupAttribute(db: ScopeQueryRunner, organizationId: string): Promise<number> {
  const rows = await db.execute(sql`
    select sp.id::text as id, sp.saml_config, p.group_claim
    from sso_provider sp
    join org_sign_in_policy p on p.org_id = sp.organization_id
    where sp.organization_id = ${organizationId}::uuid
      and sp.saml_config is not null
      and p.group_source = 'sso_claim'
  `);
  let changed = 0;
  for (const row of rows) {
    const stored = textColumn(row, "saml_config");
    if (stored === null) continue;
    const next = withGroupAttribute(stored, requiredText(row, "group_claim"));
    if (next === null) continue;
    await db.execute(sql`
      update sso_provider set saml_config = ${next}
      where id = ${requiredText(row, "id")}::uuid and saml_config = ${stored}
    `);
    changed += 1;
  }
  return changed;
}

/** Every organization the sweep visits: one that maps groups, reads claims, or has a role to restore. */
async function sweptOrganizations(db: ScopeQueryRunner): Promise<string[]> {
  const rows = await db.execute(sql`
    select org_id::text as org_id from idp_group_mapping
    union
    select org_id::text from idp_managed_member_role
    union
    select org_id::text from org_sign_in_policy where group_source <> 'none'
    order by 1
  `);
  return rows.map((row) => requiredText(row, "org_id"));
}

/** The organization's active members. */
async function activeMembers(db: ScopeQueryRunner, organizationId: string): Promise<string[]> {
  const rows = await db.execute(sql`
    select user_id::text as user_id from member
    where organization_id = ${organizationId}::uuid and status = 'active'
    order by user_id
  `);
  return rows.map((row) => requiredText(row, "user_id"));
}

/**
 * One sweep: every active member of every organization that holds `groupMapping` is reconciled. A
 * member whose reconcile throws is logged and counted, and the sweep goes on. Answers null when
 * another process holds the sweep.
 */
export async function sweepGroupMappings(
  deps: GroupMappingDeps,
  reconcile: (ref: { organizationId: string; userId: string }) => Promise<unknown>,
): Promise<SweepReport | null> {
  return deps.db.transaction(async (tx) => {
    const locked = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${SWEEP_LOCK_KEY})) as locked`);
    const row: unknown = locked[0];
    if (typeof row !== "object" || row === null || Reflect.get(row, "locked") !== true) return null;

    const report: SweepReport = { organizations: 0, members: 0, failed: 0 };
    await deps.db.execute(sql`
      delete from idp_claim_value_seen
      where last_seen_at < now() - make_interval(days => ${CLAIM_VALUE_RETENTION_DAYS})
    `);
    for (const organizationId of await sweptOrganizations(deps.db)) {
      if (!(await groupMappingEntitled(deps, organizationId))) continue;
      report.organizations += 1;
      await ensureSamlGroupAttribute(deps.db, organizationId);
      for (const userId of await activeMembers(deps.db, organizationId)) {
        try {
          await reconcile({ organizationId, userId });
          report.members += 1;
        } catch (err) {
          report.failed += 1;
          console.error(`[group-mapping] the sweep failed for user ${userId} in org ${organizationId}`, err);
        }
      }
    }
    return report;
  });
}

/**
 * Starts the sweep: once shortly after boot, then every {@link SWEEP_INTERVAL_MS}. Answers how to stop
 * it; stopping waits for a sweep in flight.
 */
export function startSweep(run: () => Promise<unknown>, firstDelayMs = 0): EnterpriseWorkerStop {
  let inFlight: Promise<unknown> | null = null;
  const tick = (): void => {
    if (inFlight) return;
    inFlight = run()
      .catch((err: unknown) => console.error("[group-mapping] the sweep failed", err))
      .finally(() => {
        inFlight = null;
      });
  };
  const first = setTimeout(tick, firstDelayMs);
  const every = setInterval(tick, SWEEP_INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  return async () => {
    clearTimeout(first);
    clearInterval(every);
    if (inFlight) await inFlight;
  };
}
