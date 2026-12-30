// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Demo-data seeder. Populates ONE demo-marked org with rich, self-consistent
// data (keyless connectors, designed projects/canvas, PLAN/DEPLOY jobs carrying
// real verify reports + signed receipts, evidence, day-2 posture, and a runner
// fleet) so the team can give enterprise demos quickly AND so the marketing
// video / section screenshots capture a populated real console.
//
// It writes DB rows the real UI renders — no demo-mode branch in the app. Data
// is fictional and clearly demo-marked; nothing here provisions real infra.
//
// Usage (run from repo root or apps/console):
//   pnpm -C apps/console run seed:demo                     # stable "demo-acme" org (idempotent refresh)
//   pnpm -C apps/console run seed:demo --slug demo-globex   # a differently-named demo org
//   pnpm -C apps/console run seed:demo --email you@dev.test # make an existing user the demo org's owner
//   pnpm -C apps/console run seed:demo --fresh              # a new demo-<rand> org
//   pnpm -C apps/console run seed:demo --reset              # tear the demo org down, then reseed
//
// Safety: refuses to run in a production process unless ALETHIA_ALLOW_DEMO_SEED=1; writes only to a
// database known to be local or sandbox (on localhost), and refuses one that serves real people
// (lib/seed/guards.ts), unless BOTH that and --force are given; never touches another org that holds
// data and isn't demo-marked (unless --force); writes to a personal scope only when it is demo-marked or
// still empty, tears one down only when demo-marked, and never deletes a personal organization row. The demo receipts are signed with ALETHIA_RECEIPT_SIGNING_KEY: a sandbox or demo
// environment must never hold the production signing key (an operating rule; nothing here can check it).

import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveServerOnlyOutsideNext } from "./lib/server-only";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT_ENV = join(here, "../../../.env");

/** Loads root .env into process.env without overriding already-set values. */
function loadRootEnv(): void {
	if (!existsSync(ROOT_ENV)) return;
	for (const raw of readFileSync(ROOT_ENV, "utf8").split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		if (process.env[key] !== undefined) continue;
		let val = line.slice(eq + 1).trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
		process.env[key] = val;
	}
}

function flag(name: string): boolean {
	return process.argv.includes(`--${name}`);
}
function opt(name: string, fallback: string): string {
	const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
	if (hit) return hit.slice(name.length + 3);
	const idx = process.argv.indexOf(`--${name}`);
	if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith("--")) return process.argv[idx + 1];
	return fallback;
}

