// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The feature registry: every switch and limit a plan or an AI tier can carry, each named once, with
// the class that decides who may ever change it for one organization.
//
// A plan's BASELINE per catalog version is not written here. Limits are in ./versions.ts; the
// capability switches of the organization plans are decided in ee/ (ee/src/entitlements/versions.ts),
// and the AI tiers' switches are in ./versions.ts beside their credits. This file only says which
// features exist and what kind of thing each one is, so a table that leaves one out fails to compile.

/**
 * Who may change a feature for one organization, beyond what its plan gives.
 *
 *  - `security`: a control an organization uses to protect itself (a second factor, enforced
 *    single sign-on, the session policy, the agent policy). It is read from the plan baseline only:
 *    never granted to one organization, never withdrawn from one, never part of an experiment.
 *  - `paid`: something a plan sells. It may be granted on top of a plan. Staff may switch one off for
 *    one organization only in an abuse or security incident, with a recorded reason and an email to
 *    the organization's owners, and never a PROTECTED one (below).
 *  - `operational`: a rollout or a capacity setting that no plan sells.
 *
 * Whatever the class, an experiment only ADDS to what ANY organization's plan gives (Hobby and AI
 * Free included): it may turn a switch on or raise a limit, never turn one off or lower one
 * ({@link ExperimentChange} cannot express a removal).
 */
export type FeatureClass = "security" | "paid" | "operational";

/** A switch is on or off; a limit is a number (or `null` for no limit). */
export type FeatureKind = "switch" | "limit";

/** What a feature applies to: the organization plan (Hobby, Pro, Enterprise) or the AI tier. */
export type FeatureScope = "plan" | "ai";

/** The unit a limit counts in. */
export type FeatureUnit = "jobs" | "level" | "minutes" | "days" | "passes" | "credits";

/** One registered feature. */
export interface FeatureSpec {
	readonly kind: FeatureKind;
	readonly scope: FeatureScope;
	readonly class: FeatureClass;
	/** The unit of a limit; absent on a switch. */
	readonly unit?: FeatureUnit;
	/**
	 * Whether an experiment may vary it (only upward). Always false for a protected feature, the security
	 * class included: ending an experiment takes back what it added, and a sign-in, offboarding, audit or
	 * access control an organization set up must not vanish with it.
	 */
	readonly experimentable: boolean;
	/**
	 * A sign-in, offboarding, audit or access-revocation control ({@link PROTECTED_FEATURE_KEYS}): once an
	 * organization's plan includes it, a staff switch-off cannot take it away, and no experiment ever
	 * adds or removes it. The plan alone decides whether it is included.
	 */
	readonly protected: boolean;
	/** The features this one does not work without. A protected feature depends only on protected ones. */
	readonly dependsOn: readonly FeatureKey[];
	/** What the feature is, in one line. */
	readonly description: string;
}

/** The security-class features: read from the plan baseline only. */
export const SECURITY_FEATURE_KEYS = ["agentPolicy", "enforcedSso", "sessionPolicy", "requireSecondFactor"] as const;

/** A security-class feature. */
export type SecurityFeatureKey = (typeof SECURITY_FEATURE_KEYS)[number];

/**
 * The PROTECTED features: every sign-in, offboarding, audit and access-revocation control, the security
 * class included. Each stays plan-gated: no staff switch-off removes one from an organization whose
 * plan includes it, and no experiment adds one (ending the experiment would take it away again).
 *
 *  - sign-in: `sso`, `enforcedSso`, `sessionPolicy`, `requireSecondFactor`
 *  - offboarding and access: `scim` (deprovisioning), `groupMapping` (the identity provider decides the
 *    role), `agentPolicy` (a different approver for destructive work), `customRoles` (revoking a grant
 *    and adding a deny grant are gated on it today, so switching it off would leave existing grants
 *    unrevocable)
 *  - audit: `auditStream`, `activityExport`, `advancedAlerting` (alerts on access decisions)
 */
