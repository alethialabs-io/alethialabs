// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The owner's email-code entry into an organization that enforces single sign-on (editions identity
// spec §6.1, Q5/Q6): allowed, and never silent. Each ENTRY — one session entering one organization —
// is written to the activity log, raised as an alert event, and emailed to every active owner.
//
// "Each entry", not each request: the gate is asked on every console request and every CLI call, so
// one row per request would bury the log. An entry is recorded the first time a session is seen
// entering the organization by this route. Whether it was recorded already is read from the activity
// log itself (the row this module writes), so a restart or a second instance does not record it
// again; a bounded in-process memo spares that read on every request after the first.
//
// The writes are core's (`recordActivity`, `emitAlertEvent`, `emailOrgOwners`, injected through
// `CoreContext`), so this module imports nothing of core at runtime.

import { sql } from "drizzle-orm";
import type { CoreContext, SignInPolicySession } from "@/lib/enterprise";
import type { ScopeQueryRunner } from "../scope";

/** The activity-log action an owner's email-code entry is written as. */
export const OWNER_BYPASS_ACTION = "sso_owner_bypass";

/** The resource type of that row: the session that entered. */
export const OWNER_BYPASS_RESOURCE = "session";

/** The alert event key an owner's email-code entry is raised as. */
export const OWNER_BYPASS_EVENT = "system.sso.owner_bypass";

/** The reason written on the activity row. */
export const OWNER_BYPASS_REASON = "owner_email_code_while_sso_enforced";

/** The title of the alert and of the owners' email. */
export const OWNER_BYPASS_TITLE = "An owner entered without single sign-on";

/** How many recorded entries the in-process memo keeps before it starts again. */
export const OWNER_BYPASS_MEMO_MAX = 10_000;

/** The parts of core the recorder writes through. */
export interface OwnerBypassDeps {
  db: ScopeQueryRunner;
  recordActivity: CoreContext["recordActivity"];
  emitAlertEvent: CoreContext["emitAlertEvent"];
  emailOrgOwners: CoreContext["emailOrgOwners"];
}

/** Records one owner's email-code entry, at most once per session and organization. */
export type OwnerBypassRecorder = (session: SignInPolicySession, organizationId: string) => Promise<void>;

/** Whether the activity log already holds this session's entry into this organization. */
async function alreadyRecorded(db: ScopeQueryRunner, session: SignInPolicySession, organizationId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    select 1 as recorded from authz_activity_log
    where org_id = ${organizationId}::uuid and actor_id = ${session.userId}::uuid
      and action = ${OWNER_BYPASS_ACTION} and resource_type = ${OWNER_BYPASS_RESOURCE}
      and resource_id = ${session.id}::uuid
    limit 1
  `);
  return rows.length > 0;
}

/** The sentences under the alert and the owners' email. */
export const OWNER_BYPASS_SUMMARY =
  "An owner of this organization entered it with an email code while single sign-on is enforced. " +
  "Owners keep this route so that a broken identity provider cannot lock the organization out. " +
  "The activity log records who entered and when. If you do not recognise the entry, review the " +
  "organization's owners.";

/**
 * Builds the recorder. Its memo is per process and bounded: when full it is cleared, which costs one
 * activity-log read per entry afterwards, never a second record (the read answers that).
 */
export function ownerBypassRecorder(deps: OwnerBypassDeps): OwnerBypassRecorder {
  const recorded = new Set<string>();
  return async (session, organizationId) => {
    const key = `${organizationId}:${session.id}`;
    if (recorded.has(key)) return;
    if (await alreadyRecorded(deps.db, session, organizationId)) {
      remember(recorded, key);
      return;
    }
    remember(recorded, key);
    deps.recordActivity(
      { userId: session.userId, orgId: organizationId },
      OWNER_BYPASS_ACTION,
      { type: OWNER_BYPASS_RESOURCE, id: session.id },
      { reason: OWNER_BYPASS_REASON },
    );
    const summary = OWNER_BYPASS_SUMMARY;
    deps.emitAlertEvent(organizationId, OWNER_BYPASS_EVENT, {
      title: OWNER_BYPASS_TITLE,
      summary,
      severity: "warning",
      actor_id: session.userId,
      action: OWNER_BYPASS_ACTION,
      resource_type: OWNER_BYPASS_RESOURCE,
      resource_id: session.id,
      reason: OWNER_BYPASS_REASON,
    });
    void deps.emailOrgOwners(organizationId, { title: OWNER_BYPASS_TITLE, summary }).catch((err: unknown) => {
      console.error("[enforced-sso] could not email the owners about an email-code entry", err);
    });
  };
}

/** Adds `key` to the memo, clearing it first when it is full. */
function remember(memo: Set<string>, key: string): void {
  if (memo.size >= OWNER_BYPASS_MEMO_MAX) memo.clear();
  memo.add(key);
}
