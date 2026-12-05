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

// ── The sentences the switch refuses with (app/server/actions/sso-enforcement.ts) ────────────────
//
// Here rather than in the server action so the settings section can say the same sentence as a
// disabled control's reason BEFORE it is pressed (a "use server" module exports only actions). The
// action throws exactly these.

/** The refusal an organization without the entitlement is given; its setting is read-only. */
export const SSO_ENFORCEMENT_UPSELL =
	"Enforced single sign-on requires an Enterprise plan. Without it this setting is read-only.";

/** The refusal for a caller who is not an active owner. */
export const SSO_ENFORCEMENT_OWNERS_ONLY = "Only an owner of this organization can change enforced single sign-on.";

/** The refusal for a personal workspace, which no sign-in policy applies to. */
export const SSO_ENFORCEMENT_PERSONAL = "A personal workspace has no sign-in policy.";

/** The refusal for switching on without a verified provider (spec §3.1). */
export const SSO_ENFORCEMENT_NEEDS_VERIFIED_PROVIDER =
	"Connect an identity provider and verify its domain before enforcing single sign-on.";

// ── The enterprise module's sentences, as the console shows them ahead of a refusal ──────────────
//
// The open-core boundary keeps the console from importing ee/, so these are copies of
// ee/src/enforced-sso's own constants, shown where the console already knows the answer (the
// step-up screen, the removal dialog). The server still refuses with ee's own
// text. tests/lib/sso-enforcement-copy.test.ts reads ee's source and fails if a copy drifts.

/** ee/src/enforced-sso/evaluator.ts `SSO_REQUIRED_MESSAGE`: what a session that must step up is told. */
export const SSO_REQUIRED_MESSAGE =
	"This organization requires single sign-on. Sign in through its identity provider to continue.";

/** ee/src/enforced-sso/provider-guard.ts `LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE`. */
export const LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE =
	"This organization requires single sign-on, and this is its last verified identity provider. " +
	"Turn off enforced single sign-on before removing it.";

/**
 * ee/src/enforced-sso/owner-bypass.ts `OWNER_BYPASS_RESOURCE`: the resource type an owner's email-code
 * entry is written under. Nothing else writes it, so Activity's `type:session` filter is exactly those
 * entries (#8650 Q8).
 */
export const OWNER_BYPASS_RESOURCE = "session";

/** Each lock-out reason in the CLI's words (apps/cli/cmd/sso_policy.go), capitalised for a table cell. */
export const SSO_LOCKOUT_REASON_LABELS: Record<SsoLockoutReason, string> = {
	no_sso_identity: "Never signed in through the identity provider",
	outside_verified_domains: "Email outside the verified domains",
};