export const PROTECTED_FEATURE_KEYS = [
	...SECURITY_FEATURE_KEYS,
	"sso",
	"scim",
	"groupMapping",
	"customRoles",
	"auditStream",
	"activityExport",
	"advancedAlerting",
] as const;

/** A protected feature. */
export type ProtectedFeatureKey = (typeof PROTECTED_FEATURE_KEYS)[number];

/** A feature staff may switch off for one organization (abuse or security incident only). */
export type RemovableFeatureKey = Exclude<FeatureKey, ProtectedFeatureKey>;

/** Whether staff may ever switch `key` off for one organization. */
export function isRemovableFeature(key: FeatureKey): key is RemovableFeatureKey {
	return !FEATURES[key].protected;
}

/** A switch an experiment may turn on: any registered switch that is not protected. */
export type ExperimentSwitchKey = Exclude<PlanSwitchKey | AiSwitchKey, ProtectedFeatureKey>;

/** A limit an experiment may raise. */
export type ExperimentLimitKey = PlanLimitKey | AiLimitKey;

/**
 * The one shape of change an experiment arm makes, for ANY organization: a switch turned ON, or a limit
 * RAISED (`null` is no limit). Turning a switch off is not expressible (`on` is the literal `true`), and
 * a raise is applied only when it is above the baseline ({@link experimentAdds}).
 */
export type ExperimentChange =
	| { readonly key: ExperimentSwitchKey; readonly on: boolean }
	| { readonly key: ExperimentLimitKey; readonly raiseTo: number | null };

/**
 * Whether `change` adds to `baseline`, the organization's value from its plan: a switch that is off, or
 * a limit below the raise. A change that would lower a limit, or one that adds nothing, is not applied.
 */
export function experimentAdds(change: ExperimentChange, baseline: boolean | number | null): boolean {
	if ("on" in change) return baseline === false;
	if (baseline === null) return false; // already unlimited
	if (typeof baseline !== "number") return false;
	return change.raiseTo === null || change.raiseTo > baseline;
}

/**
 * The organization-plan switches. The first sixteen are the switches of the console's
 * `Entitlements` (apps/console/lib/authz/types.ts), under the same names; the console maps each of
 * them to its key here and fails to compile if one is missing. The last four are decisions core's
 * hosted metering makes today by comparing the plan's name to `"community"`.
 */
export const PLAN_SWITCH_KEYS = [
	"organizations",
	"teams",
	"sso",
	"customRoles",
	"activityExport",
	"alerting",
	"advancedAlerting",
	"byoRunners",
	"managedPools",
	"agentPolicy",
	"enforcedSso",
	"scim",
	"groupMapping",
	"auditStream",
	"sessionPolicy",
	"requireSecondFactor",
	"runner.overage",
	"jobs.unlimitedDaily",
	"scans.unlimitedDaily",
	"git.rescanOnPush",
] as const;

/** An organization-plan switch. */
export type PlanSwitchKey = (typeof PLAN_SWITCH_KEYS)[number];

/** The organization-plan limits, with the value each one holds. `null` is no limit. */
export interface PlanLimits {
	/** Jobs in flight at once on the shared managed pool. */
	readonly "jobs.maxConcurrent": number | null;
	/** The base claim priority band of the job queue. */
	readonly "jobs.priority": number;
	/** Managed-runner job minutes included per billing period. */
	readonly "runner.includedMinutes": number;
	/** How far back the Activity feed can be read, in days. */
	readonly "activity.retentionDays": number;
	/** Guest passes the organization may send per calendar month (UTC). */
	readonly "guestPasses.perMonth": number;
}

/** An organization-plan limit. */
export type PlanLimitKey = keyof PlanLimits;

/** The AI-tier switches, with the value each one holds. */
export interface AiSwitches {
	/** The planning and review advisor model is used on requests. */
	readonly "ai.advisor": boolean;
	/** Deep reasoning can be asked for on one message. */
	readonly "ai.deepReasoning": boolean;
}

