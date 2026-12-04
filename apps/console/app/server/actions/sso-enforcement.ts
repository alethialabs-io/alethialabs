"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Turning enforced single sign-on on and off (EDN-E5; editions identity spec §3.1, §6.1). The read
// half is lib/rpc/procedures/sso-enforcement.ts; what a session must do once it is on is the
// enterprise module's part of the sign-in policy gate (ee/src/enforced-sso), which reads the row this
// writes.
//
// WHO. An ACTIVE OWNER of the addressed organization, holding the `enforcedSso` entitlement. The PDP
// is asked `member:manage_members` first (the SSO settings' own bar, and what binds the addressed
// org); the owner rule is then read from the member row, because the decision (Q5/Q6) is about
// owners and no permission key names it. Without the entitlement — never bought, or a lapsed licence —
// the setting is read-only: refused here, while an organization that enforced it keeps enforcing it
// (Q20/Q36).
//
// THE RULES A CHECK CANNOT EXPRESS (§3.1). Switching on needs a verified provider. That read, and the
// write, run inside one transaction holding the organization's provider lock — the advisory lock a
// provider registration takes and ee's removal guard takes before it refuses to remove the last
// verified provider (ee/src/enforced-sso/provider-guard.ts) — so a switch-on and a removal cannot
// both pass. The key is the same string on both sides; core does not import ee/, so it is spelled
// here too (`providerLockKey`).
//
// AT SWITCH-ON (Q8, with F1 adopted). Nothing is deleted, and other organizations are unaffected:
//   - a web session that does not comply steps up at its next request into this organization;
//   - a member's interactive CLI credential is refused from its next use here, and on every use after
//     that, unless the browser session that approved it signed in through one of this organization's
//     verified providers. That refusal is the revocation: the credential is a signed token with no
//     row to delete, and the session that approved it can never become compliant, because how a
//     session signed in is fixed when it is created. Owners keep their email-code route, so an
//     owner's credential approved by an email-code session keeps working, recorded and alerted;
//   - service tokens and agent OAuth grants already issued are left alone; issuing a new one is a
//     request into this organization, so it needs a compliant session.
// The owners' email-code route cannot be turned off (lib/validations/sso-enforcement.ts).

import { sql } from "drizzle-orm";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { defineAction } from "@/lib/actions/define-action";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { isActiveOrgOwner } from "@/lib/rpc/procedures/sso-enforcement";
import { type SsoEnforcementInput, ssoEnforcementSchema } from "@/lib/validations/sso-enforcement";

/** The entitlement the setting requires. */
const CAPABILITY = "enforcedSso";

/** The refusal an organization without the entitlement is given; its setting is read-only. */
const SSO_ENFORCEMENT_UPSELL =
	"Enforced single sign-on requires an Enterprise plan. Without it this setting is read-only.";

/** The refusal for a caller who is not an active owner. */
const SSO_ENFORCEMENT_OWNERS_ONLY = "Only an owner of this organization can change enforced single sign-on.";

/** The refusal for a personal workspace, which no sign-in policy applies to. */
const SSO_ENFORCEMENT_PERSONAL = "A personal workspace has no sign-in policy.";

/** The refusal for switching on without a verified provider (spec §3.1). */
const SSO_ENFORCEMENT_NEEDS_VERIFIED_PROVIDER =
	"Connect an identity provider and verify its domain before enforcing single sign-on.";

/** The activity-log actions this writes. */
const SSO_ENFORCEMENT_ACTIONS = { on: "sso_enforcement_on", off: "sso_enforcement_off" } as const;

/** The alert event keys this raises. */
const SSO_ENFORCEMENT_EVENTS = {
	on: "system.sso.enforcement_on",
	off: "system.sso.enforcement_off",
} as const;

/** What the switch answers: where it stands now, and whether this call changed it. */
export interface SsoEnforcementResult {
	enforced: boolean;
	changed: boolean;
}

/** The advisory-lock key of an organization's providers (ee/src/enforced-sso/provider-guard.ts). */
function providerLockKey(orgId: string): string {
	return `sso_provider:${orgId}`;
}

