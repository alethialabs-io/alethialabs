// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";

// What an owner sends to turn enforced single sign-on on or off (EDN-E5; editions identity spec §6.1).
// The console's settings sheet and the CLI/MCP parity unit both send this shape to
// app/server/actions/sso-enforcement.ts.

/**
 * The refusal for turning the owners' email-code route off. Every owner keeps it while single
 * sign-on is enforced (spec §9.1 Q5/Q6), so a broken identity provider cannot lock the organization
 * out; at the beta it cannot be turned off.
 */
export const OWNER_EMAIL_CODE_BYPASS_REQUIRED =
	"Owners always keep signing in with an email code while single sign-on is enforced. This can't be turned off.";

/**
 * The enforcement switch.
 *
 * - `enforced`: whether members must sign in through the organization's identity provider.
 * - `ownerEmailCodeBypass`: whether owners may still enter by email code. Defaults to true, and
 *   `false` is refused: the field exists so the decision is stated where it is made, and so a client
 *   that asks for it to be off is told no rather than silently ignored.
 */
export const ssoEnforcementSchema = z.object({
	enforced: z.boolean(),
	ownerEmailCodeBypass: z
		.boolean()
		.default(true)
		.refine((on) => on, { message: OWNER_EMAIL_CODE_BYPASS_REQUIRED }),
});

/** What a client sends ({@link ssoEnforcementSchema}'s input). */
export type SsoEnforcementInput = z.input<typeof ssoEnforcementSchema>;

// Who switching enforcement on would lock out (EDN-E5b, #8835): the read
// (lib/rpc/procedures/sso-enforcement.ts) names them to a caller who may manage members, before the
// switch is turned on.

/**
 * Why a member would be locked out:
 *
 * - `outside_verified_domains`: their email's domain is none of the organization's verified domains,
 *   so its identity provider cannot sign them in.
 * - `no_sso_identity`: their email is in a verified domain, but they have no account linked to one of
 *   the organization's verified providers yet: they have never signed in through it.
 */
export const SSO_LOCKOUT_REASONS = ["outside_verified_domains", "no_sso_identity"] as const;

/** One of {@link SSO_LOCKOUT_REASONS}. */
export const ssoLockoutReason = z.enum(SSO_LOCKOUT_REASONS);

/** One of {@link SSO_LOCKOUT_REASONS}. */
export type SsoLockoutReason = z.infer<typeof ssoLockoutReason>;

/** How many members the read names at most; `count` is always the full total. */
export const SSO_LOCKOUT_LIST_CAP = 50;
