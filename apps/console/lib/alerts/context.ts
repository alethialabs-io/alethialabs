// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The facts the pipeline adds to an event before it is matched (design: alerts-final-2026-12-26,
// data model §6.3). An emit site names what it knows — usually an environment id — and the pipeline
// fills in what a rule matches on and what a message links to: the environment's stage and project,
// and a link to the alert in the console. One place, so a rule narrowed to production behaves the
// same for every signal, whichever site raised it.

import { eq } from "drizzle-orm";
import { getAuthConfig } from "@/lib/config/auth";
import { getServiceDb } from "@/lib/db";
import { organization, projectEnvironments } from "@/lib/db/schema";
import type { EnvironmentStage } from "@/lib/db/schema/enums";
import type { AlertEventContext } from "@/types/jsonb.types";

/** The stage and project of an environment, or nothing when it does not exist (any more). */
export async function environmentFacts(
	environmentId: string,
): Promise<{ stage: EnvironmentStage; projectId: string } | null> {
	const [row] = await getServiceDb()
		.select({ stage: projectEnvironments.stage, projectId: projectEnvironments.project_id })
		.from(projectEnvironments)
		.where(eq(projectEnvironments.id, environmentId))
		.limit(1);
	return row ?? null;
}

/**
 * The event with the environment's stage and project filled in when it names an environment and
 * does not say them itself. A lookup that fails leaves the event as it was: an unnarrowed rule still
 * matches it, and a rule narrowed to a stage does not, which is the safe side.
 */
export async function enrichContext(context: AlertEventContext): Promise<AlertEventContext> {
	if (!context.environment_id || (context.environment_stage && context.project_id)) return context;
	try {
		const facts = await environmentFacts(context.environment_id);
		if (!facts) return context;
		return {
			...context,
			environment_stage: context.environment_stage ?? facts.stage,
			project_id: context.project_id ?? facts.projectId,
		};
	} catch {
		return context;
	}
}

// Organization slugs change rarely; a short cache keeps a burst of emits from reading the same row.
const SLUG_TTL_MS = 5 * 60_000;
const slugs = new Map<string, { slug: string | null; at: number }>();

/** The organization's slug (cached briefly), or null. */
async function orgSlug(orgId: string): Promise<string | null> {
	const hit = slugs.get(orgId);
	if (hit && Date.now() - hit.at < SLUG_TTL_MS) return hit.slug;
	const [row] = await getServiceDb()
		.select({ slug: organization.slug })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	const slug = row?.slug ?? null;
	slugs.set(orgId, { slug, at: Date.now() });
	return slug;
}

/** The Alerts page of an organization, opened on one alert when an id is given. */
export async function alertsPageLink(orgId: string, alertId?: string): Promise<string | undefined> {
	try {
		const slug = await orgSlug(orgId);
		if (!slug) return undefined;
		const base = getAuthConfig().baseURL.replace(/\/+$/, "");
		const page = `${base}/${slug}/~/alerts`;
		return alertId ? `${page}?alert=${encodeURIComponent(alertId)}` : page;
	} catch {
		return undefined;
	}
}
