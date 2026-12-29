// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DEMO ORG'S APPROVALS. Until this file, the demo seed held no approval request, so /approvals in a
// sandbox env opened on "No approval requests yet" and the inbox, the rail, the decided outcome, the
// full-review route and the bell's approval entries could not be looked at.
//
// The set covers every shape the approvals final design (2026-12-26) draws. Each request is described
// from the point of view of the demo owner (Dana), who is who signs in:
//
//   WAITING ON DANA. Each of these three opens only on the full review:
//     · a destroy of payments-api/development, asked by an agent;
//     · a 34-resource plan of web-storefront/staging, asked by a CI service token (more than the
//       review's 25-resource threshold);
//     · a deploy to payments-api/production, asked by Rafael from the CLI. The org requires a second
//       approver on production, so this is a second-person review.
//   WAITING ON SOMEONE ELSE. Dana's own deploy to web-storefront/production. Under the second-approver
//     rule she cannot approve it, so it waits on Rafael.
//   DECIDED.
//     · approved and used: Dana's deploy of payments-api/staging, approved by Rafael and run by the
//       seeded deploy, so all four steps of the outcome are real;
//     · approved and used, the run failed: Dana's deploy of payments-api/staging that a check stopped;
//     · denied: Dana's agent deploy to data-platform/production, denied by Rafael with a reason that
//       is kept;
//     · expired: a service-token deploy of payments-api/development that nobody decided.
//   AN ACCESS CHANGE. Rafael's agent asks to sign idle people out after an hour.
//
// The requesters are agents (`agent_oauth`: Claude Code and Cursor, both in the agent catalogue so
// their marks show), the CLI (`cli_session`) and a
// service token. Dana's two decided requests are what the bell shows as decisions on her requests.
//
// BOUND TO THE CURRENT PLANS. A waiting request stays waiting only while its plan is the environment's
// current one: the PLAN job succeeded with the approved digest, nothing was built, deployed or
// destroyed on the environment after it, and no newer plan of that kind succeeded
// (lib/approvals/binding.ts). The seeded DEPLOY of each environment runs AFTER the seeded PLAN, so
// that plan is never current. Each waiting request therefore gets a NEW plan job, created after the
// deploy. It carries the digest and its resource changes, so the inbox counts and the full review's
// Changes tab read real rows. The two environments the reconcile loop could re-deploy on its own are
// left out: auto-heal runs on a drifted production, and data-platform/production is drifted. Only a
// decided request is bound there.
//
// ENTERPRISE. The second-person review and "waiting on someone else" both come from
// `require_different_approver`, an enterprise toggle. The demo org is on the enterprise plan, and a
// sandbox env runs with ALETHIA_EDITION=enterprise. On a community instance those two requests read
// as ordinary waiting rows, which is the product's own behaviour there.
//
// THE WINDOW. A request is decidable for at most 24 hours (`approval_ttl_minutes`, which this sets to
// that maximum). The waiting rows expire between 12 and 23 hours after the seed. An env viewed after
// that shows them under Decided as expired; `pnpm env:up --seed` refreshes them.

import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { signedJob } from "@/lib/db/signed-job";
import {
	accessChangeRequests,
	applyApprovals,
	cliServiceTokens,
	jobs,
	oauthClient,
	orgAgentPolicy,
	profiles,
} from "@/lib/db/schema";
import type { ExecutionMetadata } from "@/types/jsonb.types";
import { changeDigest } from "@/lib/approvals/access-change/change";
import { DEMO, type CloudProvider, type EnvSpec, type ProjectSpec, planSha, receipt, verifyReport } from "./catalog";
import { applyTimes, costBreakdown, rc, type ResourceChange } from "./evidence";
import type { SeedCtx } from "./builders";

/** One seeded project with its environments, as `seedProjects` returns it. */
interface SeededProject {
	project: ProjectSpec;
	projectId: string;
	envs: { env: EnvSpec; envId: string }[];
}

