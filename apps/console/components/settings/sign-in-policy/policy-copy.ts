// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words and the pure rules of Settings › SSO › Sign-in requirements (EDN-E9-UI, #8656), apart from
// the component so each is a unit test.
//
// What a refusal says is the enterprise module's own sentence (POLICY_REFUSALS,
// ee/src/session-policy/policy-write.ts), handed through by the action; nothing here restates it.

import { formatMinutes } from "@repo/format";
import type { SignInPolicyView } from "@/lib/rpc/procedures/sign-in-policy";
import { SESSION_IDLE_MINUTES, SESSION_MAX_AGE_MINUTES, type SignInStepUpReason } from "@/lib/validations/sign-in-policy";

/** The DOM id of the section, for a link to it. */
export const SIGN_IN_REQUIREMENTS_ANCHOR = "sign-in-requirements";

/** The reasons a member would be stepped up, as the confirmation's table says them. */
export const STEP_UP_REASON_LABELS: Record<SignInStepUpReason, string> = {
	no_second_factor: "No second factor",
	not_phishing_resistant: "App only, needs a passkey",
};

/** The three switches, in the order the section draws them. */
export const POLICY_SWITCHES = ["requireSecondFactor", "secondFactorPhishingResistantOnly", "requireIdpMfaClaim"] as const;

/** One of {@link POLICY_SWITCHES}. */
export type PolicySwitch = (typeof POLICY_SWITCHES)[number];

/** Each switch's title and what it does. */
export const SWITCH_COPY: Record<PolicySwitch, { title: string; description: string }> = {
	requireSecondFactor: {
		title: "Require a second factor",
		description:
			"Members must use a passkey, a security key or an authenticator app. Signing in with your SSO counts unless you turn on the IdP MFA option below.",
	},
	secondFactorPhishingResistantOnly: {
		title: "Accept only passkeys and security keys",
		description:
			"Codes from an authenticator app and recovery codes stop counting. They can be typed into a fake site; a passkey cannot.",
	},
	requireIdpMfaClaim: {
		title: "Require MFA from your identity provider",
		description:
			"An SSO sign-in counts only when the provider says MFA was used (OIDC amr). SAML providers do not say, so their members confirm a factor in Alethia.",
	},
};

/** A lifetime choice: a preset's minutes, the default (null), or a custom number. */
export interface LifetimePreset {
	value: string;
	label: string;
	minutes: number | null;
}

/** The absolute lifetime's presets; "default" is the instance's own lifetime. */
export const MAX_AGE_PRESETS: readonly LifetimePreset[] = [
	{ value: "default", label: "Instance default", minutes: null },
	{ value: "60", label: "1 hour", minutes: 60 },
	{ value: "480", label: "8 hours", minutes: 480 },
	{ value: "720", label: "12 hours", minutes: 720 },
	{ value: "1440", label: "24 hours", minutes: 1440 },
	{ value: "10080", label: "7 days", minutes: 10080 },
	{ value: "43200", label: "30 days", minutes: 43200 },
];

/** The idle timeout's presets; "none" is no idle timeout. */
export const IDLE_PRESETS: readonly LifetimePreset[] = [
	{ value: "default", label: "None", minutes: null },
	{ value: "15", label: "15 minutes", minutes: 15 },
	{ value: "30", label: "30 minutes", minutes: 30 },
	{ value: "60", label: "1 hour", minutes: 60 },
	{ value: "240", label: "4 hours", minutes: 240 },
	{ value: "480", label: "8 hours", minutes: 480 },
	{ value: "1440", label: "24 hours", minutes: 1440 },
	{ value: "10080", label: "7 days", minutes: 10080 },
];

/** The select's value for a custom number of minutes. */
export const CUSTOM = "custom";

/**
 * A number of minutes in words, as the presets say them: "45 minutes", "1 hour", "24 hours", "7 days";
 * anything else in the shared format ("1h 30m"). Days only past one day, so 1440 reads "24 hours".
 */