/** An AI-tier switch. */
export type AiSwitchKey = keyof AiSwitches;

/** The AI-tier limits, in AI credits. */
export interface AiLimits {
	/** Included credits per rolling five-hour session, for the organization. */
	readonly "ai.sessionCredits": number;
	/** Included credits per seven-day week, for the organization. */
	readonly "ai.weeklyCredits": number;
	/** The most of the session credits one member may use. */
	readonly "ai.perUserSessionCredits": number;
	/** The most of the weekly credits one member may use. */
	readonly "ai.perUserWeeklyCredits": number;
}

/** An AI-tier limit. */
export type AiLimitKey = keyof AiLimits;

/** Every registered feature. */
export type FeatureKey = PlanSwitchKey | PlanLimitKey | AiSwitchKey | AiLimitKey;

/**
 * A registry entry for `K`: `protected` is `true` exactly for the protected keys, a protected key is
 * never `experimentable`, and a security key is security.
 */
type FeatureSpecFor<K extends FeatureKey> = FeatureSpec & {
	readonly protected: K extends ProtectedFeatureKey ? true : false;
	readonly experimentable: K extends ProtectedFeatureKey ? false : boolean;
	readonly class: K extends SecurityFeatureKey ? "security" : Exclude<FeatureClass, "security">;
};

/** A paid organization-plan switch that is not protected: sold, so experiments may only add it. */
function paidSwitch(description: string): FeatureSpec & { protected: false; class: "paid" } {
	return { kind: "switch", scope: "plan", class: "paid", experimentable: true, protected: false, dependsOn: [], description };
}

/** A paid organization-plan switch that is PROTECTED: plan-gated, never removed once included, never experimented on. */
function protectedSwitch(
	description: string,
	dependsOn: readonly FeatureKey[] = [],
): FeatureSpec & { protected: true; experimentable: false; class: "paid" } {
	return { kind: "switch", scope: "plan", class: "paid", experimentable: false, protected: true, dependsOn, description };
}

/** A security organization-plan switch: read from the plan baseline only, and protected. */
function securitySwitch(
	description: string,
	dependsOn: readonly FeatureKey[] = [],
): FeatureSpec & { protected: true; experimentable: false; class: "security" } {
	return { kind: "switch", scope: "plan", class: "security", experimentable: false, protected: true, dependsOn, description };
}

/** A paid limit of the organization plan or the AI tier. */
function paidLimit(scope: FeatureScope, unit: FeatureUnit, description: string): FeatureSpec & { protected: false; class: "paid" } {
	return { kind: "limit", scope, class: "paid", unit, experimentable: true, protected: false, dependsOn: [], description };
}

/**
 * The registry. Typed over {@link FeatureKey}, so a key added to any of the four key sets above without
 * an entry here is a type error, and so is an entry whose `protected` or security class disagrees with
 * {@link PROTECTED_FEATURE_KEYS} and {@link SECURITY_FEATURE_KEYS}.
 */