/** The agent client the demo's agent requests come through; global, so its id carries the org slug. */
function demoAgentClientId(slug: string, app: "claude-code" | "cursor"): string {
	// Client ID Metadata Document URLs under the apps' own hosts, so the agent catalogue
	// (lib/agents/catalog.ts) recognises them and Approvals draws their marks. The slug keeps one
	// demo org's clients apart from another's.
	return app === "claude-code"
		? `https://claude.ai/code/oauth/${slug}/client-metadata.json`
		: `https://cursor.com/oauth/${slug}/client-metadata.json`;
}

/**
 * The 34 changes of web-storefront/staging's plan: a second node pool for the checkout rollout, its
 * firewall rules and the per-zone serving pieces. More than the 25-resource threshold.
 */
function bigStorefrontPlan(): ResourceChange[] {
	const out: ResourceChange[] = [
		rc("google_container_node_pool", "checkout", ["create"], null, { machine_type: "e2-standard-4", node_count: 3 }),
		rc("google_container_node_pool", "default", ["update"], { node_count: 2 }, { node_count: 3 }),
		rc("google_compute_global_address", "checkout", ["create"], null, { address_type: "EXTERNAL" }),
		rc("google_compute_url_map", "storefront", ["update"], { default_service: "storefront" }, { default_service: "storefront-v2" }),
	];
	for (const zone of ["europe-west1-b", "europe-west1-c", "europe-west1-d"]) {
		out.push(rc("google_compute_network_endpoint_group", `checkout_${zone.replaceAll("-", "_")}`, ["create"], null, { zone }));
	}
	for (const port of [80, 443, 8080, 8443, 9090, 9100]) {
		out.push(rc("google_compute_firewall", `checkout_allow_${port}`, ["create"], null, { allow: [{ protocol: "tcp", ports: [String(port)] }] }));
	}
	for (const name of ["cart", "catalog", "checkout", "payments-proxy", "search", "recommendations", "media", "auth"]) {
		out.push(rc("kubernetes_deployment", name.replaceAll("-", "_"), ["update"], { replicas: 2 }, { replicas: 3 }));
	}
	for (const name of ["cart", "catalog", "checkout", "search", "media"]) {
		out.push(rc("kubernetes_horizontal_pod_autoscaler_v2", name, ["create"], null, { max_replicas: 10, min_replicas: 3 }));
	}
	for (const name of ["checkout-assets", "checkout-logs", "checkout-exports"]) {
		out.push(rc("google_storage_bucket", name.replaceAll("-", "_"), ["create"], null, { location: "EU", uniform_bucket_level_access: true }));
	}
	out.push(rc("google_compute_backend_service", "storefront_legacy", ["delete", "create"], { protocol: "HTTP" }, { protocol: "HTTP2" }));
	out.push(rc("google_dns_record_set", "checkout", ["create"], null, { type: "A", ttl: 300 }));
	out.push(rc("google_compute_ssl_policy", "storefront", ["update"], { min_tls_version: "TLS_1_0" }, { min_tls_version: "TLS_1_2" }));
	out.push(rc("google_monitoring_alert_policy", "checkout_latency", ["create"], null, { display_name: "Checkout p95 latency" }));
	out.push(rc("google_compute_instance_template", "storefront_old", ["delete"], { machine_type: "n1-standard-2" }, null));
	return out;
}

/** The six changes of payments-api/production's plan: a larger node group and a new read replica. */
function paymentsProductionPlan(): ResourceChange[] {
	return [
		rc("aws_eks_node_group", "default", ["update"], { desired_size: 3, max_size: 6 }, { desired_size: 4, max_size: 8 }),
		rc("aws_rds_cluster_instance", "orders_reader_2", ["create"], null, { instance_class: "db.r6g.large" }),
		rc("aws_security_group_rule", "orders_reader_ingress", ["create"], null, { from_port: 5432, to_port: 5432 }),
		rc("aws_cloudwatch_metric_alarm", "orders_replica_lag", ["create"], null, { threshold: 30 }),
		rc("aws_elasticache_replication_group", "sessions", ["update"], { num_cache_clusters: 2 }, { num_cache_clusters: 3 }),
		rc("aws_launch_template", "default", ["delete", "create"], { image_id: "ami-0a1b2c3d" }, { image_id: "ami-0e4f5a6b" }),
	];
}

