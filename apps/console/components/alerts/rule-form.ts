// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rule dialog's form (alerts final design §1, P2-3): what a person edits, and how it maps to and
// from the stored rule. Pure, so the mapping is unit-tested without a dialog.
//
// What a rule stores that the form does not show is carried through untouched on save: patterns set
// up before the signal catalogue (`extraPatterns`), the older match fields (job types, resource
// types, actions, a severity floor), the throttle, and each destination's severity floor.

import { z } from "zod";
import type { PolicyDTO } from "@/app/server/actions/alerts";
import { MAP_SIGNALS, type MapSignal } from "@/lib/alerts/map-catalogue";
import type { AlertSeverity } from "@/lib/db/schema/enums";
import type { PolicyInput } from "@/lib/validations/alerts";
import type { AlertRuleMatch } from "@/types/jsonb.types";

/** The form's values. */
export interface RuleFormValues {
	name: string;
	/** The catalogue signals the rule watches, by emit key. */
	signals: string[];
	/** Patterns the rule already had that are not catalogue signals; kept as they are. */
	extraPatterns: string[];
	projectMode: "all" | "some";
	projectIds: string[];
	stageMode: "any" | "production" | "nonprod" | "some";
	environmentIds: string[];
	channelIds: string[];
	repeat: "once" | "1h" | "4h";
	notifyOnResolve: boolean;
}

/** Why the form cannot be saved yet, as message keys under `alerts.rule`. */
export type RuleFormProblem = "whyName" | "whySignals" | "whyProjects" | "whyEnvironments" | "whyNotices";

const BY_KEY = new Map(MAP_SIGNALS.map((s) => [s.key, s]));

/** The catalogue signal for a key, if it is one. */
export function signalOf(key: string): MapSignal | undefined {
	return BY_KEY.get(key);
}

/** Whether every watched signal is a notice (and there is at least one). */
export function onlyNotices(values: Pick<RuleFormValues, "signals" | "extraPatterns">): boolean {
	return (
		values.signals.length > 0 &&
		values.extraPatterns.length === 0 &&
		values.signals.every((k) => signalOf(k)?.kind === "notice")
	);
}

/** The first reason the form cannot be saved, or null. One reason, in the order a person fixes them. */
export function ruleFormProblem(values: RuleFormValues): RuleFormProblem | null {
	if (!values.name.trim()) return "whyName";
	if (values.signals.length + values.extraPatterns.length === 0) return "whySignals";
	if (hasEnvSignal(values) && values.projectMode === "some" && values.projectIds.length === 0) return "whyProjects";
	if (hasEnvSignal(values) && values.stageMode === "some" && values.environmentIds.length === 0)
		return "whyEnvironments";
	if (onlyNotices(values) && values.channelIds.length === 0) return "whyNotices";
	return null;
}

/** Whether the rule watches a signal about an environment, so its scope means something. */
export function hasEnvSignal(values: Pick<RuleFormValues, "signals" | "extraPatterns">): boolean {
	return values.extraPatterns.length > 0 || values.signals.some((k) => signalOf(k)?.scope !== "org");
}

/** The zod schema the form resolves through: the same rules as {@link ruleFormProblem}. */
export const ruleFormSchema = z
	.object({
		name: z.string().max(120),
		signals: z.array(z.string()),
		extraPatterns: z.array(z.string()),
		projectMode: z.enum(["all", "some"]),
		projectIds: z.array(z.string()),
		stageMode: z.enum(["any", "production", "nonprod", "some"]),
		environmentIds: z.array(z.string()),
		channelIds: z.array(z.string()),
		repeat: z.enum(["once", "1h", "4h"]),
		notifyOnResolve: z.boolean(),
	})
	.superRefine((values, ctx) => {
		const problem = ruleFormProblem(values);
		if (!problem) return;
		const path =
			problem === "whyName"
				? "name"
				: problem === "whySignals"
					? "signals"
					: problem === "whyProjects"
						? "projectIds"
						: problem === "whyEnvironments"
							? "environmentIds"
							: "channelIds";
		ctx.addIssue({ code: "custom", path: [path], message: problem });
	});

