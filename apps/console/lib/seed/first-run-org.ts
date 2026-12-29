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
//
// Two more orgs carry the later first-run stages, so each can be compared with its mockup: one with a
// connected cloud and no project ("no-project"), and one with designed projects never previewed
// ("never-previewed"). Each has its own derived ids, so it never collides with the demo org's rows.

import { and, eq, sql } from "drizzle-orm";
import { ensureMemberGrant } from "@/lib/authz/grants";
import type { Db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema";
import { DEMO } from "./catalog";
import { type SeedCtx, seedConnectors, seedProjects, teardownOrg } from "./builders";
import { makeIds } from "./ids";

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

/** The orgs that stand at a later first-run stage, each under its own slug. */
const STAGE_ORGS = [
	{ suffix: "first-run-cloud", label: "cloud connected", projects: false },
	{ suffix: "first-run-project", label: "project designed", projects: true },
] as const;

/** A stage org's slug, ids and id. */
function stageOrg(ctx: Pick<SeedCtx, "slug">, suffix: string) {
	const slug = `${ctx.slug}-${suffix}`;
	const id = makeIds(slug);
	return { slug, id, orgId: id("org") };
}

/**
 * Seeds the stage orgs the demo owner owns: the org, the owner's membership and grant, its clouds, and
 * for the later stage its projects — with no job, so nothing was ever previewed. Run after `seedAuthz`.
 */
export async function seedStageOrgs(ctx: SeedCtx): Promise<void> {
	const { db, ownerId, now } = ctx;
	for (const s of STAGE_ORGS) {
		const { slug, id, orgId } = stageOrg(ctx, s.suffix);
		const name = `${DEMO.orgName} (${s.label})`;
		const metadata = JSON.stringify({ demo: true, seededAt: now.toISOString(), seeder: "seed-demo", purpose: s.suffix });
		await db
			.insert(organization)
			.values({ id: orgId, name, slug, metadata })
			.onConflictDoUpdate({ target: organization.id, set: { name, slug, metadata } });
		await db
			.insert(member)
			.values({ id: id("member:owner"), organizationId: orgId, userId: ownerId, role: "owner", status: "active" })
			.onConflictDoNothing();
		await ensureMemberGrant(orgId, ownerId, "owner");
		const sub: SeedCtx = { ...ctx, orgId, slug, id };
		const connectors = await seedConnectors(sub);
		// Designed, never deployed: projects and their draft environments, no clusters, so the Clusters
		// page shows the "preview before you deploy" stage rather than a cluster table.
		if (s.projects) await seedProjects(sub, connectors, { designedOnly: true });
	}
}

/** Removes the stage orgs and everything the seed wrote in them, named by their derived ids. */
export async function teardownStageOrgs(db: Db, ctx: Pick<SeedCtx, "slug">): Promise<void> {
	for (const s of STAGE_ORGS) {
		const { slug, id, orgId } = stageOrg(ctx, s.suffix);
		await db.execute(sql`delete from grants where org_id = ${orgId}::uuid`);
		await teardownOrg(db, orgId, id, slug);
	}
}
