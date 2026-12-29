// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the demo seed asks of the database it is about to write to, before it writes anything.
//
// The process gate in scripts/seed-demo.ts (NODE_ENV / VERCEL_ENV) says where the script RUNS, not
// what it writes to: a laptop or CI job holding another database's URL passes it. So the seed also
// checks the target, in two layers:
//
//   1. A positive condition: the target must be KNOWN to be a local or sandbox database. That is a
//      database on the loopback interface (localhost, 127.0.0.1, ::1), which is where every sandbox
//      env on the box (`pnpm env:up` writes localhost:5433) and a local compose stack put it. A
//      production install reaches its database by a service or remote host name, so it is not known
//      to be a sandbox and is refused.
//   2. A second refusal on the data: a database that serves real people — more accounts than a
//      sandbox or demo database ever holds, or any organization billed through a payment provider.
//
// Both are overridden only by BOTH ALETHIA_ALLOW_DEMO_SEED=1 and --force.
//
// The demo's own receipts are signed with ALETHIA_RECEIPT_SIGNING_KEY (lib/seed/receipt-sign.ts),
// the variable the console vouches for as the platform key. A sandbox or demo environment must never
// hold the production signing key, or invented receipts would verify as signed by Alethia. Nothing
// in this repository can enforce that, because it cannot know the production key's id: it is an
// operating rule for whoever provisions an environment's secrets.

import { and, count, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { organization, organizationBilling, user } from "@/lib/db/schema";

/** The override both refusals name. */
export const SEED_TARGET_OVERRIDE = "ALETHIA_ALLOW_DEMO_SEED=1 together with --force";

/**
 * Why the seed must not write to the database at `url` without the override, or null when the
 * target is known to be a local or sandbox database: its host is the loopback interface.
 */
export function seedTargetHostRefusal(url: string, override: boolean): string | null {
	if (override) return null;
	let host: string;
	try {
		host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
	} catch {
		return `Refusing: the database URL could not be read, so the target is not known to be a sandbox. Set ${SEED_TARGET_OVERRIDE} to seed it anyway.`;
	}
	if (host === "localhost" || host === "::1" || /^127\./.test(host)) return null;
	return `Refusing: the database host "${host}" is not known to be a local or sandbox database (the seed writes only to one on localhost). Set ${SEED_TARGET_OVERRIDE} to seed it anyway.`;
}

/** More accounts than any sandbox or demo database holds; a database past it is treated as real. */
export const SEED_TARGET_MAX_USERS = 100;

/** What the seed reads about its target database. */
export interface SeedTargetStats {
	/** Accounts in the database. */
	users: number;
	/** Organizations, not demo-marked, billed through a payment provider. */
	billedOrganizations: number;
}

/** Reads {@link SeedTargetStats} from the target database (read-only). */
export async function readSeedTargetStats(db: Db): Promise<SeedTargetStats> {
	const [users] = await db.select({ n: count() }).from(user);
	const [billed] = await db
		.select({ n: count() })
		.from(organizationBilling)
		.innerJoin(organization, sql`${organization.id} = ${organizationBilling.organizationId}`)
		.where(
			and(
				or(
					isNotNull(organizationBilling.stripeSubscriptionId),
					isNotNull(organizationBilling.paddleSubscriptionId),
					isNotNull(organizationBilling.stripeCustomerId),
					isNotNull(organizationBilling.paddleCustomerId),
				),
				sql`coalesce(${organization.metadata}, '') not like '%"demo":true%'`,
			),
		);
	return { users: users?.n ?? 0, billedOrganizations: billed?.n ?? 0 };
}

/**
 * Why the seed must not write to a database with `stats`, or null when it may. `override` is true only
 * when the operator passed BOTH ALETHIA_ALLOW_DEMO_SEED=1 and --force.
 */
export function seedTargetRefusal(stats: SeedTargetStats, override: boolean): string | null {
	if (override) return null;
	if (stats.billedOrganizations > 0) {
		return `Refusing: this database has ${stats.billedOrganizations} organization(s) billed through a payment provider, so it serves real people. Seed a sandbox or demo database instead, or set ${SEED_TARGET_OVERRIDE}.`;
	}
	if (stats.users > SEED_TARGET_MAX_USERS) {
		return `Refusing: this database has ${stats.users} accounts, more than a sandbox or demo database holds (${SEED_TARGET_MAX_USERS}). Seed a sandbox or demo database instead, or set ${SEED_TARGET_OVERRIDE}.`;
	}
	return null;
}

/**
 * Whether the owner's personal organization row still carries an earlier demo seed under `slug`
 * (community builds seeded the demo into the owner's personal scope). In a multi-tenant build that
 * row holds the slug the demo organization needs, and the seed never deletes or rewrites anything in
 * a personal scope, so it refuses and names a different slug instead.
 */
export function personalScopeHoldsDemo(row: { slug: string | null; metadata: string | null } | undefined, slug: string): boolean {
	if (!row || row.slug !== slug || !row.metadata) return false;
	try {
		const meta: unknown = JSON.parse(row.metadata);
		return typeof meta === "object" && meta !== null && Reflect.get(meta, "seeder") === "seed-demo";
	} catch {
		return false;
	}
}

/** What the seed knows about the organization it is about to write to. */
export interface SeedOrgState {
	/** The organization is its owner's personal scope (its id is the owner's user id). */
	personal: boolean;
	/** The organization row exists. */
	exists: boolean;
	/** The row carries the demo marker (`metadata.demo === true`). */
	demoMarked: boolean;
	/** It holds projects, cloud accounts or jobs. */
	holdsData: boolean;
}

/**
 * Why the seed must not write to (or, with `reset`, tear down) an organization, or null when it may.
 * A personal scope is written only when it is demo-marked or holds nothing yet, and torn down only
 * when demo-marked; `force` does not lift either, because a personal scope is a person's own. Any
 * other organization that holds data and is not demo-marked needs `force`.
 */
export function seedOrgRefusal(org: SeedOrgState, opts: { reset: boolean; force: boolean }): string | null {
	if (!org.exists || org.demoMarked) return null;
	if (org.personal) {
		if (opts.reset) return "Refusing: --reset would tear down a personal scope that is not demo-marked. Seed under a throwaway account (--email) instead.";
		if (org.holdsData) return "Refusing: this personal scope already holds projects, cloud accounts or jobs and is not demo-marked. Seed under a throwaway account (--email) instead.";
		return null;
	}
	if (org.holdsData && !opts.force) return "Refusing: this organization already holds data and is not demo-marked. Use a throwaway account, --fresh, or --force.";
	return null;
}