export function minutesInWords(minutes: number): string {
	if (minutes > 1440 && minutes % 1440 === 0) {
		const days = minutes / 1440;
		return `${days} day${days === 1 ? "" : "s"}`;
	}
	if (minutes > 0 && minutes % 60 === 0) {
		const hours = minutes / 60;
		return `${hours} hour${hours === 1 ? "" : "s"}`;
	}
	if (minutes > 0 && minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	return formatMinutes(minutes);
}

/** The absolute lifetime as the section says it: a number, or the instance default with its value. */
export function maxAgeLabel(minutes: number | null, instanceMinutes: number): string {
	return minutes === null ? `Instance default (${minutesInWords(instanceMinutes)})` : minutesInWords(minutes);
}

/** The idle timeout as the section says it. */
export function idleLabel(minutes: number | null): string {
	return minutes === null ? "None" : minutesInWords(minutes);
}

/** The select value for a stored lifetime: its preset, or "custom". */
export function presetValueOf(minutes: number | null, presets: readonly LifetimePreset[]): string {
	return presets.find((p) => p.minutes === minutes)?.value ?? CUSTOM;
}

/** The bounds sentence under each lifetime. */
export const MAX_AGE_HINT = `Members sign in again after this long, however active. ${minutesInWords(SESSION_MAX_AGE_MINUTES.min)} to ${minutesInWords(SESSION_MAX_AGE_MINUTES.max)}.`;

/** The bounds sentence under the idle timeout. */
export const IDLE_HINT = `Members sign in again after this long without activity. ${minutesInWords(SESSION_IDLE_MINUTES.min)} to ${minutesInWords(SESSION_IDLE_MINUTES.max)}.`;

/**
 * Whether a lifetime change makes sessions end sooner: a limit where there was none, or a shorter
 * one. The absolute lifetime's "none" is the instance's own, so a value at or above it is not
 * shorter.
 */
export function shortens(before: number | null, after: number | null, instanceMinutes: number | null): boolean {
	if (after === null) return false;
	const was = before ?? instanceMinutes;
	return was === null || after < was;
}

/** The lifetimes a save would set, and whether any of them shortens. */
export interface LifetimeChange {
	sessionMaxAgeMinutes?: number | null;
	sessionIdleMinutes?: number | null;
}

/** The sentences of the "Also changing" part of the tightening confirm. */
export function lifetimeChangeLines(
	policy: Pick<SignInPolicyView, "sessionMaxAgeMinutes" | "sessionIdleMinutes">,
	change: LifetimeChange,
	instanceMinutes: number,
	orgName: string,
): string[] {
	const lines: string[] = [];
	if (change.sessionMaxAgeMinutes !== undefined) {
		const from = policy.sessionMaxAgeMinutes === null ? "instance default" : minutesInWords(policy.sessionMaxAgeMinutes);
		const to = change.sessionMaxAgeMinutes === null ? "instance default" : minutesInWords(change.sessionMaxAgeMinutes);
		lines.push(
			shortens(policy.sessionMaxAgeMinutes, change.sessionMaxAgeMinutes, instanceMinutes)
				? `Session lifetime: ${from} → ${to}. Sessions older than that end at their next request in ${orgName}, including yours.`
				: `Session lifetime: ${from} → ${to}.`,
		);
	}
	if (change.sessionIdleMinutes !== undefined) {
		const from = idleLabel(policy.sessionIdleMinutes).toLowerCase();
		const to = idleLabel(change.sessionIdleMinutes).toLowerCase();
		lines.push(
			shortens(policy.sessionIdleMinutes, change.sessionIdleMinutes, null)
				? `Idle timeout: ${from} → ${to}. Sessions idle longer than that end at their next request in ${orgName}, including yours.`
				: `Idle timeout: ${from} → ${to}.`,
		);
	}
	return lines;
}

/** "1 member" / "53 members". */
export function membersCount(n: number): string {
	return `${n} member${n === 1 ? "" : "s"}`;
}

/** The plan a switch or a lifetime needs, as its badge says it. */
export const PLAN_LABEL = { requireSecondFactor: "Pro", sessionPolicy: "Enterprise" } as const;