export const FEATURES: { readonly [K in FeatureKey]: FeatureSpecFor<K> } = {
	organizations: paidSwitch("Organizations: invite members and work in a shared workspace"),
	teams: paidSwitch("Teams: create teams and scope access grants to them"),
	sso: protectedSwitch("Single sign-on through the organization's identity provider (OIDC, SAML)"),
	customRoles: protectedSwitch("Custom roles with granular permissions; revoking and denying grants"),
	activityExport: protectedSwitch("CSV export of the Activity log"),
	alerting: paidSwitch("Alert policies, channels and their delivery log"),
	advancedAlerting: protectedSwitch("Alerts on access decisions and grant changes"),
	byoRunners: paidSwitch("Bring-your-own runners"),
	managedPools: paidSwitch("Managed warm-pool fleet operations"),
	agentPolicy: securitySwitch("The agent policy: a different approver, and the OAuth client allow-list"),
	enforcedSso: securitySwitch("Enforced single sign-on for every member", ["sso"]),
	scim: protectedSwitch("SCIM provisioning and deprovisioning of members"),
	groupMapping: protectedSwitch("Identity-provider groups decide team membership and the member role"),
	auditStream: protectedSwitch("Streaming the Activity log to a destination the organization owns"),
	sessionPolicy: securitySwitch("The session policy: an absolute lifetime and an idle timeout"),
	requireSecondFactor: securitySwitch("Requiring a second factor of every member"),
	"runner.overage": paidSwitch("Runner minutes past the included minutes are billed instead of stopping"),
	"jobs.unlimitedDaily": paidSwitch("No daily cap on the jobs a member starts"),
	"scans.unlimitedDaily": paidSwitch("No daily cap on repository scans"),
	"git.rescanOnPush": paidSwitch("Repositories are scanned again on every push"),
	"jobs.maxConcurrent": paidLimit("plan", "jobs", "Jobs in flight at once on the shared managed pool"),
	"jobs.priority": paidLimit("plan", "level", "The base claim priority band of the job queue"),
	"runner.includedMinutes": paidLimit("plan", "minutes", "Managed-runner minutes included per billing period"),
	"activity.retentionDays": paidLimit("plan", "days", "How far back the Activity feed can be read"),
	"guestPasses.perMonth": paidLimit("plan", "passes", "Guest passes the organization may send per month"),
	"ai.advisor": {
		kind: "switch",
		scope: "ai",
		class: "paid",
		experimentable: true,
		protected: false,
		dependsOn: [],
		description: "The planning and review advisor model",
	},
	"ai.deepReasoning": {
		kind: "switch",
		scope: "ai",
		class: "paid",
		experimentable: true,
		protected: false,
		dependsOn: [],
		description: "Deep reasoning on one message, on request",
	},
	"ai.sessionCredits": paidLimit("ai", "credits", "Included AI credits per rolling five-hour session"),
	"ai.weeklyCredits": paidLimit("ai", "credits", "Included AI credits per week"),
	"ai.perUserSessionCredits": paidLimit("ai", "credits", "The most of the session credits one member may use"),
	"ai.perUserWeeklyCredits": paidLimit("ai", "credits", "The most of the weekly credits one member may use"),
};

/** The registered features of one class, in registry order. */
export function featuresOfClass(featureClass: FeatureClass): FeatureKey[] {
	return featureKeys().filter((key) => FEATURES[key].class === featureClass);
}

/** The protected features, in registry order. */
export function protectedFeatures(): FeatureKey[] {
	return featureKeys().filter((key) => FEATURES[key].protected);
}

/** Every registered feature key, in registry order. */
export function featureKeys(): FeatureKey[] {
	const keys: FeatureKey[] = [];
	for (const key of PLAN_SWITCH_KEYS) keys.push(key);
	for (const key of PLAN_LIMIT_KEYS) keys.push(key);
	for (const key of AI_SWITCH_KEYS) keys.push(key);
	for (const key of AI_LIMIT_KEYS) keys.push(key);
	return keys;
}

/** The organization-plan limit keys, in the order {@link PlanLimits} declares them. */
export const PLAN_LIMIT_KEYS: readonly PlanLimitKey[] = [
	"jobs.maxConcurrent",
	"jobs.priority",
	"runner.includedMinutes",
	"activity.retentionDays",
	"guestPasses.perMonth",
];

/** The AI-tier switch keys. */
export const AI_SWITCH_KEYS: readonly AiSwitchKey[] = ["ai.advisor", "ai.deepReasoning"];

/** The AI-tier limit keys. */
export const AI_LIMIT_KEYS: readonly AiLimitKey[] = [
	"ai.sessionCredits",
	"ai.weeklyCredits",
	"ai.perUserSessionCredits",
	"ai.perUserWeeklyCredits",
];
