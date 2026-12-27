// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The catch-up of a rule that was just turned on. An alert opens when an emitted event matches a rule
// (./emit.ts), so a rule turned on while its condition is ALREADY true heard nothing: someone turns on
// "Drift in production" while production is drifted, and Open now says nothing is wrong. This module
// reads the conditions whose current state is on record and emits each through the same pipeline,
// restricted to the rules just turned on, so:
//   · the alert is the same row a later real event of that condition counts onto (one condition, one
//     alert per rule — the partial unique index of lifecycle.ts);
//   · it is told to the rule's destinations like any other new alert, through the plan gate;
//   · it carries `caught_up`, and its timeline says it was already the case when the rule was turned
//     on — the condition is real, only its "when" is not an event;
//   · a rule that already has the condition open is left alone, and so is every other rule.
//
// Only conditions with a current-state reading are caught up. One-off events — a deploy, plan or
// destroy that failed, an interrupted apply, a usage threshold crossed — have no "now", and are left
// to their next occurrence. So are the conditions with no stored reading (a cluster's reachability is
// probed, not kept) and the Enterprise audit stream, whose state lives behind its module's port: each
// is listed in NOT_CAUGHT_UP with the reason, and a test fails if a self-resolving signal is in
// neither list.

import { and, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	accessChangeRequests,
	applyApprovals,
	cloudIdentities,
	connectorHealth,
	environmentDrift,
	environmentPromotions,
	gitopsCredentialBindings,
	projectEnvironments,
	projects,
	runners,
} from "@/lib/db/schema";
import { CONNECTOR_TOKEN_FAILED_KEY, connectorFailedContext } from "@/lib/connectors/health";
import { log } from "@/lib/observability/log";
import type { AlertEventContext } from "@/types/jsonb.types";
import { approvalSubject, APPROVAL_WAITING_KEY } from "./approval-alerts";
import { eventMatches } from "./catalog";
import { CLOUD_CONNECTION_FAILING_KEY, connectionSubject } from "./connection-alerts";
import { DRIFT_KEY, infraDriftSubject } from "./drift-alerts";
import { emitAlertEvent } from "./emit";
import { GITOPS_CREDENTIAL_KEY, refusalAlertContext, refusalNeedsAttention } from "./gitops-credential-alerts";
import { RUNNER_OFFLINE_KEY, runnerSubject } from "./runner-alerts";

/** "Promotion blocked" (alert catalogue #7); the key lib/promotions/lifecycle.ts emits. */
const PROMOTION_BLOCKED_KEY = "system.promotion.blocked";

/** The most conditions one signal catches up per call; a rule turned on is not a bulk import. */
const PER_SIGNAL_LIMIT = 100;

/** The sentence a caught-up alert's summary ends with, so a destination's reader knows too. */
export const CAUGHT_UP_NOTE = "This was already the case when the rule was turned on.";

/** One condition that is true now: the signal and the context its emit site would have sent. */
export interface CurrentCondition {
	signal: string;
	context: AlertEventContext;
}

type ConditionReader = (orgId: string) => Promise<CurrentCondition[]>;

/** Every environment of the org whose last infrastructure scan found drift. */
const driftNow: ConditionReader = async (orgId) => {
	const rows = await getServiceDb()
		.select({
			projectId: environmentDrift.project_id,
			environmentId: environmentDrift.environment_id,
			drifted: environmentDrift.drifted,
			projectName: projects.project_name,
			envName: projectEnvironments.name,
		})
		.from(environmentDrift)
		.innerJoin(projects, eq(projects.id, environmentDrift.project_id))
		.innerJoin(projectEnvironments, eq(projectEnvironments.id, environmentDrift.environment_id))
		.where(and(eq(projects.org_id, orgId), eq(environmentDrift.in_sync, false)))
		.limit(PER_SIGNAL_LIMIT);
	return rows.flatMap((r) =>
		r.environmentId
			? [
					{
						signal: DRIFT_KEY,
						context: {
							title: "Infrastructure drift detected",
							summary: `${
								r.drifted > 0
									? `${r.drifted} resource${r.drifted === 1 ? "" : "s"} in the cloud no longer match what Alethia deployed`
									: "The cloud no longer matches what Alethia deployed"
							} (${r.projectName} / ${r.envName}).`,
							severity: "warning",
							project_id: r.projectId,
							environment_id: r.environmentId,
							subject_key: infraDriftSubject(r.environmentId),
						},
					},
				]
			: [],
	);
};