/** The production-ish groups: a new rule for one of their signals starts scoped to production. */
const PRODUCTION_FIRST: ReadonlySet<string> = new Set([
	"deployFailed",
	"destroyFailed",
	"planFailed",
	"orphanRisk",
	"waitingForRunner",
	"approvalWaiting",
	"promotionBlocked",
	"driftDetected",
	"clusterUnreachable",
	"clusterMissing",
	"teardownGaveUp",
]);

/**
 * A new rule's starting values, unnamed (the dialog names it after its first signal, "… in
 * production" when it starts there): scoped to production for a deploy, approval or cluster signal,
 * sent to `to` when given, else to the Owners and admins destination when the org has one.
 */
export function newRuleValues(
	signalKeys: readonly string[],
	to: string | null,
	ownersChannelId: string | null,
): RuleFormValues {
	const signals = signalKeys.filter((k) => {
		const s = signalOf(k);
		return s !== undefined && s.kind !== "builtin";
	});
	const first = signals.length ? signalOf(signals[0]) : undefined;
	const prod = first !== undefined && PRODUCTION_FIRST.has(first.id);
	const channel = to ?? ownersChannelId;
	return {
		name: "",
		signals,
		extraPatterns: [],
		projectMode: "all",
		projectIds: [],
		stageMode: prod ? "production" : "any",
		environmentIds: [],
		channelIds: channel ? [channel] : [],
		repeat: "once",
		notifyOnResolve: true,
	};
}

/** A stored rule as the form edits it. */
export function ruleValuesOf(p: PolicyDTO): RuleFormValues {
	const stages = p.match.stages ?? [];
	return {
		name: p.name,
		signals: p.event_patterns.filter((k) => signalOf(k)?.kind !== "builtin" && signalOf(k) !== undefined),
		extraPatterns: p.event_patterns.filter((k) => signalOf(k) === undefined),
		projectMode: p.match.project_ids?.length ? "some" : "all",
		projectIds: p.match.project_ids ?? [],
		stageMode: p.match.environment_ids?.length
			? "some"
			: stages.length === 1
				? stages[0] === "production"
					? "production"
					: "nonprod"
				: "any",
		environmentIds: p.match.environment_ids ?? [],
		channelIds: p.channelIds,
		repeat: p.match.repeat ?? "once",
		notifyOnResolve: p.match.notify_on_resolve ?? false,
	};
}

const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

/** The input the create and update actions take, from the form (and the rule it edits, if any). */
export function rulePolicyInput(values: RuleFormValues, existing?: PolicyDTO): PolicyInput {
	const env = hasEnvSignal(values);
	const match: AlertRuleMatch = {
		// What the form does not show is kept.
		...(existing?.match ?? {}),
		project_ids: env && values.projectMode === "some" ? values.projectIds : undefined,
		environment_ids: env && values.stageMode === "some" ? values.environmentIds : undefined,
		stages:
			env && (values.stageMode === "production" || values.stageMode === "nonprod") ? [values.stageMode] : undefined,
		repeat: values.repeat,
		notify_on_resolve: values.notifyOnResolve,
	};
	// Drop the cleared keys rather than storing `undefined`.
	if (match.project_ids === undefined) delete match.project_ids;
	if (match.environment_ids === undefined) delete match.environment_ids;
	if (match.stages === undefined) delete match.stages;
	const severity = values.signals
		.map((k) => signalOf(k)?.severity ?? "warning")
		.reduce<AlertSeverity>((top, s) => (SEVERITY_RANK[s] > SEVERITY_RANK[top] ? s : top), "info");
	const floors = new Map((existing?.channels ?? []).map((c) => [c.id, c.minSeverity]));
	return {
		name: values.name.trim(),
		description: existing?.description ?? undefined,
		event_patterns: [...values.signals, ...values.extraPatterns],
		match,
		severity: values.signals.length ? severity : (existing?.severity ?? "warning"),
		throttle_seconds: existing?.throttle_seconds ?? 300,
		escalate: existing?.escalate ?? false,
		recipient: existing?.recipient ?? undefined,
		enabled: existing?.enabled ?? true,
		channels: values.channelIds.map((id) => {
			const floor = floors.get(id);
			return floor ? { id, min_severity: floor } : { id };
		}),
	};
}
