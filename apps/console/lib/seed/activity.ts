// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo org's Activity feed (Settings › Activity). The fidelity sweep (2026-12-29) found it read "No
// activity yet" over an org with weeks of seeded deploys, exceptions and approvals — a feed that
// contradicts every other page. These rows are what the console's own `recordActivity` writes for the
// same actions (the action names and resource types are the ones humanize-event.ts words), dated
// across the seed's history.
//
// The table is append-only (WORM, programmables.sql): a teardown cannot remove these rows, so they are
// written once per org — a reseed that finds the seed's rows already there adds none.

import { and, eq, sql } from "drizzle-orm";
import { authzActivityLog } from "@/lib/db/schema";
import { DEMO, type EnvSpec, type ProjectSpec } from "./catalog";
import type { SeedCtx } from "./builders";

/** The projects and environments the seed made. */
type Seeded = readonly { project: ProjectSpec; projectId: string; envs: readonly { env: EnvSpec; envId: string }[] }[];

/** Marks the rows this seed wrote (the `reason` of its first row), so a reseed can tell. */
const SEED_MARK = "Demo history (seed-demo).";

/** Seeds the demo org's activity once. */
export async function seedActivity(ctx: SeedCtx, seeded: Seeded): Promise<void> {
	const { db, orgId, ownerId, id, now } = ctx;
	const marked = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(authzActivityLog)
		.where(and(eq(authzActivityLog.org_id, orgId), eq(authzActivityLog.reason, SEED_MARK)));
	if ((marked[0]?.n ?? 0) > 0) return;

	const ago = (days: number, hours = 0) => new Date(now.getTime() - (days * 24 + hours) * 3_600_000);
	const admin = id(`user:${DEMO.members[0].email}`);
	const prod = seeded.flatMap((p) => p.envs.filter((e) => e.env.stage === "production").map((e) => ({ p, e })));
	const first = seeded[0];
	const rows: Omit<typeof authzActivityLog.$inferInsert, "org_id" | "decision">[] = [
		{ actor_id: ownerId, action: "create", resource_type: "org", resource_id: orgId, ts: ago(40), reason: SEED_MARK },
		...seeded.slice(0, 4).map((p, i) => ({
			actor_id: i % 2 === 0 ? ownerId : admin,
			action: "create",
			resource_type: "project",
			resource_id: p.projectId,
			resource_name: p.project.name,
			ts: ago(38 - i * 2),
		})),
		...(first
			? [{ actor_id: admin, action: "edit", resource_type: "project", resource_id: first.projectId, resource_name: first.project.name, ts: ago(9, 4) }]
			: []),
		...prod.slice(0, 5).map(({ p, e }, i) => ({
			actor_id: i % 2 === 0 ? ownerId : admin,
			action: "deploy",
			resource_type: "environment",
			resource_id: e.envId,
			resource_name: `${p.project.name}/${e.env.stage}`,
			ts: ago(6 - i, 3),
		})),
		{ actor_id: ownerId, action: "update_exception_policy", resource_type: "org", resource_id: orgId, ts: ago(5, 6), reason: "Exceptions may last up to 7 days." },
	];
	await db.insert(authzActivityLog).values(rows.map((r) => ({ ...r, decision: true, org_id: orgId })));
}
