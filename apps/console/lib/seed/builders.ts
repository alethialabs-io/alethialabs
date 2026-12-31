// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq, inArray, ne } from "drizzle-orm";
import { LEGAL_DOCUMENTS } from "@repo/legal/documents";
import { signedJob } from "@/lib/db/signed-job";
import { DEFAULT_IAC_VERSION } from "@/lib/compat/iac-engine";
import type { Db } from "@/lib/db";
import {
	auditLog,
	cloudIdentities,
	environmentCost,
	environmentDrift,
	environmentSecurity,
	fleetActions,
	fleetPools,
	jobLogs,
	jobs,
	legalAcceptance,
	member,
	organization,
	organizationBilling,
	profiles,
	projectAddons,
	projectCaches,
	projectCluster,
	projectContainerRegistries,
	projectDatabases,
	projectDns,
	projectEnvironments,
	projectIacSources,
	projectNetwork,
	projectRepositories,
	projectStorageBuckets,
	projects,
	resourceHierarchy,
	runnerReleases,
	runnerUsageSessions,
	runners,
	team,
	teamMember,
	user,
} from "@/lib/db/schema";
import type { CostResourceLine, ExecutionMetadata } from "@/types/jsonb.types";
import {
	CONNECTORS,
	type ConnectorSpec,
	DEMO,
	PROJECTS,
	type CloudProvider,
	type EnvSpec,
	type ProjectSpec,
	deployLog,
	planLog,
	planSha,
	stoppedLog,
} from "./catalog";
import { envEvidenceRows } from "./evidence";
import { teardownAlerts } from "./alerts";
import { teardownApprovals } from "./approvals";
import { makeIds } from "./ids";

export interface SeedCtx {
	db: Db;
	ownerId: string;
	/** The demo org: the owner's personal scope in a community build, its own organization otherwise (scripts/seed-demo.ts). */
	orgId: string;
	ownerEmail: string;
	slug: string;
	id: (name: string) => string;
	now: Date;
}

/** Fixed deterministic ids for the global (org-less) fleet rows this seed owns. */
export function fleetIds(id: (name: string) => string) {
	return {
		releases: [id("release:v1.9.0"), id("release:v1.8.4")],
		runners: [id("runner:eu-1"), id("runner:eu-2"), id("runner:us-1"), id("runner:hetzner-1")],
		pools: [id("pool:aws"), id("pool:hetzner")],
		actions: [id("action:1"), id("action:2")],
	};
}

/** Resolves the demo owner: reuse an existing user by email, else create one. */
export async function resolveOwner(db: Db, email: string, id: (name: string) => string): Promise<string> {
	const existing = await db.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
	const ownerId = existing.length > 0 ? existing[0].id : id("user:owner");
	if (existing.length === 0) {
		await db
			.insert(user)
			.values({ id: ownerId, name: DEMO.ownerName, email, emailVerified: true, onboardingCompletedAt: new Date() })
			.onConflictDoNothing();
	}
	await acceptDemoOwnerTerms(db, ownerId);
	return ownerId;
}

/**
 * Records the demo owner's acceptance of every acceptance-required document (#2372).
 *
 * The seeded persona is an ESTABLISHED customer, not a first-time signup — and every route under
 * (private) redirects to the clickwrap until the current Terms are accepted. Without this the demo
 * and the capture run both open on a legal gate instead of the product, and the screenshot job
 * would film it.
 *
 * Re-runnable: acceptance is unique per (user, document, version) by construction here, so a second
 * seed adds nothing. A NEW document version does add a row, which is correct — the persona accepts
 * whatever is current, exactly as a real user would have to.
 */
async function acceptDemoOwnerTerms(db: Db, ownerId: string): Promise<void> {
	for (const doc of LEGAL_DOCUMENTS.filter((d) => d.acceptanceRequired)) {
		const already = await db
			.select({ id: legalAcceptance.id })
			.from(legalAcceptance)
			.where(
				and(
					eq(legalAcceptance.userId, ownerId),
					eq(legalAcceptance.documentId, doc.id),
					eq(legalAcceptance.documentVersion, doc.version),
				),
			)
			.limit(1);
		if (already.length > 0) continue;
		await db.insert(legalAcceptance).values({
			userId: ownerId,
			documentId: doc.id,
			documentVersion: doc.version,
			documentHash: doc.contentHash,
			locale: "en",
			context: "signup",
			// Seeded, and says so: an `ip` of null with a `surface` of signup is what a real
			// acceptance from a stripped proxy looks like, and this record must not be mistaken for
			// one. The demo database is not evidence of anything.
			evidence: {
				ip: null,
				userAgent: "alethia-seed",
				clientTimestamp: null,
				surface: "signup",
			},
		});
	}
}

