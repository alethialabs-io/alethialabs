// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words and the pure rules of Settings › SSO › Sign-in requirements (EDN-E9-UI, #8656), apart from
// the component so each is a unit test.
//
// What a refusal says is the enterprise module's own sentence (POLICY_REFUSALS,
// ee/src/session-policy/policy-write.ts), handed through by the action; nothing here restates it.

import { formatMinutes } from "@repo/format";
import { createTranslator } from "next-intl";
import type { Locale } from "@/i18n/locales";
import bgSignInCopy from "@/i18n/messages/bg/sign-in-copy.json";
import enSignInCopy from "@/i18n/messages/en/sign-in-copy.json";
import type { SignInPolicyView } from "@/lib/rpc/procedures/sign-in-policy";
import { SESSION_IDLE_MINUTES, SESSION_MAX_AGE_MINUTES, type SignInStepUpReason } from "@/lib/validations/sign-in-policy";

/**
 * This helper's words, per language: only its own namespace file, not the catalogue index or the whole
 * `access` namespace. Organization pages (members, teams, activity, approvals) import these helpers,
 * so whatever they import rides in those routes' first-load JS (R10, `apps/console/perf-budgets.yaml`).
 */
const SIGN_IN_COPY: Readonly<Record<Locale, { signInCopy: typeof enSignInCopy }>> = {
	en: { signInCopy: enSignInCopy },
	bg: { signInCopy: bgSignInCopy },
};

/** The DOM id of the section, for a link to it. */
export const SIGN_IN_REQUIREMENTS_ANCHOR = "sign-in-requirements";

/** This module's sentences in `locale` — pure, so a unit test and a client component word them alike. */
function copyIn(locale: Locale) {
	return createTranslator({ locale, messages: SIGN_IN_COPY[locale], namespace: "signInCopy" });
}

/** The reasons a member would be stepped up, as the confirmation's table says them. */
export function stepUpReasonLabel(reason: SignInStepUpReason, locale: Locale = "en"): string {
	return copyIn(locale)(`reason.${reason}`);
}

/** The three switches, in the order the section draws them. */
export const POLICY_SWITCHES = ["requireSecondFactor", "secondFactorPhishingResistantOnly", "requireIdpMfaClaim"] as const;

/** One of {@link POLICY_SWITCHES}. */
export type PolicySwitch = (typeof POLICY_SWITCHES)[number];

/** Each switch's title and what it does. */
export function switchCopy(key: PolicySwitch, locale: Locale = "en"): { title: string; description: string } {
	const t = copyIn(locale);
	return { title: t(`switch.${key}.title`), description: t(`switch.${key}.description`) };
}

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
export function minutesInWords(minutes: number, locale: Locale = "en"): string {
	const t = copyIn(locale);
	if (minutes > 1440 && minutes % 1440 === 0) return t("days", { count: minutes / 1440 });
	if (minutes > 0 && minutes % 60 === 0) return t("hours", { count: minutes / 60 });
	if (minutes > 0 && minutes < 60) return t("minutes", { count: minutes });
	// English keeps the shared format ("1h 30m"); `@repo/format` speaks no other language yet.
	if (locale === "en") return formatMinutes(minutes);
	const whole = Math.max(0, Math.round(minutes));
	return t("hoursMinutes", { hours: Math.floor(whole / 60), minutes: whole % 60 });
}

/** The absolute lifetime as the section says it: a number, or the instance default with its value. */
export function maxAgeLabel(minutes: number | null, instanceMinutes: number, locale: Locale = "en"): string {
	return minutes === null
		? copyIn(locale)("instanceDefaultWith", { value: minutesInWords(instanceMinutes, locale) })
		: minutesInWords(minutes, locale);
}

/** The idle timeout as the section says it. */
export function idleLabel(minutes: number | null, locale: Locale = "en"): string {
	return minutes === null ? copyIn(locale)("none") : minutesInWords(minutes, locale);
}

/** A preset's label in `locale`: the instance default, "None", or its duration in words. */
export function presetLabel(preset: LifetimePreset, kind: "maxAge" | "idle", locale: Locale = "en"): string {
	if (preset.minutes !== null) return minutesInWords(preset.minutes, locale);
	return copyIn(locale)(kind === "maxAge" ? "instanceDefault" : "none");
}

/** The select value for a stored lifetime: its preset, or "custom". */
export function presetValueOf(minutes: number | null, presets: readonly LifetimePreset[]): string {
	return presets.find((p) => p.minutes === minutes)?.value ?? CUSTOM;
}

/** The bounds sentence under each lifetime. */
export function maxAgeHint(locale: Locale = "en"): string {
	return copyIn(locale)("maxAgeHint", {
		min: minutesInWords(SESSION_MAX_AGE_MINUTES.min, locale),
		max: minutesInWords(SESSION_MAX_AGE_MINUTES.max, locale),
	});
}

/** The idle timeout's hint: what it does and its bounds, in `locale`. */
export function idleHint(locale: Locale = "en"): string {
	return copyIn(locale)("idleHint", {
		min: minutesInWords(SESSION_IDLE_MINUTES.min, locale),
		max: minutesInWords(SESSION_IDLE_MINUTES.max, locale),
	});
}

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
	locale: Locale = "en",
): string[] {
	const t = copyIn(locale);
	const lines: string[] = [];
	if (change.sessionMaxAgeMinutes !== undefined) {
		const from =
			policy.sessionMaxAgeMinutes === null ? t("instanceDefaultLower") : minutesInWords(policy.sessionMaxAgeMinutes, locale);
		const to =
			change.sessionMaxAgeMinutes === null ? t("instanceDefaultLower") : minutesInWords(change.sessionMaxAgeMinutes, locale);
		lines.push(
			shortens(policy.sessionMaxAgeMinutes, change.sessionMaxAgeMinutes, instanceMinutes)
				? t("lifetimeShorter", { from, to, org: orgName })
				: t("lifetime", { from, to }),
		);
	}
	if (change.sessionIdleMinutes !== undefined) {
		const from = idleLabel(policy.sessionIdleMinutes, locale).toLowerCase();
		const to = idleLabel(change.sessionIdleMinutes, locale).toLowerCase();
		lines.push(
			shortens(policy.sessionIdleMinutes, change.sessionIdleMinutes, null)
				? t("idleShorter", { from, to, org: orgName })
				: t("idle", { from, to }),
		);
	}
	return lines;
}

/** "1 member" / "53 members". */
export function membersCount(n: number, locale: Locale = "en"): string {
	return copyIn(locale)("members", { count: n });
}

/** The plan a switch or a lifetime needs, as its badge says it. */
export const PLAN_LABEL = { requireSecondFactor: "Pro", sessionPolicy: "Enterprise" } as const;