/** Every cloud account of the org that is connected with permissions missing, or cut off. */
const connectionsNow: ConditionReader = async (orgId) => {
	const rows = await getServiceDb()
		.select({
			id: cloudIdentities.id,
			provider: cloudIdentities.provider,
			status: cloudIdentities.status,
			error: cloudIdentities.last_error,
			missing: cloudIdentities.missing_permissions,
		})
		.from(cloudIdentities)
		.where(and(eq(cloudIdentities.org_id, orgId), inArray(cloudIdentities.status, ["degraded", "disconnected"])))
		.limit(PER_SIGNAL_LIMIT);
	return rows.map((r) => {
		const cutOff = r.status === "disconnected";
		const missing = r.missing ?? [];
		const provider = r.provider.toUpperCase();
		return {
			signal: CLOUD_CONNECTION_FAILING_KEY,
			context: {
				title: cutOff
					? `Alethia can no longer sign in to a ${provider} account`
					: `A ${provider} account is missing permissions`,
				summary: cutOff
					? (r.error ?? "The account's verify failed.")
					: `Missing: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}.`,
				severity: cutOff ? "critical" : "warning",
				resource_type: "cloud_identity",
				resource_id: r.id,
				connection_id: r.id,
				subject_key: connectionSubject(r.id),
			},
		};
	});
};

/** Every self-hosted runner of the org that is offline (a managed runner is Alethia's to watch). */
const runnersNow: ConditionReader = async (orgId) => {
	const rows = await getServiceDb()
		.select({ id: runners.id, name: runners.name })
		.from(runners)
		.where(and(eq(runners.org_id, orgId), sql`${runners.operator} = 'self'`, eq(runners.status, "OFFLINE")))
		.limit(PER_SIGNAL_LIMIT);
	return rows.map((r) => ({
		signal: RUNNER_OFFLINE_KEY,
		context: {
			title: `Runner offline: ${r.name}`,
			summary: "The runner stopped answering. Jobs that need it wait until it is back or another runner can take them.",
			severity: "warning",
			resource_type: "runner",
			resource_id: r.id,
			runner_id: r.id,
			subject_key: runnerSubject(r.id),
		},
	}));
};

/** What an apply approval asks a person to approve, in the words its request site uses. */
function approvalTitle(operation: string, projectName: string | null): string {
	switch (operation) {
		case "release":
			return "Approval needed to release an environment";
		case "delete_project":
			return projectName ? `Approval needed to delete project ${projectName}` : "Approval needed to delete a project";
		default:
			return `Approval needed to ${operation} an environment`;
	}
}

/** Every request of the org still waiting on a person: apply approvals, promotions, access changes. */
const approvalsNow: ConditionReader = async (orgId) => [
	...(await applyApprovalsNow(orgId)),
	...(await promotionsWaitingNow(orgId)),
	...(await accessChangesNow(orgId)),
];

/** Every promotion of the org parked for approval, in the words its park site uses. */
async function promotionsWaitingNow(orgId: string): Promise<CurrentCondition[]> {
	const rows = await getServiceDb()
		.select({
			id: environmentPromotions.id,
			projectId: environmentPromotions.project_id,
			targetId: environmentPromotions.target_environment_id,
		})
		.from(environmentPromotions)
		.where(and(eq(environmentPromotions.org_id, orgId), eq(environmentPromotions.status, "PENDING_APPROVAL")))
		.limit(PER_SIGNAL_LIMIT);
	return rows.map((r) => ({
		signal: APPROVAL_WAITING_KEY,
		context: {
			title: "A promotion is waiting for approval",
			summary: "Its plan is ready. It deploys once the required approvals are given.",
			severity: "warning",
			promotion_id: r.id,
			project_id: r.projectId,
			environment_id: r.targetId,
			subject_key: approvalSubject("promotion", r.id),
		},
	}));
}

