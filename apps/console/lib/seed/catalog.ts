// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto";
import type {
	CloudCredentials,
	CachedResources,
	GcpCachedResources,
	SignedReceipt,
	VerifyControlResult,
	VerifyReport,
	VerifyReceiptBody,
	VerifyStatus,
} from "@/types/jsonb.types";
import { DEFAULT_IAC_VERSION } from "@/lib/compat/iac-engine";
import { signReceipt } from "./receipt-sign";

/**
 * The curated demo dataset — believable-but-fictional customer "Acme Cloud"
 * across three projects on AWS / GCP / Hetzner. Deterministic (fixed values,
 * no randomness) so every seed and every capture session look identical. This
 * is the single source the builders insert from; it stays honest (real product
 * shapes, clearly-demo data — no real accounts, no fabricated precision beyond
 * plausible estimates).
 */

export type CloudProvider = "aws" | "gcp" | "hetzner";

export const DEMO = {
	orgName: "Acme Cloud",
	ownerName: "Dana Okoye",
	ownerEmail: "dana@acme.example",
	members: [
		{ name: "Rafael Costa", email: "rafael@acme.example", role: "admin" },
		{ name: "Mei Lin", email: "mei@acme.example", role: "member" },
	],
	teams: ["Platform", "Payments"],
} as const;

export interface ConnectorSpec {
	provider: CloudProvider;
	name: string;
	credentials: CloudCredentials;
	cachedResources: CachedResources | GcpCachedResources | null;
	verifiedAccountId: string | null;
	/**
	 * Seeded as the failing account: it authenticates but lacks these provisioning permissions
	 * (`degraded`), which the Manage dialog lists. Absent = a healthy account.
	 */
	missingPermissions?: string[];
	/**
	 * Seeded as an account Alethia cannot sign in to at all (`failed`), whose checks have never
	 * passed: the Manage dialog says "checked … · never passed" for it. Absent = it signs in.
	 */
	signInFails?: boolean;
}

// The AWS account numbers are the ones AWS's own documentation uses as examples (123456789012,
// 111122223333), so a "Test" on a seeded account can never reach somebody's real account.
export const CONNECTORS: ConnectorSpec[] = [
	{
		provider: "aws",
		name: "Acme — AWS Production",
		credentials: {
			role_arn: "arn:aws:iam::123456789012:role/alethia-provisioner",
			external_id: "acme-123456789012",
			account_id: "123456789012",
		},
		verifiedAccountId: "123456789012",
		cachedResources: {
			regions: ["eu-west-1", "us-east-1"],
			vpcs: {
				"eu-west-1": [{ ID: "vpc-0a1b2c3d", CIDR: "10.0.0.0/16", Name: "acme-prod", IsDefault: false }],
			},
			subnets: {},
			hosted_zones: [{ ID: "Z0891234ACME", Name: "acme.example.", RecordCount: 14, IsPrivate: false }],
		},
	},
	{
		provider: "gcp",
		name: "Acme — GCP",
		credentials: {
			project_id: "acme-storefront",
			project_number: "774105220913",
			service_account_email: "alethia@acme-storefront.iam.gserviceaccount.com",
		},
		verifiedAccountId: "acme-storefront",
		cachedResources: {
			regions: ["europe-west1", "us-central1"],
			networks: [{ name: "acme-vpc", selfLink: "projects/acme-storefront/global/networks/acme-vpc", autoCreateSubnetworks: false }],
			subnets: {},
			managed_zones: [{ name: "acme-zone", dnsName: "shop.acme.example.", visibility: "public" }],
		},
	},
	{
		// The one failing account the approved Connectors mockup shows among healthy ones. Its role
		// signs in but lacks what a cluster needs, so it cannot provision; no project uses it.
		provider: "aws",
		name: "Acme — AWS staging",
		credentials: {
			role_arn: "arn:aws:iam::111122223333:role/alethia-provisioner",
			external_id: "acme-111122223333",
			account_id: "111122223333",
		},
		verifiedAccountId: "111122223333",
		cachedResources: null,
		missingPermissions: ["eks:CreateCluster", "iam:PassRole", "ec2:CreateNatGateway"],
	},
	{
		// An account whose setup never finished on the provider's side: every check of it has failed,
		// so the Manage dialog says "never passed", where the AWS staging account above says when it
		// last passed. No project uses it.
		provider: "gcp",
		name: "Acme — GCP sandbox",
		credentials: {
			project_id: "acme-sandbox",
			project_number: "774105220977",
			service_account_email: "alethia@acme-sandbox.iam.gserviceaccount.com",
		},
		verifiedAccountId: null,
		cachedResources: null,
		signInFails: true,
	},
	{
		provider: "hetzner",
		name: "Acme — Hetzner (self-managed)",
		credentials: { self_managed: true },
		verifiedAccountId: null,
		cachedResources: null,
	},
];