/** Org row (id unified with owner id), members, teams, enterprise billing. */
export async function seedOrgAndPeople(ctx: SeedCtx): Promise<void> {
	const { db, ownerId, orgId, id, now } = ctx;

	await db
		.insert(organization)
		.values({
			id: orgId,
			name: DEMO.orgName,
			slug: ctx.slug,
			metadata: JSON.stringify({ demo: true, seededAt: now.toISOString(), seeder: "seed-demo" }),
		})
		.onConflictDoUpdate({
			target: organization.id,
			set: { name: DEMO.orgName, slug: ctx.slug, metadata: JSON.stringify({ demo: true, seededAt: now.toISOString(), seeder: "seed-demo" }) },
		});

	// Owner membership.
	await db
		.insert(member)
		.values({ id: id("member:owner"), organizationId: orgId, userId: ownerId, role: "owner", status: "active" })
		.onConflictDoNothing();
	// Every seeded person needs a `profiles` row, not only a `user` row. In the product the better-auth
	// user hook writes it (`upsertProfile`, lib/auth); this seed inserts people directly, so the hook
	// never fires. Without it, anything keyed to the profile fails its foreign key — creating a service
	// token from the console as the demo owner hit `cli_service_tokens_created_by_profiles_id_fk`.
	// The owner's name is read from their user row, so a caller seeding someone other than the demo
	// owner (scripts/seed-cli-demo-token.mts) records that person's own name.
	const [ownerUser] = await db.select({ name: user.name }).from(user).where(eq(user.id, ownerId)).limit(1);
	await db
		.insert(profiles)
		.values({ id: ownerId, email: ctx.ownerEmail, full_name: ownerUser?.name ?? null })
		.onConflictDoNothing();

	// Additional members (each needs a user row).
	for (const m of DEMO.members) {
		const uid = id(`user:${m.email}`);
		await db
			.insert(user)
			.values({ id: uid, name: m.name, email: m.email, emailVerified: true })
			.onConflictDoNothing();
		await db
			.insert(member)
			.values({ id: id(`member:${m.email}`), organizationId: orgId, userId: uid, role: m.role, status: "active" })
			.onConflictDoNothing();
		await db.insert(profiles).values({ id: uid, email: m.email, full_name: m.name }).onConflictDoNothing();
	}

	// Teams.
	for (const t of DEMO.teams) {
		await db.insert(team).values({ id: id(`team:${t}`), name: t, organizationId: orgId }).onConflictDoNothing();
		await db.insert(teamMember).values({ id: id(`team-member:${t}:owner`), teamId: id(`team:${t}`), userId: ownerId }).onConflictDoNothing();
	}

	// Enterprise, GRANTED with no contract (org-settings design 2026-12-31, billing Δ1): an off-provider
	// grant is `active` with no provider subscription (`planStanding` puts it in force), and an
	// open-ended one has no period — a period end on a grant is the day it LAPSES
	// (`isManualGrantExpired`). The seed used to write a year-long period, which the billing page read
	// as a renewing subscription with "Renews <date>" and a Cancel plan button with nothing behind it.
	await db
		.insert(organizationBilling)
		.values({ organizationId: orgId, plan: "enterprise", status: "active", seats: 12, currentPeriodStart: null, currentPeriodEnd: null })
		.onConflictDoUpdate({ target: organizationBilling.organizationId, set: { plan: "enterprise", status: "active", seats: 12, currentPeriodStart: null, currentPeriodEnd: null } });
}

/** The error AWS returns when the assumed role lacks `action`, as the dry-run check records it. */
function providerRefusal(accountId: string | null, action: string | undefined): string {
	const account = accountId ?? "111122223333";
	return `User: arn:aws:sts::${account}:assumed-role/alethia-provisioner/alethia-preflight is not authorized to perform: ${action ?? "eks:CreateCluster"} on resource: * because no identity-based policy allows the ${action ?? "eks:CreateCluster"} action`;
}

