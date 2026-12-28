// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "GitOps credential needs attention" (alert catalogue #14, `system.gitops_credential.needs_attention`).
// The in-cluster refresher renews ArgoCD's read-only repo token every hour; when it stops, ArgoCD
// stops syncing within the hour and nothing else says why. One alert per environment:
//   · RAISED when the token route refuses a mint for a reason waiting will not fix (the repo is not
//     bound or installed, the bot credential was revoked or refused), or — by the sweep below — when a
//     refresher never renewed at all (silent 15 minutes after its keys were recorded, or the keys
//     still missing 3 hours after registration: lib/gitops/deploy-status.ts, refresherSilence);
//   · RESOLVED by the next successful mint.
// A retryable refusal (the mint service was briefly unavailable) raises nothing: the refresher
// retries on its own, and the console's credential line already shows it.

import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { alerts, gitopsCredentialBindings, projectEnvironments } from "@/lib/db/schema";
import { refresherSilence } from "@/lib/gitops/deploy-status";
import type { AlertEventContext } from "@/types/jsonb.types";
import { emitAlertEventSafe } from "./emit";
import { resolveAlertSafe } from "./lifecycle";

/** The signal's emit key. */
export const GITOPS_CREDENTIAL_KEY = "system.gitops_credential.needs_attention";

/** What each recorded refusal means to the person reading the alert. */
const REASON_TEXT: Readonly<Record<string, string>> = {
	repo_not_bound: "The refresher asked for a repository this environment's credential does not cover.",
	repo_not_installed: "The Alethia GitHub App is no longer installed on the repository.",
	installation_refused: "GitHub refused the Alethia GitHub App's installation token for the repository.",
	bot_not_connected: "The organization's bot credential for this repository's Git host is not connected.",
	bot_credential_revoked: "The bot credential for this repository's Git host was revoked.",
	bot_scope_refused: "The bot credential no longer has read access to the repository.",
	bot_credential_refused: "The Git host refused the bot credential.",
	mint_failed: "A read token for the repository could not be made.",
	refresher_silent: "The in-cluster refresher has not renewed the repository token since the last deploy.",
	cluster_keys_missing: "The deploy did not record the cluster's signing keys, so the refresher cannot sign in.",
};

/** Refusals the refresher retries on its own, which raise nothing. */
const RETRYABLE = new Set(["mint_unavailable"]);

/** The condition key of one environment's GitOps credential. */
export function gitopsCredentialSubject(environmentId: string): string {
	return `env:${environmentId}`;
}

/** The facts of one binding a refresh outcome is recorded on. */
export interface RefreshOutcome {
	orgId: string;
	environmentId: string;
	projectId?: string | null;
	/** The recorded refusal code, or null for a successful mint. */
	error: string | null;
}

/** Whether a recorded refusal is one the alert reports (a retryable one is not). */
export function refusalNeedsAttention(error: string): boolean {
	return !RETRYABLE.has(error);
}

/** The alert of a refusal that needs attention: what it means, and the environment it is about. */
export function refusalAlertContext(o: RefreshOutcome & { error: string }): AlertEventContext {
	return {
		title: "ArgoCD's repository credential is not being renewed",
		summary: `${REASON_TEXT[o.error] ?? "The credential refresher's request was refused."} ArgoCD stops syncing when the current token expires.`,
		severity: "warning",
		project_id: o.projectId ?? undefined,
		environment_id: o.environmentId,
		subject_key: gitopsCredentialSubject(o.environmentId),
	};
}

/** Raises or resolves the alert from one refresh outcome. Fire-and-forget; never throws. */
export function applyRefreshOutcome(o: RefreshOutcome): void {
	if (o.error === null) {
		resolveAlertSafe(o.orgId, GITOPS_CREDENTIAL_KEY, gitopsCredentialSubject(o.environmentId));
		return;
	}
	if (!refusalNeedsAttention(o.error)) return;
	emitAlertEventSafe(o.orgId, GITOPS_CREDENTIAL_KEY, refusalAlertContext({ ...o, error: o.error }));
}

/** The most bindings one sweep reads. */
const SILENCE_BATCH = 200;

/**
 * Raises the alert for every binding whose refresher never renewed and is past waiting for, and that
 * has no open alert yet. Returns how many it raised.
 */
export async function sweepSilentRefreshers(db: Db, now: Date = new Date()): Promise<number> {
	const rows = await db
		.select({
			environment_id: gitopsCredentialBindings.environment_id,
			org_id: gitopsCredentialBindings.org_id,
			project_id: projectEnvironments.project_id,
			issuer: gitopsCredentialBindings.issuer,
			updated_at: gitopsCredentialBindings.updated_at,
		})
		.from(gitopsCredentialBindings)
		.innerJoin(projectEnvironments, eq(projectEnvironments.id, gitopsCredentialBindings.environment_id))
		.where(
			and(
				isNull(gitopsCredentialBindings.last_refresh_at),
				isNull(gitopsCredentialBindings.last_refresh_error),
				sql`NOT EXISTS (
					SELECT 1 FROM ${alerts}
					 WHERE ${alerts.org_id} = ${gitopsCredentialBindings.org_id}
					   AND ${alerts.signal} = ${GITOPS_CREDENTIAL_KEY}
					   AND ${alerts.subject_key} = 'env:' || ${gitopsCredentialBindings.environment_id}::text
					   AND ${alerts.status} <> 'resolved'
				)`,
			),
		)
		.limit(SILENCE_BATCH);

	let raised = 0;
	for (const row of rows) {
		const silence = refresherSilence(
			{ lastRefreshAt: null, lastRefreshError: null, keysRecorded: row.issuer !== null, registeredAt: row.updated_at },
			now,
		);
		if (!silence) continue;
		applyRefreshOutcome({ orgId: row.org_id, environmentId: row.environment_id, projectId: row.project_id, error: silence });
		raised += 1;
	}
	return raised;
}
