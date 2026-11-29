// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database side of a GitHub webhook delivery (spec git-app-pr-loop.md §4.6, GIT-G2): claim the
// delivery once, find the installation it is for, and record what came of it.
//
// CLAIMED ONCE. `git_webhook_deliveries.delivery_id` is unique, so of two deliveries with one id only
// the first insert returns a row. A delivery that was handled (`processed`) or deliberately not
// (`ignored`) is never claimed again. Two cases ARE claimable again, because otherwise a redelivery
// could never repair them: a delivery whose handler `failed`, and one still `received` long after it
// arrived (the process died mid-handling). Re-claiming is one conditional UPDATE, so two concurrent
// redeliveries of the same failed delivery still yield one claim.
//
// Everything here runs on the service role: the route runs before any user is known, and
// git_webhook_deliveries admits no app-role access (lib/db/programmables.sql). The ONLY thing a tenant
// is resolved from is the installation id inside the verified payload, matched against the App that
// signed it.

import { and, eq, isNull, lt, or } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	type GitInstallationStatus,
	type GitWebhookOutcome,
	gitInstallationRepos,
	gitInstallations,
	gitWebhookDeliveries,
} from "@/lib/db/schema";
import type { VerifiedWebhookDelivery } from "@/lib/git/provider/git-provider";

/** How long a `received` delivery may sit before a redelivery may claim it again. */
export const STALE_CLAIM_MS = 10 * 60_000;

/** The outcome of {@link claimDelivery}: the claimed row, or what an earlier claim came to. */
export type ClaimResult = { claimed: true; id: string } | { claimed: false; outcome: GitWebhookOutcome | null };

/**
 * Claims a verified delivery under its delivery id for the App `registrationId` (null for the hosted
 * App). Inserts the row; when one exists, re-claims it only if it `failed` or has sat `received` for
 * {@link STALE_CLAIM_MS}. Otherwise answers with the existing row's outcome.
 */
export async function claimDelivery(
	delivery: VerifiedWebhookDelivery,
	registrationId: string | null,
	now: Date = new Date(),
): Promise<ClaimResult> {
	const db = getServiceDb();
	const fields = {
		registration_id: registrationId,
		event: delivery.event,
		action: delivery.action,
		installation_id: delivery.installationId,
	};
	const [inserted] = await db
		.insert(gitWebhookDeliveries)
		.values({ ...fields, delivery_id: delivery.deliveryId, received_at: now })
		.onConflictDoNothing({ target: gitWebhookDeliveries.delivery_id })
		.returning({ id: gitWebhookDeliveries.id });
	if (inserted) return { claimed: true, id: inserted.id };

	const [reclaimed] = await db
		.update(gitWebhookDeliveries)
		.set({ ...fields, outcome: "received", processed_at: null, received_at: now })
		.where(
			and(
				eq(gitWebhookDeliveries.delivery_id, delivery.deliveryId),
				or(
					eq(gitWebhookDeliveries.outcome, "failed"),
					and(
						eq(gitWebhookDeliveries.outcome, "received"),
						lt(gitWebhookDeliveries.received_at, new Date(now.getTime() - STALE_CLAIM_MS)),
					),
				),
			),
		)
		.returning({ id: gitWebhookDeliveries.id });
	if (reclaimed) return { claimed: true, id: reclaimed.id };

	const [existing] = await db
		.select({ outcome: gitWebhookDeliveries.outcome })
		.from(gitWebhookDeliveries)
		.where(eq(gitWebhookDeliveries.delivery_id, delivery.deliveryId))
		.limit(1);
	return { claimed: false, outcome: existing?.outcome ?? null };
}

/** The installation a delivery resolved to: our row, its org and its status. */
export interface ResolvedInstallation {
	gitInstallationId: string;
	orgId: string;
	status: GitInstallationStatus;
}

/**
 * The installation row of the App `registrationId` (null for the hosted App) with GitHub's
 * `installationId`, or null when this console holds no binding for it.
 */
export async function findInstallation(
	registrationId: string | null,
	installationId: string,
): Promise<ResolvedInstallation | null> {
	const [row] = await getServiceDb()
		.select({ id: gitInstallations.id, orgId: gitInstallations.org_id, status: gitInstallations.status })
		.from(gitInstallations)
		.where(
			and(
				registrationId === null
					? isNull(gitInstallations.registration_id)
					: eq(gitInstallations.registration_id, registrationId),
				eq(gitInstallations.installation_id, installationId),
			),
		)
		.limit(1);
	return row ? { gitInstallationId: row.id, orgId: row.orgId, status: row.status } : null;
}

/** A repository of an installation, as the console holds it. */
export interface ResolvedRepository {
	id: string;
	providerRepoId: string;
	fullName: string;
}

/**
 * The live (not removed) repository `providerRepoId` of installation `gitInstallationId`, or null
 * when the installation does not hold it. This is the per-event re-check that a repository still
 * belongs to the installation the delivery names (spec §4.6).
 */
export async function findInstallationRepository(
	gitInstallationId: string,
	providerRepoId: string,
): Promise<ResolvedRepository | null> {
	const [row] = await getServiceDb()
		.select({
			id: gitInstallationRepos.id,
			providerRepoId: gitInstallationRepos.provider_repo_id,
			fullName: gitInstallationRepos.full_name,
		})
		.from(gitInstallationRepos)
		.where(
			and(
				eq(gitInstallationRepos.git_installation_id, gitInstallationId),
				eq(gitInstallationRepos.provider_repo_id, providerRepoId),
				isNull(gitInstallationRepos.removed_at),
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * Records what came of a claimed delivery: the final outcome, when, and the installation and org it
 * resolved to (both null when it resolved to none).
 */
export async function recordDeliveryOutcome(
	id: string,
	outcome: Exclude<GitWebhookOutcome, "received">,
	installation: ResolvedInstallation | null,
	now: Date = new Date(),
): Promise<void> {
	await getServiceDb()
		.update(gitWebhookDeliveries)
		.set({
			outcome,
			processed_at: now,
			git_installation_id: installation?.gitInstallationId ?? null,
			org_id: installation?.orgId ?? null,
		})
		.where(eq(gitWebhookDeliveries.id, id));
}