/** The provider's own words for a seeded account Alethia cannot sign in to (GCP's token exchange refusal). */
function signInRefusal(c: ConnectorSpec): string {
	const number = c.credentials.project_number ?? "774105220977";
	return `Permission 'iam.serviceAccounts.getAccessToken' denied on resource (or it may not exist). The workload identity pool provider in project ${number} does not trust this subject.`;
}

/** Keyless cloud connectors; returns provider → cloud_identity id. */
export async function seedConnectors(ctx: SeedCtx): Promise<Record<CloudProvider, string>> {
	const { db, ownerId, orgId, id, now } = ctx;
	// The demo's credentials are not real, so the health sweeps would re-probe them and mark every
	// account failed within minutes. On a sandbox env the sweeps leave a demo-marked organization's
	// accounts alone (lib/cloud-providers/demo-sweep.ts), so the seed records honest, past test times:
	// the healthy accounts were verified two hours ago, the failing ones were checked a few minutes
	// ago. One account shows each verification state the Manage dialog draws: verified (every healthy
	// account), failing after it last passed three days ago (the degraded AWS staging account), and
	// failing with no check ever passed (the GCP sandbox). Re-seeding resets the health, so an env
	// seeded earlier is repaired.
	const verifiedAt = new Date(now.getTime() - 2 * 3_600_000);
	const syncedAt = new Date(now.getTime() - 20 * 60_000);
	const checkedAt = new Date(now.getTime() - 4 * 60_000);
	const lastPassedAt = new Date(now.getTime() - 3 * 86_400_000);
	// @ts-expect-error filled completely in the loop below; keeps the finite Record<CloudProvider,string> key type (which Record<string,string> would lose)
	const map: Record<CloudProvider, string> = {};
	for (const c of CONNECTORS) {
		const missing = c.missingPermissions ?? [];
		const degraded = missing.length > 0;
		const failed = c.signInFails === true;
		const failing = degraded || failed;
		const cid = id(failing ? `connector:${c.provider}:failing` : `connector:${c.provider}`);
		if (!failing) map[c.provider] = cid;
		// The degraded account authenticates but lacks provisioning permissions (with the permissions
		// the Manage dialog lists and the provider's own refusal as its error); the failed one cannot
		// sign in at all.
		const health = {
			is_verified: !failed,
			status: failed ? ("failed" as const) : degraded ? ("degraded" as const) : ("connected" as const),
			last_error: failed ? signInRefusal(c) : degraded ? providerRefusal(c.verifiedAccountId, missing[0]) : null,
			missing_permissions: missing,
			last_tested_at: failing ? checkedAt : verifiedAt,
			last_passed_at: failed ? null : degraded ? lastPassedAt : verifiedAt,
			inventory_synced_at: failed ? null : syncedAt,
		};
		await db
			.insert(cloudIdentities)
			.values({
				id: cid,
				user_id: ownerId,
				org_id: orgId,
				scope: "org",
				provider: c.provider,
				name: c.name,
				credentials: c.credentials,
				cached_resources: c.cachedResources ?? undefined,
				cached_at: c.cachedResources ? now : undefined,
				verified_account_id: c.verifiedAccountId ?? undefined,
				...health,
			})
			.onConflictDoUpdate({
				target: cloudIdentities.id,
				set: { name: c.name, credentials: c.credentials, verified_account_id: c.verifiedAccountId, ...health },
			});
	}
	return map;
}

/**
 * Projects, environments, the ReBAC edge, and the full component graph. With `designedOnly`, every
 * environment is a draft that never deployed — no components, so no clusters — which is the
 * "project designed, never previewed" first-run stage.
 */
