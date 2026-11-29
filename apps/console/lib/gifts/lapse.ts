// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a page shows after an organization's gifted plan ended (#8089, gift-design SPEC §4,
// "Read-only on Hobby").
//
// `lib/gifts/read-only.ts` decides who is read-only: everyone but the owner, enforced by the PDP.
// The owner is within Hobby's limit and keeps full access to what Hobby includes, but the Pro
// features the org used while it held the gift (alert policies, its own runners, other members'
// access) are over the limit too. Their pages used to answer the owner with the upsell, as if the
// org had never had them. Under the design they stay visible and view-only, with a strip that says
// so and offers to restore Pro. `readPlanLapse` answers whether a page is in that state, for whom,
// and whether this viewer may restore Pro; the pages decide what that means for their own controls.

import { eq, sql } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import type { ResolvedScope } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { deploymentMode } from "@/lib/billing/config";
import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { isGiftLapsedOrg } from "./read-only";

/** An organization whose gifted plan ended, as one viewer sees it. */
export interface PlanLapse {
	/** Whether this viewer is read-only there (everyone but the owner; `actor.readOnly`). */
	viewerReadOnly: boolean;
	/** Whether this viewer may restore Pro (the billing permission). */
	canRestore: boolean;
	/** The organization's name, as the strips say it. */
	orgName: string;
}

/**
 * The lapse for the actor's organization, or null when there is none: a hosted organization (not
 * the personal workspace) on Hobby's entitlements whose gifted plan ended with nothing after it. A
 * self-managed instance has no gifts. A lapse that cannot be read is none: the pages fall back to
 * what they showed before, which is the upsell, never an unlocked control.
 */
export async function readPlanLapse(actor: ResolvedScope): Promise<PlanLapse | null> {
	if (deploymentMode() !== "hosted") return null;
	if (actor.orgId === actor.userId) return null;
	if ((actor.entitlements ?? COMMUNITY_ENTITLEMENTS).organizations) return null;
	try {
		// A read-only actor is one the scope already found lapsed; only the owner needs the read.
		const viewerReadOnly = actor.readOnly === "plan_lapsed";
		if (!viewerReadOnly && !(await isGiftLapsedOrg(actor.orgId))) return null;
		const [billing, [org]] = await Promise.all([
			getPdp().can(actor, "manage_billing", { type: "billing" }),
			getServiceDb()
				.select({ name: organization.name })
				.from(organization)
				.where(eq(organization.id, actor.orgId))
				.limit(1),
		]);
		if (!org) return null;
		return { viewerReadOnly, canRestore: billing.allowed, orgName: org.name };
	} catch {
		return null;
	}
}

/**
 * When the organization's own runners stop taking new deploys, as an ISO instant, or null once they
 * already have (or when it cannot be read). After a gift or contract ends, those runners always plan
 * and tear down, and keep taking other jobs at Hobby's concurrency for a wind-down window. Read from
 * the claim path's own SQL (programmables.sql `org_lapsed_since`, `lapse_wind_down`), so the page and
 * the claim cannot disagree about the date. Call only for an organization `readPlanLapse` found lapsed.
 */
export async function readRunnerWindDownEnd(orgId: string): Promise<string | null> {
	try {
		const rows = await getServiceDb().execute<{ ends_ms: number | null }>(
			sql`select (extract(epoch from w.ends) * 1000)::float8 as ends_ms
			    from (select public.org_lapsed_since(${orgId}::uuid) + public.lapse_wind_down() as ends) w
			    where w.ends > now()`,
		);
		const ms = rows[0]?.ends_ms;
		return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	} catch {
		return null;
	}
}