export interface ComponentSpec {
	network: { cidr_block: string; single_nat_gateway: boolean };
	cluster: {
		version: string;
		instance_types: string[];
		node_min: number;
		node_desired: number;
		node_max: number;
		name: string;
		endpoint: string;
		argocd_url: string;
	};
	databases: { name: string; engine_family: string; engine: string; endpoint: string; cost: number }[];
	caches: { name: string; engine: "redis" | "valkey"; endpoint: string; cost: number }[];
	buckets: { name: string; cost: number }[];
	registries: { name: string; repository_url: string }[];
	dns: { enabled: boolean; provider: string; domain_name: string } | null;
	/** `version` is the chart-version PIN (#5525); null = the catalog default, as a fresh enable gets. */
	addons: { addon_id: string; version: string | null; namespace: string }[];
	iac: { name: string; repo_url: string; path: string; commit_sha: string } | null;
}

/** One resource the demo's drift checks found changed outside Alethia: names of attributes, never values. */
export interface DriftChange {
	address: string;
	type: string;
	kind: "modified" | "deleted";
	attributes?: string[];
}

/**
 * What the Evidence page finds on one environment (lib/seed/evidence.ts builds the rows from it). Each
 * field is a situation the Evidence design draws, so the demo shows the page's range instead of one
 * state six times: an exception, a stopped deploy, drift, an unsigned receipt, a gap on the plan, an
 * environment never deployed, and earlier applies for History.
 */
export interface EvidenceSpec {
	/** Hours since the apply in force; null when nothing was ever deployed here. */
	appliedHoursAgo: number | null;
	/** Who planned and deployed it (a DEMO member's email, or the owner when absent). */
	by?: string;
	/** A control that could not be judged on the plan and passed against the applied state. */
	gap?: string;
	/** A control that failed on the plan and went through on an exception sealed into the receipt. */
	exception?: { control: string; address: string; message: string; reason: string; endsInHours: number };
	/** A later deploy that a check stopped before it changed anything. */
	stopped?: { control: string; address: string; message: string; hoursAgo: number };
	/** "never": drift was never checked; otherwise how many checks matched and what changed after them. */
	drift: "never" | { changed: DriftChange[] };
	/** The deploy ran on the organization's own runner, which had no signing key. */
	unsigned?: boolean;
	/** Earlier successful applies, in days before now, for History. */
	earlierDaysAgo?: number[];
}

export interface EnvSpec {
	stage: "development" | "staging" | "production";
	isDefault: boolean;
	monthlyCost: number;
	evidence: EvidenceSpec;
}

export interface ProjectSpec {
	key: string;
	name: string;
	provider: CloudProvider;
	region: string;
	components: ComponentSpec;
	environments: EnvSpec[];
}