export async function seedProjects(
	ctx: SeedCtx,
	connectors: Record<CloudProvider, string>,
	opts: { designedOnly?: boolean } = {},
): Promise<{ project: ProjectSpec; projectId: string; envs: { env: EnvSpec; envId: string }[] }[]> {
	const { db, ownerId, orgId, now } = ctx;
	const out: { project: ProjectSpec; projectId: string; envs: { env: EnvSpec; envId: string }[] }[] = [];

	for (const p of PROJECTS) {
		const pid = ctx.id(`project:${p.key}`);
		const connectorId = connectors[p.provider];
		const prodCost = p.environments.find((e) => e.stage === "production")?.monthlyCost ?? p.environments[0].monthlyCost;

		await db
			.insert(projects)
			.values({
				id: pid,
				user_id: ownerId,
				org_id: orgId,
				cloud_identity_id: connectorId,
				project_name: p.name,
				slug: p.key,
				region: p.region,
				iac_version: DEFAULT_IAC_VERSION,
				estimated_monthly_cost: prodCost,
			})
			.onConflictDoNothing();

		await db
			.insert(resourceHierarchy)
			.values({ child_type: "project", child_id: pid, parent_type: "org", parent_id: orgId })
			.onConflictDoNothing();

		await db.insert(auditLog).values({ project_id: pid, user_id: ownerId, action: "CREATED", changes: { project_name: p.name } }).onConflictDoNothing();

		const envs: { env: EnvSpec; envId: string }[] = [];
		for (const env of p.environments) {
			const envId = ctx.id(`project:${p.key}/env/${env.stage}`);
			const factor = env.monthlyCost / prodCost;
			// An environment created and never deployed has no infrastructure: no components, no deploy time.
			const deployed = !opts.designedOnly && env.evidence.appliedHoursAgo !== null;
			await db
				.insert(projectEnvironments)
				.values({
					id: envId,
					project_id: pid,
					user_id: ownerId,
					org_id: orgId,
					name: env.stage,
					stage: env.stage,
					status: deployed ? "ACTIVE" : "DRAFT",
					is_default: env.isDefault,
					region: p.region,
					lifecycle: "persistent",
					auto_heal: env.stage === "production",
					deployed_config_hash: deployed ? planSha(`${p.key}/${env.stage}`).slice(0, 16) : undefined,
					last_deployed_at: deployed && env.evidence.appliedHoursAgo !== null ? new Date(now.getTime() - env.evidence.appliedHoursAgo * 3600 * 1000) : undefined,
				})
				.onConflictDoNothing();
			if (deployed) await seedComponents(ctx, p, pid, envId, factor);
			envs.push({ env, envId });
		}
		out.push({ project: p, projectId: pid, envs });
	}
	return out;
}

/** Inserts the per-environment component graph (mirrors writeComponents mapping). */
async function seedComponents(ctx: SeedCtx, p: ProjectSpec, projectId: string, environmentId: string, factor: number): Promise<void> {
	const { db } = ctx;
	const c = p.components;
	const base = { project_id: projectId, environment_id: environmentId, region: p.region, status: "ACTIVE" as const };
	const scale = (n: number) => Math.round(n * factor);

	const otherCosts =
		c.databases.reduce((s, d) => s + scale(d.cost), 0) +
		c.caches.reduce((s, x) => s + scale(x.cost), 0) +
		c.buckets.reduce((s, b) => s + scale(b.cost), 0);
	const clusterCost = Math.max(60, scale(p.environments.find((e) => e.monthlyCost)?.monthlyCost ?? 0) - otherCosts);

	await db.insert(projectNetwork).values({ ...base, provision_network: true, cidr_block: c.network.cidr_block, single_nat_gateway: c.network.single_nat_gateway, estimated_monthly_cost: scale(32) }).onConflictDoNothing();

	await db
		.insert(projectCluster)
		.values({
			...base,
			cluster_version: c.cluster.version,
			instance_types: c.cluster.instance_types,
			node_min_size: c.cluster.node_min,
			node_desired_size: c.cluster.node_desired,
			node_max_size: c.cluster.node_max,
			node_disk_size_gb: 80,
			cluster_name: c.cluster.name,
			cluster_endpoint: c.cluster.endpoint,
			argocd_url: c.cluster.argocd_url,
			estimated_monthly_cost: clusterCost,
		})
		.onConflictDoNothing();

	if (c.dns) {
		await db.insert(projectDns).values({ ...base, enabled: c.dns.enabled, provider: c.dns.provider, domain_name: c.dns.domain_name, managed_certificate: true, estimated_monthly_cost: 1 }).onConflictDoNothing();
	}
	await db.insert(projectRepositories).values({ project_id: projectId, environment_id: environmentId, apps_destination_repo: `github.com/acme/${p.key}-gitops` }).onConflictDoNothing();

	for (const d of c.databases) {
		await db.insert(projectDatabases).values({ ...base, name: d.name, engine_family: d.engine_family, engine: d.engine, endpoint: d.endpoint, estimated_monthly_cost: scale(d.cost) }).onConflictDoNothing();
	}
	for (const x of c.caches) {
		await db.insert(projectCaches).values({ ...base, name: x.name, engine: x.engine, endpoint: x.endpoint, estimated_monthly_cost: scale(x.cost) }).onConflictDoNothing();
	}
	for (const b of c.buckets) {
		await db.insert(projectStorageBuckets).values({ ...base, name: b.name, versioning: true, encryption_enabled: true, estimated_monthly_cost: scale(b.cost) }).onConflictDoNothing();
	}
	for (const r of c.registries) {
		await db.insert(projectContainerRegistries).values({ ...base, name: r.name, repository_url: r.repository_url }).onConflictDoNothing();
	}
	for (const a of c.addons) {
		await db
			.insert(projectAddons)
			.values({ project_id: projectId, environment_id: environmentId, addon_id: a.addon_id, source: "catalog", enabled: true, mode: "managed", version: a.version, namespace: a.namespace, health: "Healthy", sync_status: "Synced", scan_status: "done", last_synced_at: ctx.now, status: "ACTIVE" })
			.onConflictDoNothing();
	}
	if (c.iac) {
		await db
			.insert(projectIacSources)
			.values({ project_id: projectId, environment_id: environmentId, name: c.iac.name, repo_url: c.iac.repo_url, path: c.iac.path, commit_sha: c.iac.commit_sha, deployed_commit_sha: c.iac.commit_sha, enabled: true, scan_status: "done", scanned_at: ctx.now, status: "ACTIVE" })
			.onConflictDoNothing();
	}
}

