// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for the sign-in, second-factor and session policy (#8661): the JSON the
// `/api/cli/sign-in-policy` routes answer and the `alethia sign-in-policy` commands decode, and the
// body a change takes.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is not edited. A route
// imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test counts an
// answer as contracted only through that specifier). Import nothing at runtime from cli-contract.ts:
// it imports this module, and the cycle would leave this module's imports undefined while it loads.
//
// The body is only the wire's shape. Its values are checked by the console's own schema
// (lib/validations/sign-in-policy.ts, `signInPolicyUpdateSchema`) after `signInPolicyUpdateOf`
// renames it, so the CLI and the console refuse the same input with the same sentence — the
// lifetime bounds included.

import { z } from "zod";
import type { SignInPolicyBootstrap, SignInStepUp } from "@/lib/rpc/procedures/sign-in-policy";
import { type SignInPolicyUpdateInput, signInStepUpReason } from "@/lib/validations/sign-in-policy";

/** A lifetime in minutes, or null: the instance default (absolute) or none (idle). */
const minutesOrNull = z.number().int().nullable();

/** One member a second-factor requirement would step up, and why. */
export const signInStepUpMemberWire = z.object({
	user_id: z.string(),
	/** The member's display name; null when they never set one. */
	name: z.string().nullable(),
	email: z.string(),
	/** `no_second_factor`, or `not_phishing_resistant` (only an authenticator app, under passkeys only). */
	reason: signInStepUpReason,
});

/**
 * Who requiring a second factor would step up: active members, owners included, counted under the
 * passkeys-only setting the request proposed (`?proposed_phishing_resistant_only=`), else under the
 * current policy's. `count` is all of them; `members` names the first 50, by name. Null unless the
 * caller may manage members.
 */
export const signInStepUpWire = z
	.object({ count: z.number().int().nonnegative(), members: z.array(signInStepUpMemberWire) })
	.nullable();

/** The organization's sign-in policy, what its plan allows, and whether the caller may change it. */
export const signInPolicyWire = z.object({
	/** Every member must prove a second factor (an authenticator app or a passkey) to act. */
	require_second_factor: z.boolean(),
	/** Only a passkey or security key counts as the second factor. */
	second_factor_phishing_resistant_only: z.boolean(),
	/** A member who signs in through the identity provider must have done MFA there. */
	require_idp_mfa_claim: z.boolean(),
	/** The absolute session lifetime in minutes; null is the instance default. */
	session_max_age_minutes: minutesOrNull,
	/** The idle timeout in minutes; null is none. */
	session_idle_minutes: minutesOrNull,
	/** Whether the plan includes the second-factor settings (`requireSecondFactor`, Pro and up). */
	second_factor_entitled: z.boolean(),
	/** Whether the plan includes the session lifetimes (`sessionPolicy`, Enterprise). */
	session_policy_entitled: z.boolean(),
	/** Whether the caller may change the policy: an active owner of a real organization. */
	can_edit: z.boolean(),
	/** Who requiring a second factor would step up; null unless the caller may manage members. */
	would_step_up: signInStepUpWire,
});

/** GET /api/cli/sign-in-policy result. */
export const cliSignInPolicyResponse = z.object({ policy: signInPolicyWire });

/** PUT /api/cli/sign-in-policy result: the policy as it now stands, and whether this call changed it. */
export const cliSignInPolicyUpdatedResponse = z.object({ policy: signInPolicyWire, changed: z.boolean() });

/**
 * PUT /api/cli/sign-in-policy body: the settings to change. Every field may be left out, and only
 * the fields sent change; a lifetime sent as null goes back to the default.
 */
export const signInPolicyBody = z
	.object({
		require_second_factor: z.boolean().optional(),
		second_factor_phishing_resistant_only: z.boolean().optional(),
		require_idp_mfa_claim: z.boolean().optional(),
		session_max_age_minutes: z.number().nullable().optional(),
		session_idle_minutes: z.number().nullable().optional(),
	})
	.strict();

/** The body, renamed into the console's own write input, which then checks its values. */
export function signInPolicyUpdateOf(body: z.output<typeof signInPolicyBody>): SignInPolicyUpdateInput {
	return {
		requireSecondFactor: body.require_second_factor,
		secondFactorPhishingResistantOnly: body.second_factor_phishing_resistant_only,
		requireIdpMfaClaim: body.require_idp_mfa_claim,
		sessionMaxAgeMinutes: body.session_max_age_minutes,
		sessionIdleMinutes: body.session_idle_minutes,
	};
}

/** The console's read as the wire carries it; the MCP read answers the same shape. */
export function signInPolicyWireOf(b: SignInPolicyBootstrap): z.input<typeof signInPolicyWire> {
	return {
		require_second_factor: b.policy.requireSecondFactor,
		second_factor_phishing_resistant_only: b.policy.secondFactorPhishingResistantOnly,
		require_idp_mfa_claim: b.policy.requireIdpMfaClaim,
		session_max_age_minutes: b.policy.sessionMaxAgeMinutes,
		session_idle_minutes: b.policy.sessionIdleMinutes,
		second_factor_entitled: b.entitlements.requireSecondFactor,
		session_policy_entitled: b.entitlements.sessionPolicy,
		can_edit: b.canEdit,
		would_step_up: stepUpWireOf(b.wouldStepUp),
	};
}

/** The step-up list as the wire carries it. */
function stepUpWireOf(s: SignInStepUp | null): z.input<typeof signInStepUpWire> {
	if (!s) return null;
	return {
		count: s.count,
		members: s.members.map((m) => ({ user_id: m.userId, name: m.name, email: m.email, reason: m.reason })),
	};
}

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const signInPolicyCliContract = {
	SignInPolicyResponse: cliSignInPolicyResponse,
	SignInPolicyUpdatedResponse: cliSignInPolicyUpdatedResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const signInPolicyCliFixtures: Record<keyof typeof signInPolicyCliContract, string> = {
	SignInPolicyResponse: "sign_in_policy.json",
	SignInPolicyUpdatedResponse: "sign_in_policy_updated.json",
};