export const PROJECTS: ProjectSpec[] = [
	{
		key: "payments-api",
		name: "payments-api",
		provider: "aws",
		region: "eu-west-1",
		components: {
			network: { cidr_block: "10.0.0.0/16", single_nat_gateway: true },
			cluster: {
				version: "1.31",
				instance_types: ["m6i.large", "m6i.xlarge"],
				node_min: 2,
				node_desired: 3,
				node_max: 6,
				name: "payments-api-prod",
				endpoint: "https://a1b2c3.gr7.eu-west-1.eks.amazonaws.com",
				argocd_url: "https://argocd.payments.acme.example",
			},
			databases: [{ name: "orders", engine_family: "postgres", engine: "aurora-postgresql", endpoint: "orders.cluster-xyz.eu-west-1.rds.amazonaws.com", cost: 184 }],
			caches: [{ name: "sessions", engine: "redis", endpoint: "sessions.abc.ng.0001.euw1.cache.amazonaws.com", cost: 46 }],
			buckets: [{ name: "receipts", cost: 12 }],
			registries: [{ name: "payments", repository_url: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/payments" }],
			dns: { enabled: true, provider: "route53", domain_name: "payments.acme.example" },
			addons: [{ addon_id: "kube-prometheus-stack", version: null, namespace: "monitoring" }],
			iac: null,
		},
		environments: [
			{
				stage: "production",
				isDefault: true,
				monthlyCost: 612,
				evidence: {
					appliedHoursAgo: 52,
					by: "mei@acme.example",
					exception: {
						control: "LEASTPRIV-001",
						address: "aws_iam_role_policy_attachment.partner_sync",
						message: "attaches the AWS-managed policy PowerUserAccess",
						reason: "The partner sync job needs broad read access until the vendor ships scoped roles (ticket PAY-2210). Reviewed with security.",
						endsInHours: 46,
					},
					drift: { changed: [] },
					earlierDaysAgo: [9, 23],
				},
			},
			{
				stage: "staging",
				isDefault: false,
				monthlyCost: 291,
				evidence: {
					appliedHoursAgo: 76,
					stopped: {
						control: "LEASTPRIV-001",
						address: "aws_iam_role_policy.ci_deployer",
						message: "grants Action \"*\" on Resource \"*\" to the CI deployer role",
						hoursAgo: 5,
					},
					drift: { changed: [] },
				},
			},
			{
				stage: "development",
				isDefault: false,
				monthlyCost: 118,
				evidence: { appliedHoursAgo: 30, by: "rafael@acme.example", gap: "OIDC-001", drift: { changed: [] } },
			},
		],
	},
	{
		key: "web-storefront",
		name: "web-storefront",
		provider: "gcp",
		region: "europe-west1",
		components: {
			network: { cidr_block: "10.8.0.0/16", single_nat_gateway: true },
			cluster: {
				version: "1.31",
				instance_types: ["e2-standard-4"],
				node_min: 2,
				node_desired: 2,
				node_max: 5,
				name: "web-storefront-prod",
				endpoint: "https://34.140.22.11",
				argocd_url: "https://argocd.shop.acme.example",
			},
			databases: [{ name: "catalog", engine_family: "postgres", engine: "cloudsql-postgres", endpoint: "10.8.4.3", cost: 142 }],
			caches: [{ name: "cart", engine: "redis", endpoint: "10.8.5.7", cost: 38 }],
			buckets: [{ name: "assets", cost: 9 }],
			registries: [{ name: "storefront", repository_url: "europe-west1-docker.pkg.dev/acme-storefront/storefront" }],
			dns: { enabled: true, provider: "clouddns", domain_name: "shop.acme.example" },
			addons: [{ addon_id: "kube-prometheus-stack", version: null, namespace: "monitoring" }],
			iac: null,
		},
		environments: [
			{ stage: "production", isDefault: true, monthlyCost: 408, evidence: { appliedHoursAgo: 70, drift: { changed: [] }, earlierDaysAgo: [12] } },
			{ stage: "staging", isDefault: false, monthlyCost: 176, evidence: { appliedHoursAgo: 40, by: "rafael@acme.example", drift: { changed: [] } } },
			// Created, never deployed: the Evidence page's "Nothing to prove yet".
			{ stage: "development", isDefault: false, monthlyCost: 0, evidence: { appliedHoursAgo: null, drift: "never" } },
		],
	},
	{
		key: "data-platform",
		name: "data-platform",
		provider: "hetzner",
		region: "nbg1",
		components: {
			network: { cidr_block: "10.16.0.0/16", single_nat_gateway: false },
			cluster: {
				version: "1.31",
				instance_types: ["cpx31"],
				node_min: 3,
				node_desired: 3,
				node_max: 6,
				name: "data-platform-prod",
				endpoint: "https://data.acme.example:6443",
				argocd_url: "https://argocd.data.acme.example",
			},
			// Hetzner: an in-cluster CloudNativePG database, cloud-honest (not a managed service).
			databases: [{ name: "warehouse", engine_family: "postgres", engine: "cloudnative-pg", endpoint: "warehouse-rw.data.svc.cluster.local", cost: 0 }],
			caches: [],
			buckets: [{ name: "lakehouse", cost: 21 }],
			registries: [],
			dns: null,
			addons: [{ addon_id: "kube-prometheus-stack", version: null, namespace: "monitoring" }],
			iac: { name: "networking", repo_url: "github.com/acme/infra", path: "stacks/hetzner-network", commit_sha: "9f3c2e14a71b0d55e2c8f4a190bb7e3d6c012a4f" },
		},
		environments: [
			{
				stage: "production",
				isDefault: true,
				monthlyCost: 214,
				evidence: {
					appliedHoursAgo: 80,
					drift: {
						changed: [
							{ address: "hcloud_firewall.cluster", type: "hcloud_firewall", kind: "modified", attributes: ["rule"] },
							{ address: "hcloud_server.worker[1]", type: "hcloud_server", kind: "modified", attributes: ["labels", "server_type"] },
						],
					},
				},
			},
			// Deployed by the organization's own runner, which has no signing key; drift never checked.
			{ stage: "staging", isDefault: false, monthlyCost: 96, evidence: { appliedHoursAgo: 20, unsigned: true, drift: "never" } },
		],
	},
];

/** The check catalog the demo's reports name: the real one (packages/core/verify/types.go `CatalogVersion`). */
export const CATALOG_VERSION = "elench-controls-0.6.1";

/**
 * The catalog's controls per cloud, by their real ids and titles (packages/core/verify/README.md), so
 * every page names them as it names a real run's: by the plain-language check the id maps to
 * (lib/evidence/check-names.ts). Every catalog control is high severity.
 */
const CONTROLS_BY_PROVIDER: Record<CloudProvider, { id: string; title: string }[]> = {
	aws: [
		{ id: "KEYLESS-001", title: "No static IAM access keys" },
		{ id: "OIDC-001", title: "Federated trust bound to a specific subject" },
		{ id: "LEASTPRIV-001", title: "No over-broad IAM grants (named patterns)" },
	],
	gcp: [
		{ id: "GCP-KEYLESS-001", title: "No static service-account keys" },
		{ id: "GCP-WIF-001", title: "WIF providers are attribute-conditioned" },
		{ id: "GCP-LEASTPRIV-001", title: "No project-wide primitive roles" },
	],
	hetzner: [
		{ id: "HCLOUD-FW-001", title: "Every server is behind a firewall" },
		{ id: "HCLOUD-NET-001", title: "No world-open SSH; management ports flagged" },
	],
};

/** How one control came out, when it did not simply pass. */
export interface ControlOutcome {
	status: VerifyStatus;
	findings?: { address: string; message: string }[];
	coverage?: string;
}

/** The verdict a summary rolls up to: packages/core/verify/verify.go `VerdictFor`, in TS. */
function verdictFor(s: { pass: number; fail: number; warn: number; not_evaluable: number }): VerifyStatus {
	if (s.fail > 0) return "fail";
	if (s.warn > 0) return "warn";
	if (s.not_evaluable > 0) return "not_evaluable";
	return s.pass > 0 ? "pass" : "not_evaluable";
}

/**
 * A report for a provider's controls: each passes unless `outcomes` says otherwise, and the verdict is
 * rolled up the way the runner rolls it up. `phase: "applied"` marks one judged against the applied state.
 */
export function verifyReport(
	provider: CloudProvider,
	outcomes: Readonly<Record<string, ControlOutcome>> = {},
	phase?: "applied",
): VerifyReport {
	const controls: VerifyControlResult[] = CONTROLS_BY_PROVIDER[provider].map((c) => ({
		...c,
		severity: "high",
		provider,
		frameworks: ["SOC2 CC6.1"],
		...(outcomes[c.id] ?? { status: "pass" }),
	}));
	const summary = { pass: 0, fail: 0, warn: 0, not_evaluable: 0 };
	for (const c of controls) summary[c.status] += 1;
	return { verdict: verdictFor(summary), catalog_version: CATALOG_VERSION, provider, controls, summary, ...(phase ? { phase } : {}) };
}

/** Deterministic hex sha256 (stands in for the plan-bytes hash). */
export function planSha(key: string): string {
	return createHash("sha256").update(`demo-plan::${key}`).digest("hex");
}

/** What a receipt adds to its report: the apply's post-apply verdict, an exception, the runner. */
export interface ReceiptExtras {
	postApply?: VerifyReceiptBody["post_apply"];
	exception?: VerifyReceiptBody["exception"];
	runner?: string;
	/** Seal it unsigned, as a runner without a signing key does. */
	unsigned?: boolean;
}

/** Wraps a report in a signed (or honestly-unsigned) receipt. */
export function receipt(report: VerifyReport, provider: CloudProvider, key: string, evaluatedAt: string, extras: ReceiptExtras = {}): SignedReceipt {
	const body: VerifyReceiptBody = {
		version: "1",
		plan_sha256: planSha(key),
		tofu_version: DEFAULT_IAC_VERSION,
		provider_versions: providerVersions(provider),
		catalog_version: CATALOG_VERSION,
		provider,
		verdict: report.verdict,
		report,
		runner: extras.runner ?? "demo-runner-eu-1",
		evaluated_at: evaluatedAt,
		...(extras.exception ? { exception: extras.exception } : {}),
		...(extras.postApply ? { post_apply: extras.postApply } : {}),
	};
	return extras.unsigned ? { receipt: body, algorithm: "none" } : signReceipt(body);
}

function providerVersions(provider: CloudProvider): Record<string, string> {
	if (provider === "aws") return { aws: "5.62.0", helm: "2.14.0" };
	if (provider === "gcp") return { google: "5.39.0", helm: "2.14.0" };
	return { hcloud: "1.48.0", helm: "2.14.0" };
}

/** One phase of a job's log: the runner's phase slug and the lines it printed under it. */
type LogPhaseLines = readonly ["prepare" | "plan" | "verify" | "apply" | "configure", readonly string[]];

/**
 * A job's log with the phase markers the runner writes on the SYSTEM stream (`packages/core/jobctl`,
 * lib/jobs/log-phases.ts): `::phase <slug> <time>` before each phase and `::phase end <time> <outcome>`
 * last, each phase `stepSeconds` after the one before, from `start`. The Log tab draws its sections
 * from these; `insertLogs` (builders.ts) writes the marker lines as SYSTEM.
 */
export function phasedLog(start: Date, phases: readonly LogPhaseLines[], outcome: "succeeded" | "failed", stepSeconds = 30): string[] {
	const at = (i: number) => new Date(start.getTime() + i * stepSeconds * 1000).toISOString();
	const out: string[] = [];
	phases.forEach(([phase, lines], i) => {
		out.push(`::phase ${phase} ${at(i)}`, ...lines);
	});
	out.push(`::phase end ${at(phases.length)} ${outcome}`);
	return out;
}

/** The streamed log lines for a successful PLAN job of `project` changing `changeCount` resources, from `start`. */
export function planLog(project: ProjectSpec, changeCount: number, start: Date): string[] {
	return phasedLog(
		start,
		[
			["prepare", ["▸ Compiling sections → OpenTofu", `▸ ${project.provider.toUpperCase()} · ${project.region}`]],
			["plan", [`Plan: ${changeCount} resources to change`, "▸ Estimating cost · Infracost"]],
			["verify", ["▸ Verifying plan · elench", "✓ Plan complete"]],
		],
		"succeeded",
	);
}

/** The streamed log lines for a successful DEPLOY job on `runner`, from `start`; `signed` when it sealed a signed receipt. */
export function deployLog(project: ProjectSpec, runner: string, signed: boolean, start: Date): string[] {
	const c = project.components;
	return phasedLog(
		start,
		[
			["prepare", [`✓ queued job · runner ${runner}`]],
			["verify", ["▸ Re-checking the plan digest · elench", "✓ Checks passed"]],
			["apply", [`✓ ${c.cluster.name} · ${c.cluster.version}`, "✓ cni ready · nodes Ready", "✓ helm_release.argocd"]],
			[
				"configure",
				[
					"✓ argocd: Applications Healthy + Synced",
					signed ? "✓ evidence receipt sealed · ed25519" : "▸ evidence receipt sealed · not signed (no signing key on this runner)",
					"✓ Apply complete",
				],
			],
		],
		"succeeded",
		120,
	);
}

/**
 * The streamed log lines for a DEPLOY a check stopped before it applied anything, from `start`. The
 * failure is an `error:` line, which the Log tab's "Go to line" finds (lib/jobs/log-phases.ts).
 */
export function stoppedLog(project: ProjectSpec, error: string, start: Date): string[] {
	return phasedLog(
		start,
		[
			["prepare", ["✓ queued job · runner demo-runner-eu-1", `▸ ${project.provider.toUpperCase()} · ${project.region}`]],
			["plan", ["Plan: 1 to add, 0 to change, 0 to destroy."]],
			["verify", ["▸ Verifying plan · elench", `error: ${error}`, "✗ Deploy stopped before apply"]],
		],
		"failed",
	);
}