/** Jobs (+ logs), evidence (plans, deploys, receipts, drift checks), security, cost: lib/seed/evidence.ts. */
export async function seedJobsAndEvidence(
	ctx: SeedCtx,
	seeded: { project: ProjectSpec; projectId: string; envs: { env: EnvSpec; envId: string }[] }[],
	connectors: Record<CloudProvider, string>,
): Promise<void> {
	const { db, ownerId, orgId, now } = ctx;
	const minsAgo = (m: number) => new Date(now.getTime() - m * 60 * 1000);
	const userOf = (email: string | undefined) => (email ? ctx.id(`user:${email}`) : ownerId);
	const managedRunner = ctx.id("runner:eu-1");
	const selfRunner = ctx.id("runner:hetzner-1");

	for (const { project: p, projectId, envs } of seeded) {
		const provider = p.provider;
		for (const { env, envId } of envs) {
			const rows = envEvidenceRows({ project: p, env, now, id: ctx.id, userOf, ownerId });
			const snapshot = { provider, region: p.region, environment_stage: env.stage, environment_id: envId, cluster: { cluster_name: p.components.cluster.name, cluster_version: p.components.cluster.version } };
			const base = { org_id: orgId, project_id: projectId, environment_id: envId, cloud_identity_id: connectors[provider], provider, config_snapshot: snapshot };
			/** The timing columns of a job that ran from `start` to `done` minutes ago, on `runner`. */
			const ran = (start: number, done: number, runner: string) => ({
				runner_id: runner,
				assigned_runner_id: runner,
				created_at: minsAgo(start),
				claimed_at: minsAgo(start),
				started_at: minsAgo(start),
				completed_at: minsAgo(done),
			});

			for (const e of rows.earlier) {
				await db.insert(jobs).values(signedJob({ ...base, id: e.planId, user_id: e.by, job_type: "PLAN", status: "SUCCESS", plan_sha256: e.sha, ...ran(e.minutesAgo + 14, e.minutesAgo + 12, managedRunner), execution_metadata: e.planMeta })).onConflictDoNothing();
				await db.insert(jobs).values(signedJob({ ...base, id: e.deployId, user_id: e.by, job_type: "DEPLOY", status: "SUCCESS", plan_job_id: e.planId, plan_sha256: e.sha, ...ran(e.minutesAgo + 8, e.minutesAgo, managedRunner), execution_metadata: e.deployMeta })).onConflictDoNothing();
			}

			if (rows.plan && rows.deploy) {
				const runner = rows.deploy.runner === "self" ? selfRunner : managedRunner;
				const addCount = rows.plan.meta.plan_result ? planCountsOf(rows.plan.meta.plan_result) : 0;
				// PLAN (SUCCESS): the plan, its verdict, its cost.
				await db
					.insert(jobs)
					.values(signedJob({ ...base, id: rows.plan.id, user_id: rows.plan.by, job_type: "PLAN", status: "SUCCESS", plan_sha256: rows.plan.sha, ...ran(rows.plan.minutesAgo, rows.plan.done, runner), execution_metadata: rows.plan.meta }))
					.onConflictDoNothing();
				await insertLogs(db, rows.plan.id, planLog(p, addCount, minsAgo(rows.plan.minutesAgo)));

				// DEPLOY (SUCCESS): the apply in force, with its receipt, cluster, gitops and security facts.
				await db
					.insert(jobs)
					.values(
						signedJob({
							...base,
							id: rows.deploy.id,
							user_id: rows.deploy.by,
							job_type: "DEPLOY",
							status: "SUCCESS",
							plan_job_id: rows.plan.id,
							plan_sha256: rows.deploy.sha,
							verify_override: rows.deploy.override ?? undefined,
							...ran(rows.deploy.minutesAgo, rows.deploy.done, runner),
							execution_metadata: {
								...rows.deploy.meta,
								cluster_name: p.components.cluster.name,
								cluster_endpoint: p.components.cluster.endpoint,
								cluster_ready: true,
								argocd_url: p.components.cluster.argocd_url,
								security_report: { critical: 0, high: env.stage === "production" ? 0 : 1, medium: 2, low: 5, report_count: 8, scanned: true },
								addon_status: Object.fromEntries(p.components.addons.map((a) => [a.addon_id, { health: "Healthy", sync: "Synced" }])),
								gitops_status: { mode: "gitops", apps_repo: `github.com/acme/${p.key}-gitops`, argocd_app: p.key, revision: planSha(`${p.key}/${env.stage}`).slice(0, 7), app_health: { health: "Healthy", sync: "Synced" } },
							} satisfies ExecutionMetadata,
						}),
					)
					.onConflictDoNothing();
				await insertLogs(
					db,
					rows.deploy.id,
					deployLog(p, rows.deploy.runner === "self" ? "demo-runner-hetzner-1" : "demo-runner-eu-1", !env.evidence.unsigned, minsAgo(rows.deploy.minutesAgo)),
				);

				await db
					.insert(environmentSecurity)
					.values({ project_id: projectId, environment_id: envId, critical: 0, high: env.stage === "production" ? 0 : 1, medium: 2, low: 5, report_count: 8, scanned: true, scanned_at: minsAgo(rows.deploy.done) })
					.onConflictDoNothing();
				const resources: CostResourceLine[] = [
					{ address: "module.cluster", resourceType: "kubernetes_cluster", monthlyCost: Math.round(env.monthlyCost * 0.55) },
					...p.components.databases.map((d) => ({ address: `module.database.${d.name}`, resourceType: d.engine, monthlyCost: Math.round(d.cost * (env.monthlyCost / (p.environments[0].monthlyCost || 1))) })),
				];
				await db.insert(environmentCost).values({ project_id: projectId, environment_id: envId, plan_job_id: rows.plan.id, total_monthly: env.monthlyCost, currency: "USD", resources, captured_at: minsAgo(rows.plan.done) }).onConflictDoNothing();
			}

			// A later deploy a check stopped before it changed anything (FAILED, no receipt).
			if (rows.stopped) {
				const s = rows.stopped;
				await db
					.insert(jobs)
					.values(signedJob({ ...base, id: s.id, user_id: s.by, job_type: "DEPLOY", status: "FAILED", plan_sha256: s.sha, error_message: s.error, ...ran(s.minutesAgo, s.minutesAgo - 3, managedRunner), execution_metadata: s.meta }))
					.onConflictDoNothing();
				await insertLogs(db, s.id, stoppedLog(p, s.error, minsAgo(s.minutesAgo)));
			}

			// One drift check per cadence since the apply, and the posture the newest one wrote.
			for (const [i, c] of rows.drift.entries()) {
				const posture = { in_sync: c.inSync, drifted: c.details.length, ...(c.details.length ? { details: c.details } : {}), unmanaged: 0, unmanaged_known: false, scanned_at: minsAgo(c.minutesAgo).toISOString() };
				await db
					.insert(jobs)
					.values(signedJob({ ...base, id: ctx.id(`job:${p.key}/${env.stage}/drift/${i}`), user_id: ownerId, job_type: "DETECT_DRIFT", status: "SUCCESS", config_snapshot: {}, ...ran(c.minutesAgo + 2, c.minutesAgo, managedRunner), execution_metadata: { drift_posture: posture } satisfies ExecutionMetadata }))
					.onConflictDoNothing();
			}
			const last = rows.drift.at(-1);
			if (last) {
				await db
					.insert(environmentDrift)
					.values({ project_id: projectId, environment_id: envId, in_sync: last.inSync, drifted: last.details.length, details: last.details, scanned_at: minsAgo(last.minutesAgo) })
					.onConflictDoNothing();
			}
		}
	}

	// A couple of jobs in-flight/terminal across the org for the Jobs list spectrum.
	const first = seeded[0];
	if (first) {
		await db
			.insert(jobs)
			.values(signedJob({ id: ctx.id("job:queued"), user_id: ownerId, org_id: orgId, project_id: first.projectId, environment_id: first.envs[0].envId, job_type: "PLAN", provider: first.project.provider, status: "QUEUED", config_snapshot: {}, created_at: minsAgo(2) }))
			.onConflictDoNothing();
		await db
			.insert(jobs)
			.values(signedJob({ id: ctx.id("job:processing"), user_id: ownerId, org_id: orgId, project_id: first.projectId, environment_id: first.envs[0].envId, job_type: "AUDIT", provider: first.project.provider, status: "PROCESSING", config_snapshot: {}, created_at: minsAgo(4), claimed_at: minsAgo(4), started_at: minsAgo(4) }))
			.onConflictDoNothing();
	}
}

