// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for the enforced SSO policy (#8657): the JSON the `/api/cli/sso-policy`
// routes answer and the `alethia sso policy` commands decode, and the body the switch takes.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is not edited. A route
// imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test counts an
// answer as contracted only through that specifier). Import nothing at runtime from cli-contract.ts:
// it imports this module, and the cycle would leave this module's imports undefined while it loads.
//
// The body is only the wire's shape. Its values are checked by the console's own schema
// (lib/validations/sso-enforcement.ts), which the server action runs, so the CLI and the console
// refuse the same input with the same sentence — `owner_email_code_bypass: false` included.

import { z } from "zod";
import type { SsoEnforcementState, SsoLockout } from "@/lib/rpc/procedures/sso-enforcement";
import { ssoLockoutReason } from "@/lib/validations/sso-enforcement";

/** A count of providers or members. */
const count = z.number().int().nonnegative();

/** One member enforcing single sign-on would lock out, and why. */
export const ssoLockoutMemberWire = z.object({
	user_id: z.string(),
	/** The member's display name; null when they never set one. */
	name: z.string().nullable(),
	email: z.string(),
	/** `outside_verified_domains`, or `no_sso_identity` (in a verified domain, never signed in through a provider). */
	reason: ssoLockoutReason,
});

/** How many of the locked-out members fall under each reason; the two add up to `count`. */
export const ssoLockoutByReasonWire = z.object({
	/** Members whose email is outside every verified domain. */
	outside_verified_domains: count,
	/** Members in a verified domain who never signed in through one of the organization's providers. */
	no_sso_identity: count,
});

/**
 * Who enforcing single sign-on would lock out: active members who are not owners. `count` is all of
 * them, `by_reason` splits that count by reason, and `members` names the first 50, by name. Null
 * unless the caller may manage members.
 */
export const ssoLockoutWire = z
	.object({ count, by_reason: ssoLockoutByReasonWire, members: z.array(ssoLockoutMemberWire) })
	.nullable();

/** Enforced single sign-on as the organization holds it, and what the caller may do with it. */
export const ssoPolicyWire = z.object({
	/** Whether the organization holds the `enforcedSso` entitlement (Enterprise). */
	entitled: z.boolean(),
	/** Whether members must sign in through one of the organization's verified providers. */
	enforced: z.boolean(),
	/** True when the setting cannot be changed: no entitlement (never bought, or a lapsed licence). */
	read_only: z.boolean(),
	/** Whether the caller may change it: an active owner, and the organization entitled. */
	can_manage: z.boolean(),
	/** Owners always keep their email-code entry while it is enforced; it cannot be turned off. */
	owner_email_code_bypass: z.literal(true),
	/** How many of the organization's providers have a verified domain. Switching on needs one. */
	verified_providers: count,
	/** The verified domains, lowercased: the only addresses that can be invited while it is enforced. */
	verified_domains: z.array(z.string()),
	/** Who switching it on would lock out; null unless the caller may manage members. */
	would_lock_out: ssoLockoutWire,
});

/** GET /api/cli/sso-policy result. */
export const cliSsoPolicyResponse = z.object({ policy: ssoPolicyWire });

/** PUT /api/cli/sso-policy result: the policy as it now stands, and whether this call changed it. */
export const cliSsoPolicyUpdatedResponse = z.object({ policy: ssoPolicyWire, changed: z.boolean() });

/**
 * PUT /api/cli/sso-policy body: the switch. `owner_email_code_bypass` may be left out (it is always
 * on); sent as `false`, the console refuses it with its own sentence.
 */
export const ssoPolicyBody = z.object({
	enforced: z.boolean(),
	owner_email_code_bypass: z.boolean().optional(),
});

/** The console's read as the wire carries it; the MCP read answers the same shape. */
export function ssoPolicyWireOf(s: SsoEnforcementState): z.input<typeof ssoPolicyWire> {
	return {
		entitled: s.entitled,
		enforced: s.enforced,
		read_only: s.readOnly,
		can_manage: s.canManage,
		owner_email_code_bypass: s.ownerEmailCodeBypass,
		verified_providers: s.verifiedProviders,
		verified_domains: s.verifiedDomains,
		would_lock_out: lockoutWireOf(s.wouldLockOut),
	};
}

/** The lock-out list as the wire carries it. */
function lockoutWireOf(l: SsoLockout | null): z.input<typeof ssoLockoutWire> {
	if (!l) return null;
	return {
		count: l.count,
		by_reason: { outside_verified_domains: l.byReason.outside_verified_domains, no_sso_identity: l.byReason.no_sso_identity },
		members: l.members.map((m) => ({ user_id: m.userId, name: m.name, email: m.email, reason: m.reason })),
	};
}

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const ssoPolicyCliContract = {
	SsoPolicyResponse: cliSsoPolicyResponse,
	SsoPolicyUpdatedResponse: cliSsoPolicyUpdatedResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const ssoPolicyCliFixtures: Record<keyof typeof ssoPolicyCliContract, string> = {
	SsoPolicyResponse: "sso_policy.json",
	SsoPolicyUpdatedResponse: "sso_policy_updated.json",
};