/** Every access change of the org an agent asked for that is still pending and not yet run out. */
async function accessChangesNow(orgId: string): Promise<CurrentCondition[]> {
	const rows = await getServiceDb()
		.select({ id: accessChangeRequests.id, summary: accessChangeRequests.summary, reason: accessChangeRequests.reason })
		.from(accessChangeRequests)
		.where(
			and(
				eq(accessChangeRequests.org_id, orgId),
				eq(accessChangeRequests.status, "pending"),
				gt(accessChangeRequests.expires_at, sql`now()`),
			),
		)
		.limit(PER_SIGNAL_LIMIT);
	return rows.map((r) => ({
		signal: APPROVAL_WAITING_KEY,
		context: {
			title: `Approval needed: ${r.summary}`,
			summary: r.reason ?? undefined,
			severity: "warning",
			subject_key: approvalSubject("access_change", r.id),
		},
	}));
}

/**
 * Every target environment of the org whose LATEST promotion was blocked. A later promotion that
 * succeeds resolves the alert, so only the newest promotion of each target says whether it stands.
 */
const promotionsBlockedNow: ConditionReader = async (orgId) => {
	const rows = await getServiceDb()
		.selectDistinctOn([environmentPromotions.target_environment_id], {
			id: environmentPromotions.id,
			status: environmentPromotions.status,
			error: environmentPromotions.error_message,
			projectId: environmentPromotions.project_id,
			targetId: environmentPromotions.target_environment_id,
		})
		.from(environmentPromotions)
		.where(eq(environmentPromotions.org_id, orgId))
		.orderBy(environmentPromotions.target_environment_id, desc(environmentPromotions.created_at))
		.limit(PER_SIGNAL_LIMIT);
	return rows
		.filter((r) => r.status === "BLOCKED")
		.map((r) => ({
			signal: PROMOTION_BLOCKED_KEY,
			context: {
				title: "A promotion was blocked",
				summary: r.error ?? "A protection gate failed",
				severity: "warning",
				promotion_id: r.id,
				project_id: r.projectId,
				environment_id: r.targetId,
				subject_key: `env:${r.targetId}`,
			},
		}));
};

/** Every environment of the org whose GitOps credential refresher was last refused for good. */
const gitopsCredentialsNow: ConditionReader = async (orgId) => {
	const rows = await getServiceDb()
		.select({
			environmentId: gitopsCredentialBindings.environment_id,
			projectId: projectEnvironments.project_id,
			error: gitopsCredentialBindings.last_refresh_error,
		})
		.from(gitopsCredentialBindings)
		.innerJoin(projectEnvironments, eq(projectEnvironments.id, gitopsCredentialBindings.environment_id))
		.where(and(eq(gitopsCredentialBindings.org_id, orgId), isNotNull(gitopsCredentialBindings.last_refresh_error)))
		.limit(PER_SIGNAL_LIMIT);
	return rows.flatMap((r) =>
		r.error && refusalNeedsAttention(r.error)
			? [
					{
						signal: GITOPS_CREDENTIAL_KEY,
						context: refusalAlertContext({ orgId, environmentId: r.environmentId, projectId: r.projectId, error: r.error }),
					},
				]
			: [],
	);
};

/** Every person's Git credential in the org that was last found failed. */
const connectorsNow: ConditionReader = async (orgId) => {
	const rows = await getServiceDb()
		.select({ provider: connectorHealth.provider, userId: connectorHealth.user_id, error: connectorHealth.last_error })
		.from(connectorHealth)
		.where(and(eq(connectorHealth.org_id, orgId), eq(connectorHealth.status, "failed")))
		.limit(PER_SIGNAL_LIMIT);
	return rows.map((r) => ({ signal: CONNECTOR_TOKEN_FAILED_KEY, context: connectorFailedContext(r.provider, r.userId, r.error) }));
};

