// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Input validators for the second factor and session policy (EDN-E9; editions identity spec §3.1,
// §3.3, §9.2 Q34): an owner's change to the organization's policy, and the codes a person types to
// prove their second factor. Shared by the server actions (app/server/actions/sign-in-policy.ts,
// second-factor.ts) and the forms, so a form refuses what the action would.
//
// The bounds are the table's CHECK constraints (org_sign_in_policy_session_*_range) and are checked
// again by the enterprise module, which also decides the rules a schema cannot: the plan, the
// owner's own factor.

import { z } from "zod";

/** The absolute session lifetime's bounds, in minutes: 1 hour to 30 days. */
export const SESSION_MAX_AGE_MINUTES = { min: 60, max: 43200 } as const;

/** The idle timeout's bounds, in minutes: 15 minutes to 7 days. */
export const SESSION_IDLE_MINUTES = { min: 15, max: 10080 } as const;

/** A lifetime in whole minutes within `bounds`, or null for the instance default. */
function minutes(bounds: { min: number; max: number }, what: string) {
	return z
		.number()
		.int(`${what} is a whole number of minutes.`)
		.min(bounds.min, `${what} is at least ${bounds.min} minutes.`)
		.max(bounds.max, `${what} is at most ${bounds.max} minutes.`)
		.nullable();
}

/**
 * An owner's change to the organization's second-factor and session-lifetime policy. Every field
 * is optional: only the fields sent change. At least one must be sent.
 */
export const signInPolicyUpdateSchema = z
	.object({
		requireSecondFactor: z.boolean().optional(),
		secondFactorPhishingResistantOnly: z.boolean().optional(),
		requireIdpMfaClaim: z.boolean().optional(),
		sessionMaxAgeMinutes: minutes(SESSION_MAX_AGE_MINUTES, "The session lifetime").optional(),
		sessionIdleMinutes: minutes(SESSION_IDLE_MINUTES, "The idle timeout").optional(),
	})
	.strict()
	.refine((change) => Object.values(change).some((value) => value !== undefined), {
		message: "Change at least one setting.",
	});

/** What the policy form sends. */
export type SignInPolicyUpdateInput = z.input<typeof signInPolicyUpdateSchema>;

/** A change as the schema passes it: what the one write path (lib/sign-in-policy/write.ts) takes. */
export type SignInPolicyUpdate = z.output<typeof signInPolicyUpdateSchema>;

/**
 * A code that proves a second factor: six digits from an authenticator app, or a recovery code
 * (`xxxxx-xxxxx`). Spaces are allowed; the enterprise module decides which it is.
 */
export const secondFactorCodeSchema = z.object({
	code: z.string().trim().min(6, "Enter the code.").max(32, "That code is too long."),
});

/** What a code form sends. */
export type SecondFactorCodeInput = z.input<typeof secondFactorCodeSchema>;

/**
 * Removing the authenticator app: a current code or a recovery code, or nothing for an app whose
 * setup was never confirmed.
 */
export const removeTotpSchema = z.object({
	code: z.string().trim().max(32, "That code is too long.").default(""),
});

/** What the removal form sends. */
export type RemoveTotpInput = z.input<typeof removeTotpSchema>;

// Who requiring a second factor would step up (EDN-E9b, #8848): the read
// (lib/rpc/procedures/sign-in-policy.ts) names them to a caller who may manage members, before the
// policy is tightened.

/**
 * Why a member would be stepped up, from the factors they hold (never the factors themselves):
 *
 * - `no_second_factor`: they hold neither a confirmed authenticator app nor a passkey.
 * - `not_phishing_resistant`: the policy counts only a passkey or security key, and they hold only an
 *   authenticator app (and its recovery codes).
 */
export const SIGN_IN_STEP_UP_REASONS = ["no_second_factor", "not_phishing_resistant"] as const;

/** One of {@link SIGN_IN_STEP_UP_REASONS}. */
export const signInStepUpReason = z.enum(SIGN_IN_STEP_UP_REASONS);

/** One of {@link SIGN_IN_STEP_UP_REASONS}. */
export type SignInStepUpReason = z.infer<typeof signInStepUpReason>;

/** How many members the read names at most; `count` is always the full total. */
export const SIGN_IN_STEP_UP_LIST_CAP = 50;

/**
 * What the policy read takes (#8656 Q11): optionally, the passkeys-only setting a change proposes,
 * so the members it would step up are counted under the policy as it would be. Left out, they are
 * counted under the current one.
 */
export const signInPolicyReadInput = z
	.object({ proposedPhishingResistantOnly: z.boolean().optional() })
	.strict()
	.optional();

/** What the policy read takes. */
export type SignInPolicyReadInput = NonNullable<z.input<typeof signInPolicyReadInput>>;