/** Dana's own plan for web-storefront/production: a TLS policy tightened and one HPA. */
function storefrontProductionPlan(): ResourceChange[] {
	return [
		rc("google_compute_ssl_policy", "storefront", ["update"], { min_tls_version: "TLS_1_0" }, { min_tls_version: "TLS_1_2" }),
		rc("kubernetes_horizontal_pod_autoscaler_v2", "checkout", ["create"], null, { max_replicas: 10, min_replicas: 3 }),
		rc("kubernetes_deployment", "checkout", ["update"], { replicas: 2 }, { replicas: 3 }),
	];
}

/** The teardown of payments-api/development: everything it runs, deleted. */
function paymentsDevelopmentTeardown(): ResourceChange[] {
	const gone = (type: string, name: string, before: Record<string, unknown>) => rc(type, name, ["delete"], before, null);
	return [
		gone("aws_eks_cluster", "this", { name: "payments-api-dev", version: "1.31" }),
		gone("aws_eks_node_group", "default", { desired_size: 2 }),
		gone("aws_rds_cluster", "orders", { engine: "aurora-postgresql" }),
		gone("aws_rds_cluster_instance", "orders_writer", { instance_class: "db.t4g.medium" }),
		gone("aws_elasticache_replication_group", "sessions", { engine: "redis" }),
		gone("aws_s3_bucket", "receipts", { bucket: "acme-payments-dev-receipts" }),
		gone("aws_ecr_repository", "payments", { name: "payments-dev" }),
		gone("aws_vpc", "main", { cidr_block: "10.2.0.0/16" }),
		gone("aws_nat_gateway", "main", { connectivity_type: "public" }),
		gone("aws_subnet", "private_a", { cidr_block: "10.2.1.0/24" }),
		gone("aws_subnet", "private_b", { cidr_block: "10.2.2.0/24" }),
		gone("aws_security_group", "node", { name: "payments-dev-node" }),
		gone("aws_iam_role", "node", { name: "payments-dev-node" }),
		gone("aws_route53_record", "api", { name: "api.dev.payments.acme.example" }),
	];
}

/** Data platform production: restore the firewall rule changed outside Alethia (the drifted resource). */
function dataProductionFirewallPlan(): ResourceChange[] {
	return [
		rc("hcloud_firewall", "cluster", ["update"], { rule: [{ direction: "in", port: "22", source_ips: ["0.0.0.0/0"] }] }, { rule: [{ direction: "in", port: "22", source_ips: ["10.0.0.0/8"] }] }),
	];
}

/** Data platform staging: the nightly ingest workers' image and size. */
function dataStagingNightlyPlan(): ResourceChange[] {
	return [
		rc("hcloud_server", "ingest[0]", ["update"], { server_type: "cx32", labels: { image: "ingest:1.8.3" } }, { server_type: "cx42", labels: { image: "ingest:1.9.0" } }),
		rc("hcloud_server", "ingest[1]", ["update"], { server_type: "cx32", labels: { image: "ingest:1.8.3" } }, { server_type: "cx42", labels: { image: "ingest:1.9.0" } }),
	];
}

/** The seeded project `key` and its environment `stage`; throws when the catalog no longer has them. */
function target(seeded: readonly SeededProject[], key: string, stage: EnvSpec["stage"]) {
	const project = seeded.find((s) => s.project.key === key);
	const env = project?.envs.find((e) => e.env.stage === stage);
	if (!project || !env) throw new Error(`seed approvals: the catalog has no ${key}/${stage} environment`);
	return { project: project.project, projectId: project.projectId, envId: env.envId, env: env.env };
}