/** Every apply approval of the org still waiting on a person and not yet run out. */
async function applyApprovalsNow(orgId: string): Promise<CurrentCondition[]> {
	const rows = await getServiceDb()
		.select({
			id: applyApprovals.id,
			operation: applyApprovals.operation,
			reason: applyApprovals.reason,
			projectId: applyApprovals.project_id,
			environmentId: applyApprovals.environment_id,
			projectName: projects.project_name,
		})
		.from(applyApprovals)
		.leftJoin(projects, eq(projects.id, applyApprovals.project_id))
		.where(
			and(
				eq(applyApprovals.org_id, orgId),
				eq(applyApprovals.status, "pending"),
				isNotNull(applyApprovals.expires_at),
				gt(applyApprovals.expires_at, sql`now()`),
			),
		)
		.limit(PER_SIGNAL_LIMIT);
	return rows.map((r) => ({
		signal: APPROVAL_WAITING_KEY,
		context: {
			title: approvalTitle(r.operation, r.projectName),
			summary: r.reason ?? undefined,
			severity: "warning",
			approval_id: r.id,
			project_id: r.projectId ?? undefined,
			environment_id: r.environmentId ?? undefined,
			subject_key: approvalSubject("apply", r.id),
		},
	}));
}

/** The signals caught up, each with the reader of its current state. */
export const CAUGHT_UP: ReadonlyMap<string, ConditionReader> = new Map([
	[DRIFT_KEY, driftNow],
	[CLOUD_CONNECTION_FAILING_KEY, connectionsNow],
	[RUNNER_OFFLINE_KEY, runnersNow],
	[APPROVAL_WAITING_KEY, approvalsNow],
	[PROMOTION_BLOCKED_KEY, promotionsBlockedNow],
	[GITOPS_CREDENTIAL_KEY, gitopsCredentialsNow],
	[CONNECTOR_TOKEN_FAILED_KEY, connectorsNow],
]);

/**
 * The self-resolving signals that are NOT caught up, and why. A self-resolving signal in neither this
 * list nor CAUGHT_UP fails tests/lib/alerts/catch-up.test.ts, so a new signal is a decision.
 */
export const NOT_CAUGHT_UP: ReadonlyMap<string, string> = new Map([
	["system.deploy.failed", "a failed deploy is an event; the next one opens it"],
	["system.destroy.failed", "a failed destroy is an event; the next one opens it"],
	["system.plan.failed", "a failed plan is an event; the next one opens it"],
	["system.job.waiting_for_runner", "a job's wait is minutes long; the next wait opens it"],
	["system.project.cluster_unreachable", "reachability is probed, not stored"],
	["system.project.cluster_missing", "found by a probe, not stored"],
	["system.project.reap_gave_up", "recorded on the job, not kept as a standing state"],
	["system.audit_stream.state_changed", "the Enterprise audit stream keeps its state behind its module's port"],
	["system.alerts.destination_failing", "built in: its own sweep raises it"],
	["system.alerts.rule_noisy", "built in: its own sweep raises it"],
	["system.alerts.paused", "built in: the plan gate raises it"],
]);

/** The rule fields the catch-up reads. */
export interface CaughtUpRule {
	id: string;
	enabled: boolean;
	event_patterns: readonly string[];
}

/**
 * Opens, for rules just turned on or created, the alerts of conditions that are already true, and
 * tells their destinations. Returns how many deliveries were written. Never throws: a rule save must
 * not fail because its catch-up did; a failure is logged, and the next real event opens the alert.
 */
export async function catchUpRules(orgId: string, rules: readonly CaughtUpRule[]): Promise<number> {
	const on = rules.filter((r) => r.enabled);
	if (on.length === 0) return 0;
	const ruleIds = on.map((r) => r.id);
	let told = 0;
	for (const [signal, read] of CAUGHT_UP) {
		if (!on.some((r) => r.event_patterns.some((p) => eventMatches(p, signal)))) continue;
		try {
			for (const condition of await read(orgId)) {
				const summary = condition.context.summary;
				told += await emitAlertEvent(
					orgId,
					condition.signal,
					{
						...condition.context,
						summary: summary ? `${summary} ${CAUGHT_UP_NOTE}` : CAUGHT_UP_NOTE,
						caught_up: true,
					},
					{ catchUp: { ruleIds } },
				);
			}
		} catch (err) {
			log.error(`[alerts] catch-up failed (${signal})`, { event_key: signal, err });
		}
	}
	return told;
}
