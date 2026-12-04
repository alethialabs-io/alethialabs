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