/**
 * Seeds the demo org's approvals: the org policy that makes a second approver required, the agent
 * client and CI token that ask, a current plan per waiting request, the requests, and one access
 * change. Runs after `seedJobsAndEvidence`, whose deploys the new plans must come after.
 */
export async function seedApprovals(ctx: SeedCtx, seeded: readonly SeededProject[], connectors: Record<CloudProvider, string>): Promise<void> {
	const { db, ownerId, orgId, id, now } = ctx;
	const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000);
	const hoursAhead = (h: number) => new Date(now.getTime() + h * 3_600_000);
	const rafael = id(`user:${DEMO.members[0].email}`);
	const mei = id(`user:${DEMO.members[1].email}`);
	/**
	 * The decision columns of a request the apply in force of `on` used: asked when its plan finished,
	 * decided between the plan and the deploy, consumed by the deploy (lib/seed/evidence.ts).
	 */
	const decidedAt = (on: ReturnType<typeof target>) => {
		const t = applyTimes(on.env);
		if (!t) throw new Error("seed approvals: a used request needs an environment that was deployed");
		return {
			created_at: minsAgo(t.planDone - 1),
			decided_at: minsAgo(t.decided),
			consumed_at: minsAgo(t.deploy),
			consumed_job_id: id(`job:${on.project.key}/${on.env.stage}/deploy`),
			expires_at: minsAgo(t.planDone - 1 - 24 * 60),
		};
	};

	// The org requires a second approver (enterprise), keeps requests decidable for the longest window,
	// and does not let agents apply to production: the agent's production request below is held by
	// that rule, which the Approvals page names on it.
	const policy = { require_different_approver: true, approval_ttl_minutes: 1440, agents_may_not_apply_to_production: true, updated_by: ownerId };
	await db
		.insert(orgAgentPolicy)
		.values({ org_id: orgId, ...policy })
		.onConflictDoUpdate({ target: orgAgentPolicy.org_id, set: policy });

	// The agent client the agent requests name, and the CI token Rafael made (it acts for him).
	// The agent apps that ask: Rafael and Dana work through Claude Code, Mei through Cursor.
	const claudeCode = demoAgentClientId(ctx.slug, "claude-code");
	const cursor = demoAgentClientId(ctx.slug, "cursor");
	await db
		.insert(oauthClient)
		.values([
			{ clientId: claudeCode, name: "Claude Code", redirectUris: ["http://localhost/callback"], userId: rafael },
			{ clientId: cursor, name: "Cursor", redirectUris: ["cursor://anysphere.cursor-retrieval/oauth/callback"], userId: mei },
		])
		.onConflictDoNothing();
	await db
		.insert(profiles)
		.values({ id: rafael, email: DEMO.members[0].email, full_name: DEMO.members[0].name })
		.onConflictDoNothing();
	const tokenId = id("service-token:ci");
	// The hash is of a string nobody holds as a token, so no client can present it; the prefix has the
	// real shape, built from that hash rather than written out (a literal reads as a leaked key).
	const tokenHash = createHash("sha256").update(`demo-service-token::${ctx.slug}`).digest("hex");
	await db
		.insert(cliServiceTokens)
		.values({
			id: tokenId,
			organization_id: orgId,
			name: "github-actions-deploy",
			token_hash: tokenHash,
			token_prefix: `alethia_sat_${tokenHash.slice(0, 8)}`,
			created_by: rafael,
			created_at: minsAgo(60 * 24 * 21),
			last_used_at: minsAgo(25),
			project_ids: seeded.map((s) => s.projectId),
		})
		.onConflictDoNothing();

	/**
	 * A succeeded PLAN job for one environment, `ageMinutes` old, carrying `changes` and the digest the
	 * approval binds to. A destroy plan has no verify receipt; its digest is the stored file's.
	 */
	const plan = async (
		name: string,
		t: ReturnType<typeof target>,
		changes: ResourceChange[],
		ageMinutes: number,
		destroy = false,
		cost?: { monthly: number; delta: number },
	): Promise<{ id: string; sha: string }> => {
		const key = `${t.project.key}/${name}`;
		const sha = planSha(key);
		const provider = t.project.provider;
		const report = verifyReport(provider);
		// What the plan costs a month after it, and the change, as Infracost stored it.
		const priced = cost ? { cost_breakdown: costBreakdown(cost.monthly, changes, cost.delta) } : {};
		const meta: ExecutionMetadata = destroy
			? { plan_result: { resource_changes: changes }, plan_file_sha256: sha, ...priced }
			: {
					plan_result: { resource_changes: changes },
					...priced,
					verify_result: report,
					verify_receipt: receipt(report, provider, key, minsAgo(ageMinutes - 1).toISOString()),
				};
		const jobId = id(`job:${key}`);
		await db
			.insert(jobs)
			.values(
				signedJob({
					id: jobId,
					user_id: ownerId,
					org_id: orgId,
					project_id: t.projectId,
					environment_id: t.envId,
					cloud_identity_id: connectors[provider],
					job_type: "PLAN",
					provider,
					status: "SUCCESS",
					destroy_plan: destroy,
					plan_sha256: sha,
					config_snapshot: { provider, region: t.project.region, environment_id: t.envId },
					runner_id: id("runner:eu-1"),
					assigned_runner_id: id("runner:eu-1"),
					created_at: minsAgo(ageMinutes),
					claimed_at: minsAgo(ageMinutes),
					started_at: minsAgo(ageMinutes),
					completed_at: minsAgo(ageMinutes - 2),
					execution_metadata: meta,
				}),
			)
			.onConflictDoNothing();
		return { id: jobId, sha };
	};

	const devPayments = target(seeded, "payments-api", "development");
	const stagingStorefront = target(seeded, "web-storefront", "staging");
	const prodPayments = target(seeded, "payments-api", "production");
	const prodStorefront = target(seeded, "web-storefront", "production");
	const stagingPayments = target(seeded, "payments-api", "staging");
	const prodData = target(seeded, "data-platform", "production");

	const stagingData = target(seeded, "data-platform", "staging");

	const teardown = await plan("development/destroy-plan", devPayments, paymentsDevelopmentTeardown(), 42, true, { monthly: 0, delta: -118 });
	const big = await plan("staging/checkout-rollout", stagingStorefront, bigStorefrontPlan(), 30, false, { monthly: 241, delta: 65 });
	const prod = await plan("production/read-replica", prodPayments, paymentsProductionPlan(), 18, false, { monthly: 708, delta: 96 });
	const own = await plan("production/tls-policy", prodStorefront, storefrontProductionPlan(), 12, false, { monthly: 408, delta: 0 });
	// The agent's production change the "no agents on production" rule holds.
	const blocked = await plan("production/firewall-restore", prodData, dataProductionFirewallPlan(), 8, false, { monthly: 214, delta: 0 });
	// A request close to the end of its window: the CI token asks with a short one.
	const nightly = await plan("staging/nightly", stagingData, dataStagingNightlyPlan(), 52, false, { monthly: 104, delta: 8 });

	/** The fields every request row shares: its org, project, environment and plan. */
	const on = (t: ReturnType<typeof target>, p: { id: string; sha: string }) => ({
		org_id: orgId,
		project_id: t.projectId,
		environment_id: t.envId,
		plan_job_id: p.id,
		plan_sha256: p.sha,
	});
	const agent = { requester_credential: "agent_oauth" as const, requester_credential_ref: claudeCode };
	const agentCursor = { requester_credential: "agent_oauth" as const, requester_credential_ref: cursor };
	const cli = { requester_credential: "cli_session" as const, requester_credential_ref: null };
	const token = { requester_credential: "service_token" as const, requester_credential_ref: tokenId };

	await db
		.insert(applyApprovals)
		.values([
			// Waiting on Dana, each approved only in the full review.
			{
				id: id("approval:destroy-dev"),
				...on(devPayments, teardown),
				operation: "destroy",
				requester_user_id: rafael,
				...agent,
				reason: "The development environment has been idle for 30 days; the cost report flagged it. Tearing it down.",
				created_at: minsAgo(40),
				expires_at: hoursAhead(23),
			},
			{
				id: id("approval:checkout-rollout"),
				...on(stagingStorefront, big),
				operation: "deploy",
				requester_user_id: rafael,
				...token,
				reason: "Checkout rollout to staging from main@4f9c2e7 (pipeline run 1182).",
				created_at: minsAgo(28),
				expires_at: hoursAhead(20),
			},
			{
				id: id("approval:prod-read-replica"),
				...on(prodPayments, prod),
				operation: "deploy",
				requester_user_id: rafael,
				...cli,
				reason: "Second reader for the orders database ahead of the January sale.",
				created_at: minsAgo(16),
				expires_at: hoursAhead(16),
			},
			// Waiting on someone else: Dana's own request, which the second-approver rule hands to Rafael.
			{
				id: id("approval:storefront-tls"),
				...on(prodStorefront, own),
				operation: "deploy",
				requester_user_id: ownerId,
				...cli,
				reason: "Drop TLS 1.0 and 1.1 on the storefront load balancer.",
				created_at: minsAgo(10),
				expires_at: hoursAhead(12),
			},
			// Held by a rule: an agent asking to apply to production, which the org's policy does not allow.
			{
				id: id("approval:data-prod-agent-blocked"),
				...on(prodData, blocked),
				operation: "deploy",
				requester_user_id: mei,
				...agentCursor,
				reason: "Put back the cluster firewall rule the drift check found changed.",
				created_at: minsAgo(7),
				expires_at: hoursAhead(23),
			},
			// About to lapse: the CI token asked with a short window, which ends within the hour.
			{
				id: id("approval:data-staging-expiring"),
				...on(stagingData, nightly),
				operation: "deploy",
				requester_user_id: rafael,
				...token,
				reason: "Nightly ingest workers bump from main@a71e0d2 (pipeline run 1203).",
				created_at: minsAgo(50),
				expires_at: hoursAhead(0.75),
			},
			// A release: the CI token asks to let the storefront's production apply in force roll the new
			// application images (the plan it names is that environment's latest deploy).
			{
				id: id("approval:storefront-release"),
				...on(prodStorefront, { id: id("job:web-storefront/production/deploy"), sha: planSha("web-storefront/production/release-2.31.0") }),
				operation: "release",
				requester_user_id: rafael,
				...token,
				reason: "Release storefront 2.31.0 (images built by pipeline run 1199).",
				created_at: minsAgo(5),
				expires_at: hoursAhead(23),
			},
			// Decided: approved and used by the seeded deploy (its id is set on that job below).
			{
				id: id("approval:staging-deploy-used"),
				...on(stagingPayments, { id: id("job:payments-api/staging/plan"), sha: planSha("payments-api/staging") }),
				operation: "deploy",
				requester_user_id: ownerId,
				...cli,
				reason: "Ship the orders service 2.14 to staging.",
				status: "consumed",
				approver_user_id: rafael,
				...decidedAt(stagingPayments),
			},
			// Decided: Mei's agent asked for the production apply in force; Rafael approved it, and the
			// deploy that used it carries the exception sealed into its receipt (lib/seed/evidence.ts).
			{
				id: id("approval:prod-deploy-used"),
				...on(prodPayments, { id: id("job:payments-api/production/plan"), sha: planSha("payments-api/production") }),
				operation: "deploy",
				requester_user_id: mei,
				...agentCursor,
				reason: "Roll out the partner sync job; LEASTPRIV-001 goes through on the exception security reviewed.",
				status: "consumed",
				approver_user_id: rafael,
				...decidedAt(prodPayments),
			},
			// Decided: approved and used, but the run failed. Dana's deploy of payments-api/staging that a
			// check stopped (lib/seed/evidence.ts): Rafael approved it, the deploy used the approval, and
			// verification stopped it before anything changed, so the outcome reads approved → failed.
			{
				id: id("approval:staging-deploy-stopped"),
				...on(stagingPayments, { id: id("job:payments-api/staging/deploy-stopped"), sha: planSha("payments-api/staging/stopped") }),
				operation: "deploy",
				requester_user_id: ownerId,
				...cli,
				reason: "Give the CI deployer role what the new pipeline needs.",
				status: "consumed",
				approver_user_id: rafael,
				created_at: minsAgo(5 * 60 + 40),
				decided_at: minsAgo(5 * 60 + 20),
				consumed_at: minsAgo(5 * 60),
				consumed_job_id: id("job:payments-api/staging/deploy-stopped"),
				expires_at: hoursAhead(24 - (5 * 60 + 40) / 60),
			},
			// Decided: denied, with the reason the requester and their agent are shown.
			{
				id: id("approval:data-prod-denied"),
				...on(prodData, { id: id("job:data-platform/production/plan"), sha: planSha("data-platform/production") }),
				operation: "deploy",
				requester_user_id: ownerId,
				...agent,
				reason: "Apply the reviewed plan for the analytics node pool.",
				status: "rejected",
				approver_user_id: rafael,
				decided_at: minsAgo(95),
				decision_reason: "Hold production changes on data-platform until the drift on the node pool is reconciled; re-plan after that.",
				created_at: minsAgo(110),
				expires_at: minsAgo(50),
			},
			// Decided: nobody answered inside the window.
			{
				id: id("approval:dev-expired"),
				...on(devPayments, { id: id("job:payments-api/development/plan"), sha: planSha("payments-api/development") }),
				operation: "deploy",
				requester_user_id: rafael,
				...token,
				reason: "Nightly preview deploy from main.",
				status: "expired",
				created_at: minsAgo(60 * 26),
				expires_at: minsAgo(60 * 2),
			},
		])
		.onConflictDoNothing();
	await db.update(jobs).set({ approval_id: id("approval:staging-deploy-used") }).where(eq(jobs.id, id("job:payments-api/staging/deploy")));
	await db.update(jobs).set({ approval_id: id("approval:prod-deploy-used") }).where(eq(jobs.id, id("job:payments-api/production/deploy")));
	await db.update(jobs).set({ approval_id: id("approval:staging-deploy-stopped") }).where(eq(jobs.id, id("job:payments-api/staging/deploy-stopped")));

	// An access change Rafael's agent asked for: sign idle people out after an hour.
	const change = { sessionIdleMinutes: 60 };
	await db
		.insert(accessChangeRequests)
		.values({
			id: id("access-change:idle-timeout"),
			org_id: orgId,
			feature: "sign_in_policy",
			tool: "request_sign_in_policy_change",
			summary: "Sign people out after 1 hour without activity.",
			change,
			change_sha256: changeDigest("sign_in_policy", change),
			reason: "The security review asked for an idle timeout on console sessions.",
			idempotency_key: `mcp:access:${ctx.slug}:idle-timeout`,
			requester_user_id: rafael,
			...agent,
			created_at: minsAgo(22),
			expires_at: hoursAhead(22),
		})
		.onConflictDoNothing();
}

/** Deletes what `seedApprovals` wrote outside the org's jobs and projects (which the teardown drops). */
export async function teardownApprovals(db: Db, orgId: string, slug: string): Promise<void> {
	await db.delete(applyApprovals).where(eq(applyApprovals.org_id, orgId));
	await db.delete(accessChangeRequests).where(eq(accessChangeRequests.org_id, orgId));
	await db.delete(cliServiceTokens).where(eq(cliServiceTokens.organization_id, orgId));
	await db.delete(orgAgentPolicy).where(eq(orgAgentPolicy.org_id, orgId));
	await db.delete(oauthClient).where(inArray(oauthClient.clientId, [
				demoAgentClientId(slug, "claude-code"),
				demoAgentClientId(slug, "cursor"),
				// The single generic agent earlier seeds wrote.
				`https://agents.acme.example/${slug}/release-agent.json`,
			]));
}