/** A number column of the first row, or a thrown error: a count read wrongly must not read as zero. */
function firstNumber(rows: unknown[], column: string): number {
	const row: unknown = rows[0];
	const value: unknown = typeof row === "object" && row !== null ? Reflect.get(row, column) : undefined;
	if (typeof value !== "number") throw new Error(`sso-enforcement: no number "${column}"`);
	return value;
}

/** Whether a policy row's `sso_enforced`, as read inside the transaction, is on (no row: off). */
function enforcedColumn(rows: unknown[]): boolean {
	const row: unknown = rows[0];
	if (row === undefined) return false;
	const value: unknown = typeof row === "object" && row !== null ? Reflect.get(row, "sso_enforced") : undefined;
	if (typeof value !== "boolean") throw new Error('sso-enforcement: no boolean "sso_enforced"');
	return value;
}

/**
 * Writes organization `orgId`'s `sso_enforced` as `enforced`, by `userId`, inside one transaction that
 * holds the organization's provider lock. Answers what it was before. Refuses a switch-on with no
 * verified provider.
 */
async function writeEnforcement(orgId: string, userId: string, enforced: boolean): Promise<boolean> {
	return getServiceDb().transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${providerLockKey(orgId)}))`);
		const before = enforcedColumn(
			await tx.execute(sql`select sso_enforced from org_sign_in_policy where org_id = ${orgId}::uuid for update`),
		);
		if (enforced) {
			const verified = firstNumber(
				await tx.execute(sql`
					select count(*)::int as verified from sso_provider
					where organization_id = ${orgId}::uuid and domain_verified
				`),
				"verified",
			);
			if (verified === 0) throw new ActionRefusal("conflict", SSO_ENFORCEMENT_NEEDS_VERIFIED_PROVIDER);
		}
		await tx.execute(sql`
			insert into org_sign_in_policy (org_id, sso_enforced, updated_at, updated_by)
			values (${orgId}::uuid, ${enforced}, now(), ${userId}::uuid)
			on conflict (org_id) do update
			set sso_enforced = excluded.sso_enforced, updated_at = excluded.updated_at, updated_by = excluded.updated_by
		`);
		return before;
	});
}

/**
 * Turns enforced single sign-on on or off for the ADDRESSED organization. Owners only, under the
 * `enforcedSso` entitlement; switching on needs a verified provider. A call that changes nothing
 * writes nothing and records nothing.
 */
export async function setSsoEnforcement(raw: SsoEnforcementInput): Promise<ActionResult<SsoEnforcementResult>> {
	return defineAction({
		input: ssoEnforcementSchema,
		run: async ({ input }): Promise<SsoEnforcementResult> => {
			const actor = await authorizeQuiet("manage_members", { type: "member" });
			if (actor.orgId === actor.userId) throw new ActionRefusal("conflict", SSO_ENFORCEMENT_PERSONAL);
			if (!getEntitlements(actor).enforcedSso) {
				throw new ActionRefusal("entitlement", SSO_ENFORCEMENT_UPSELL, CAPABILITY);
			}
			if (!(await isActiveOrgOwner(actor.userId, actor.orgId))) {
				throw new ForbiddenError("manage_members", { type: "member" }, SSO_ENFORCEMENT_OWNERS_ONLY);
			}
			const before = await writeEnforcement(actor.orgId, actor.userId, input.enforced);
			if (before === input.enforced) return { enforced: input.enforced, changed: false };

			const which = input.enforced ? "on" : "off";
			recordActivity(actor, SSO_ENFORCEMENT_ACTIONS[which], { type: "org", id: actor.orgId });
			emitAlertEventSafe(actor.orgId, SSO_ENFORCEMENT_EVENTS[which], {
				title: input.enforced ? "Single sign-on enforced" : "Single sign-on no longer enforced",
				summary: input.enforced
					? "Members must now sign in through the organization's identity provider. Owners can still enter with an email code, and each such entry is recorded."
					: "Members can again enter the organization however they signed in.",
				severity: "warning",
				actor_id: actor.userId,
				action: SSO_ENFORCEMENT_ACTIONS[which],
				resource_type: "org",
				resource_id: actor.orgId,
			});
			return { enforced: input.enforced, changed: true };
		},
	})(raw);
}