/** How many resources a stored plan changes (every non-no-op entry), for the plan log's count line. */
function planCountsOf(planResult: Record<string, unknown>): number {
	const changes = Reflect.get(planResult, "resource_changes");
	return Array.isArray(changes) ? changes.length : 0;
}

async function insertLogs(db: Db, jobId: string, lines: string[]): Promise<void> {
	if (lines.length === 0) return;
	// The runner writes its phase markers on the SYSTEM stream (lib/jobs/log-phases.ts); the rest is the tool's output.
	await db
		.insert(jobLogs)
		.values(lines.map((l) => ({ job_id: jobId, log_chunk: l, stream_type: l.startsWith("::phase ") ? ("SYSTEM" as const) : ("STDOUT" as const) })))
		.onConflictDoNothing();
}

/** Runner releases, a mixed runner fleet, warm pools, usage sessions, fleet ledger. */
export async function seedFleet(ctx: SeedCtx): Promise<void> {
	const { db, orgId, now } = ctx;
	const f = fleetIds(ctx.id);

	// Released in version order, so the latest release (newest `released_at`) is the newest version and
	// a runner on 1.8.4 reads as behind 1.9.0, never the other way round.
	const releasedAt = (days: number) => new Date(now.getTime() - days * 86_400_000);
	for (const r of [
		{ id: f.releases[0], version: "1.9.0", release_notes: "Keyless per-job OIDC; faster plan caching.", released_at: releasedAt(6) },
		{ id: f.releases[1], version: "1.8.4", release_notes: "Drift scheduler hardening.", released_at: releasedAt(34) },
	]) {
		await db
			.insert(runnerReleases)
			.values({ ...r, is_breaking: false })
			.onConflictDoUpdate({ target: runnerReleases.id, set: { released_at: r.released_at } });
	}

	const recent = new Date(now.getTime() - 40 * 1000);
	const runnerRows = [
		{ id: f.runners[0], name: "demo-runner-eu-1", operator: "managed" as const, providers: ["aws" as const], location: "fsn1", status: "ONLINE" as const, release: f.releases[0], version: "1.9.0", heartbeat: recent },
		{ id: f.runners[1], name: "demo-runner-eu-2", operator: "managed" as const, providers: ["aws" as const, "gcp" as const], location: "fsn1", status: "ONLINE" as const, release: f.releases[0], version: "1.9.0", heartbeat: recent },
		{ id: f.runners[2], name: "demo-runner-us-1", operator: "managed" as const, providers: ["gcp" as const], location: "ash", status: "DRAINING" as const, release: f.releases[1], version: "1.8.4", heartbeat: new Date(now.getTime() - 5 * 60 * 1000) },
		{ id: f.runners[3], name: "demo-runner-hetzner-1", operator: "self" as const, providers: ["hetzner" as const], location: "nbg1", status: "ONLINE" as const, release: f.releases[0], version: "1.9.0", heartbeat: recent },
	];
	for (const r of runnerRows) {
		await db
			.insert(runners)
			.values({ id: r.id, user_id: r.operator === "self" ? ctx.ownerId : null, org_id: r.operator === "self" ? orgId : null, name: r.name, operator: r.operator, provisioning: r.operator === "self" ? "registered" : undefined, supported_providers: r.providers, token_hash: `demo-${r.id}`, status: r.status, last_heartbeat: r.heartbeat, version: r.version, release_id: r.release, location: r.location })
			.onConflictDoNothing();
	}

	await db.insert(fleetPools).values({ id: f.pools[0], provider: "aws", name: "aws-eu", warm_min: 2, max: 8, enabled: true, locations: ["fsn1"] }).onConflictDoNothing();
	await db.insert(fleetPools).values({ id: f.pools[1], provider: "hetzner", name: "hetzner-nbg", warm_min: 1, max: 4, enabled: true, locations: ["nbg1"] }).onConflictDoNothing();

	await db.insert(runnerUsageSessions).values({ id: ctx.id("usage:1"), runner_id: f.runners[0], operator: "managed", org_id: orgId, started_at: new Date(now.getTime() - 3 * 3600 * 1000), ended_at: new Date(now.getTime() - 2.8 * 3600 * 1000), duration_seconds: 720 }).onConflictDoNothing();
	await db.insert(fleetActions).values({ id: f.actions[0], provider: "aws", action: "create", runner_id: f.runners[0], count: 1, reason: "warm pool below floor" }).onConflictDoNothing();
	await db.insert(fleetActions).values({ id: f.actions[1], provider: "aws", action: "drain", runner_id: f.runners[2], count: 1, reason: "rollout to 1.9.0" }).onConflictDoNothing();
}

