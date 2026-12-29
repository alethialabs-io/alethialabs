// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access grants the demo people need, and a second, EMPTY organization the demo owner can switch
// to. The fidelity audit (2026-12-29) could not compare the Clusters page's first-run stages, because
// the only seeded org has clusters in every state; an org with no cloud, no project and no cluster is
// the "no-cloud" stage (components/onboarding/setup-steps.ts), which the page shows to a new org.
//
// Grants are written the way membership writes them (`ensureMemberGrant`, lib/authz/grants.ts: the
// grants row and its OpenFGA tuple), so they run after `seedAuthz` has loaded the model. Without them
// a seeded member holds a membership and no role, so pages that ask "who can decide" name nobody.

import { and, eq, sql } from "drizzle-orm";
import { ensureMemberGrant } from "@/lib/authz/grants";
import type { Db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema";
import { DEMO } from "./catalog";
import type { SeedCtx } from "./builders";

/** The second org's id, slug and name. */
export function firstRunOrg(ctx: Pick<SeedCtx, "id" | "slug">) {
	return { id: ctx.id("org:first-run"), slug: `${ctx.slug}-first-run`, name: `${DEMO.orgName} (new)` };
}

/** Grants the owner and the demo members their roles in the demo org. Run after `seedAuthz`. */
export async function seedMemberGrants(ctx: SeedCtx): Promise<void> {
	await ensureMemberGrant(ctx.orgId, ctx.ownerId, "owner");
	for (const m of DEMO.members) await ensureMemberGrant(ctx.orgId, ctx.id(`user:${m.email}`), m.role);
}

/** Seeds the empty second org the demo owner owns: the org, the owner's membership and grant. */
export async function seedFirstRunOrg(ctx: SeedCtx): Promise<void> {
	const { db, ownerId, now } = ctx;
	const org = firstRunOrg(ctx);
	const metadata = JSON.stringify({ demo: true, seededAt: now.toISOString(), seeder: "seed-demo", purpose: "first-run" });
	await db
		.insert(organization)
		.values({ id: org.id, name: org.name, slug: org.slug, metadata })
		.onConflictDoUpdate({ target: organization.id, set: { name: org.name, slug: org.slug, metadata } });
	await db
		.insert(member)
		.values({ id: ctx.id("member:first-run:owner"), organizationId: org.id, userId: ownerId, role: "owner", status: "active" })
		.onConflictDoNothing();
	await ensureMemberGrant(org.id, ownerId, "owner");
}

/**
 * Removes the second org, its membership and its grant rows. Only the seed's own demo-marked org is
 * named, by its derived id; a reseed writes the grant again through `ensureMemberGrant`.
 */
export async function teardownFirstRunOrg(db: Db, ctx: Pick<SeedCtx, "id" | "slug" | "ownerId">): Promise<void> {
	const org = firstRunOrg(ctx);
	await db.execute(sql`delete from grants where org_id = ${org.id}::uuid`);
	await db.delete(member).where(and(eq(member.organizationId, org.id), eq(member.userId, ctx.ownerId)));
	await db.delete(organization).where(eq(organization.id, org.id));
}
