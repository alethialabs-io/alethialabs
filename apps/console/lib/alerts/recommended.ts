// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The six recommended rules (alerts COVERAGE §0.2, SPEC §2): what a new organization turns on with
// one click. Each goes to "Owners and admins" — an email destination whose recipients are the
// organization's owners and admins at the time of each send, not a list typed once — and, like
// every alert, shows in-app. Each rule is an ordinary rule afterwards: it can be edited, turned off
// or deleted.

import type { AlertSeverity } from "@/lib/db/schema/enums";
import type { AlertRuleMatch } from "@/types/jsonb.types";
import { JOB_FAILURE_KEYS, USAGE_THRESHOLD_KEY } from "./catalog";

/** One recommended rule. */
export interface RecommendedRule {
	/** Stable id (R1–R6), for the page and the tests. */
	id: string;
	name: string;
	description: string;
	event_patterns: string[];
	match: AlertRuleMatch;
	severity: AlertSeverity;
}

/** The name of the email destination the recommended rules send to. */
export const OWNERS_AND_ADMINS_DESTINATION = "Owners and admins";

/** The six recommended rules, in the order the page lists them. */
export const RECOMMENDED_RULES: readonly RecommendedRule[] = [
	{
		id: "R1",
		name: "Production deploys failing",
		description: "A deploy or teardown failed in production, or an interrupted apply may have left resources outside state.",
		event_patterns: [JOB_FAILURE_KEYS.DEPLOY, JOB_FAILURE_KEYS.DESTROY, "system.project.orphan_risk"],
		match: { stages: ["production"] },
		severity: "critical",
	},
	{
		id: "R2",
		name: "Waiting on a person",
		description: "An approval is waiting for a decision, or a job is waiting for a runner that can take it.",
		event_patterns: ["system.approval.waiting", "system.job.waiting_for_runner"],
		match: {},
		severity: "warning",
	},
	{
		id: "R3",
		name: "Drift in production",
		description: "A production environment no longer matches what was applied.",
		event_patterns: ["system.project.drift"],
		match: { stages: ["production"] },
		severity: "warning",
	},
	{
		id: "R4",
		name: "Clusters down",
		description: "A cluster stopped answering, went missing, or could not be torn down.",
		event_patterns: [
			"system.project.cluster_unreachable",
			"system.project.cluster_missing",
			"system.project.reap_gave_up",
		],
		match: {},
		severity: "critical",
	},
	{
		id: "R5",
		name: "Access to clouds and repos",
		description: "A cloud connection, a repository credential, a GitOps credential or a self-hosted runner stopped working.",
		event_patterns: [
			"system.cloud_connection.failing",
			"system.connector.token_failed",
			"system.gitops_credential.needs_attention",
			"system.runner.offline",
		],
		match: {},
		severity: "warning",
	},
	{
		id: "R6",
		name: "Usage limits",
		description: "Usage crossed 80% or 100% of what the plan includes.",
		event_patterns: [USAGE_THRESHOLD_KEY],
		match: {},
		severity: "warning",
	},
];

/** The recommended rules an organization does not have yet, judged by name. */
export function missingRecommendedRules(existingNames: Iterable<string>): RecommendedRule[] {
	const have = new Set([...existingNames].map((n) => n.trim().toLowerCase()));
	return RECOMMENDED_RULES.filter((r) => !have.has(r.name.toLowerCase()));
}