async function main(): Promise<void> {
	loadRootEnv();

	// --- Safety layer 1: env gate ---
	if (!process.env.ALETHIA_DATABASE_URL) {
		throw new Error("ALETHIA_DATABASE_URL is not set (source root .env or export it).");
	}
	const isProd = process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
	if (isProd && process.env.ALETHIA_ALLOW_DEMO_SEED !== "1") {
		throw new Error("Refusing to seed in a production environment. Set ALETHIA_ALLOW_DEMO_SEED=1 to override.");
	}

	// The member grants reach the authz tuple sync, which reads billing — modules that `import
	// "server-only"`. Resolve it before the dynamic imports below (scripts/lib/server-only.ts says why).
	resolveServerOnlyOutsideNext("seed-demo");

	// Imports AFTER env is loaded (getServiceDb reads config lazily on first use).
	const { getServiceDb } = await import("@/lib/db");
	const { cloudIdentities, jobs, organization, projects } = await import("@/lib/db/schema");
	const { seedAuthz } = await import("@/lib/authz/seed");
	const { eq } = await import("drizzle-orm");
	const b = await import("@/lib/seed/builders");
	const { DEMO } = await import("@/lib/seed/catalog");
	const { seedApprovals } = await import("@/lib/seed/approvals");
	const { seedAlerts } = await import("@/lib/seed/alerts");
	const { seedFirstRunOrg, seedMemberGrants, seedStageOrgs, teardownFirstRunOrg, teardownStageOrgs } = await import(
		"@/lib/seed/first-run-org"
	);
	const { seedActivity } = await import("@/lib/seed/activity");
	const { seedCreateProject, teardownCreateProject } = await import("@/lib/seed/create-project");
	const { editionState } = await import("@/lib/enterprise");
	const { personalScopeHoldsDemo, readSeedTargetStats, seedOrgRefusal, seedTargetHostRefusal, seedTargetRefusal } = await import("@/lib/seed/guards");
	const { getDatabaseConfig } = await import("@/lib/config/database");

	const slug = flag("fresh") ? `demo-${randomUUID().slice(0, 8)}` : opt("slug", "demo-acme");
	const ownerEmail = opt("email", DEMO.ownerEmail);
	const force = flag("force");
	const reset = flag("reset");

	const db = getServiceDb();
	const id = b.makeIds(slug);
	const now = new Date();

	// --- Safety layer 1b: the database itself ---
	// Layer 1 reads where the script runs; this reads what it is about to write to, before any write.
	const override = force && process.env.ALETHIA_ALLOW_DEMO_SEED === "1";
	const hostRefusal = seedTargetHostRefusal(getDatabaseConfig().serviceUrl, override);
	if (hostRefusal) throw new Error(hostRefusal);
	const refusal = seedTargetRefusal(await readSeedTargetStats(db), override);
	if (refusal) throw new Error(refusal);

	const ownerId = await b.resolveOwner(db, ownerEmail, id);
	// An organization whose id is its owner's own IS that person's personal scope (lib/auth/scope.ts:
	// `orgId === userId`), and Settings › General says so. A community build has only that scope, so the
	// demo lives there; a multi-tenant build gets a real organization, as a customer's would be.
	const multiTenant = editionState().kind === "enterprise";
	const orgId = multiTenant ? id("org:demo") : ownerId;

	// --- Safety layer 2 + 3: demo marker + real-data guard ---
	const orgRows = await db.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, orgId)).limit(1);
	const existingProjects = await db.select({ id: projects.id }).from(projects).where(eq(projects.org_id, orgId));
	const existingAccounts = await db.select({ id: cloudIdentities.id }).from(cloudIdentities).where(eq(cloudIdentities.org_id, orgId)).limit(1);
	const existingJobs = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.org_id, orgId)).limit(1);
	let isDemo = false;
	if (orgRows[0]?.metadata) {
		try {
			isDemo = JSON.parse(orgRows[0].metadata)?.demo === true;
		} catch {
			isDemo = false;
		}
	}
	const orgRefusal = seedOrgRefusal(
		{
			personal: orgId === ownerId,
			exists: orgRows.length > 0,
			demoMarked: isDemo,
			holdsData: existingProjects.length + existingAccounts.length + existingJobs.length > 0,
		},
		{ reset, force },
	);
	if (orgRefusal) throw new Error(`${orgRefusal} (org ${orgId})`);
	// An earlier community-build seed put the demo in the owner's personal scope under this slug. In a
	// multi-tenant build the seed writes nothing to a personal scope, and the demo organization needs
	// the slug, so it stops and asks for another one.
	if (multiTenant) {
		const personal = await db.select({ slug: organization.slug, metadata: organization.metadata }).from(organization).where(eq(organization.id, ownerId)).limit(1);
		if (personalScopeHoldsDemo(personal[0], slug)) {
			throw new Error(
				`Refusing: ${ownerEmail}'s personal scope holds an earlier demo under the slug "${slug}", and the seed does not change a personal scope. Seed under another slug (--slug demo-<name> or --fresh), or re-create this database.`,
			);
		}
	}

	if ((isDemo && existingProjects.length > 0) || reset) {
		console.log(`↺ Refreshing demo org (${slug}) — tearing down prior demo data…`);
		await teardownFirstRunOrg(db, { id, slug, ownerId });
		await teardownStageOrgs(db, { slug });
		await teardownCreateProject(db, orgId);
		await b.teardownOrg(db, orgId, id, slug);
		if (reset && flag("reset-only")) {
			console.log("✓ Reset complete (--reset-only).");
			process.exit(0);
		}
	}

	const ctx = { db, ownerId, orgId, ownerEmail, slug, id, now };

	console.log(`▸ Seeding demo org "${DEMO.orgName}" (slug ${slug}, owner ${ownerEmail})`);
	await b.seedOrgAndPeople(ctx);
	await seedAuthz();
	// After the model is loaded: the people's roles, and the empty org the Clusters first run shows.
	await seedMemberGrants(ctx);
	await seedFirstRunOrg(ctx);
	await seedStageOrgs(ctx);
	const connectors = await b.seedConnectors(ctx);
	const seeded = await b.seedProjects(ctx, connectors);
	await b.seedFleet(ctx); // runners must exist before jobs reference them
	await b.seedJobsAndEvidence(ctx, seeded, connectors);
	// After the deploys: a waiting request's plan must be newer than every run on its environment.
	await seedApprovals(ctx, seeded, connectors);
	await seedAlerts(ctx, seeded);
	await seedActivity(ctx, seeded);
	// The Create project states: the GitHub installation, its repositories and three scans.
	const scans = await seedCreateProject(ctx, connectors.aws);

	const envCount = seeded.reduce((s, p) => s + p.envs.length, 0);
	console.log("✓ Demo seed complete.");
	console.log(`  org id         ${orgId}`);
	console.log(`  projects       ${seeded.length}  ·  environments ${envCount}`);
	console.log(`  connectors     ${Object.keys(connectors).join(", ")}`);
	console.log(`  empty org      ${slug}-first-run (switch to it for the first-run screens)`);
	console.log(`  later stages   ${slug}-first-run-cloud (no project) · ${slug}-first-run-project (never previewed)`);
	console.log(`  create scans   /${slug}/~/new?scan=${scans.done} (finished) · ?scan=${scans.running} (running) · ?scan=${scans.stopped} (stopped)`);
	if (scans.placeholderApp) console.log("  github app     none configured: registered a placeholder so the repository picker lists the seeded repos");
	console.log(`  login          sign in with ${ownerEmail} (dev: OTP prints to the console log)`);
	console.log(`  refresh        pnpm -C apps/console run seed:demo --slug ${slug}`);
	console.log(`  teardown       pnpm -C apps/console run seed:demo --slug ${slug} --reset --reset-only`);
	process.exit(0);
}

main().catch((err) => {
	console.error("✗ seed-demo failed:", err instanceof Error ? err.message : err);
	process.exit(1);
});