/**
 * Deletes all data for a demo-marked org (safety: caller verifies the marker). When the org is a
 * personal scope (its id is a user's), the organization row and that person's own membership stay:
 * a personal scope's contents can be cleared, the scope itself is never deleted.
 */
export async function teardownOrg(db: Db, orgId: string, id: (name: string) => string, slug: string): Promise<void> {
	const personal = (await db.select({ id: user.id }).from(user).where(eq(user.id, orgId)).limit(1)).length > 0;
	const f = fleetIds(id);
	await teardownApprovals(db, orgId, slug);
	await teardownAlerts(db, orgId);
	await db.delete(jobs).where(eq(jobs.org_id, orgId)); // cascades job_logs
	await db.delete(projects).where(eq(projects.org_id, orgId)); // cascades envs, components, drift/security/cost, audit, changes
	await db.delete(resourceHierarchy).where(eq(resourceHierarchy.parent_id, orgId));
	await db.delete(cloudIdentities).where(eq(cloudIdentities.org_id, orgId));
	await db.delete(runnerUsageSessions).where(eq(runnerUsageSessions.org_id, orgId));
	await db.delete(runners).where(inArray(runners.id, f.runners));
	await db.delete(fleetActions).where(inArray(fleetActions.id, f.actions));
	await db.delete(fleetPools).where(inArray(fleetPools.id, f.pools));
	await db.delete(runnerReleases).where(inArray(runnerReleases.id, f.releases));
	await db.delete(member).where(personal ? and(eq(member.organizationId, orgId), ne(member.userId, orgId)) : eq(member.organizationId, orgId));
	await db.delete(team).where(eq(team.organizationId, orgId)); // cascades team_member
	if (personal) return;
	await db.delete(organizationBilling).where(eq(organizationBilling.organizationId, orgId));
	await db.delete(organization).where(eq(organization.id, orgId));
}

export { makeIds };
