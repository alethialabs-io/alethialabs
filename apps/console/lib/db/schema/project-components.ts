// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Per-Project component tables. All reference projects(project_id) ON DELETE CASCADE and carry an
// environment_id (the environment of the project they configure) — singletons are UNIQUE on
// (project_id, environment_id), multi-component tables UNIQUE on (project_id, environment_id, name).
// So each environment owns an independent set of components; the composite/unique index also serves
// project_id lookups, so no extra FK index.

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	numeric,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import type {
	AddOnValues,
	ArgocdSyncStatus,
	AuditChanges,
	ChartValuePathMap,
	ChartWorkloadConfig,
	ChartWorkloadRendered,
	ClusterProviderConfig,
	DatabaseProviderConfig,
	DetectedService,
	DnsProviderConfig,
	GitopsBumpRecord,
	IacScanReport,
	IacVarValues,
	NodeSize,
	HelmRegistryProviderConfig,
	CacheProviderConfig,
	NosqlProviderConfig,
	ObservabilityProviderConfig,
	ProviderOutputs,
	QueueProviderConfig,
	TopicProviderConfig,
	RegistryProviderConfig,
	ScanStatus,
	SecretsProviderConfig,
	ServiceAutoscale,
	ServiceBuild,
	ServiceContractProbe,
	ServiceDisruptionBudget,
	ServiceEnvVar,
	ServicePort,
	ServiceProbe,
	ServiceResources,
	ServiceSource,
	StagedChangePayload,
	StorageProviderConfig,
	VerifyReport,
} from "@/types/jsonb.types";
import {
	addonMode,
	auditAction,
	cacheEngine,
	changeOp,
	chartWorkloadKind,
	componentStatus,
	gitCredentialMethod,
	gitCredentialPurpose,
	nodeCapacityType,
	nosqlCapacityMode,
	nosqlKeyType,
	nosqlTableType,
	serviceBindingFacet,
	serviceBindingKind,
	serviceWorkloadType,
	topicSubscriptionProtocol,
} from "./enums";
import { gitInstallationRepos } from "./git-app";
import { cloudIdentities } from "./identities";
import { projectEnvironments } from "./project-environments";
import { projectFabrics } from "./project-fabrics";
import { projects } from "./projects";

const projectRef = () =>
	uuid()
		.notNull()
		.references(() => projects.id, { onDelete: "cascade" });
// Per-resource cloud placement (the "versatile model"): each component may name
// its own cloud identity instead of inheriting the project's primary one. NULL means
// "inherit projects.cloud_identity_id". on delete set null so removing an identity
// just re-inherits rather than cascading the component away.
const ownerRef = () =>
	uuid().references(() => cloudIdentities.id, { onDelete: "set null" });
// Environment scope — each component row belongs to ONE environment of the project, so a
// project's environments hold independent config. Nullable during the transition (the
// programmables.sql backfill attaches existing rows to the project's default env); the app
// always sets it. ON DELETE CASCADE so deleting an environment removes its component rows.
const envRef = () =>
	uuid().references(() => projectEnvironments.id, { onDelete: "cascade" });
const cost = () => numeric({ precision: 12, scale: 2, mode: "number" });
const ts = () => timestamp({ withTimezone: true }).defaultNow().notNull();

// ── Tenancy (#4116) ───────────────────────────────────────────────────────────────
//
// Every project-bearing table in this file carries `org_id` — the org that owns its project. It is
// a DENORMALIZED copy of `projects.org_id`, and a copy that can drift is worse than no column, so
// the app never writes it. Three things in the database keep it equal to the parent, and each is
// named here because each is what a reader would otherwise have to take on trust:
//
//   1. `derive_component_org_id()` (programmables.sql) — a BEFORE INSERT OR UPDATE OF project_id,
//      org_id trigger on every table below. It OVERWRITES `org_id` from `projects.org_id` on every
//      insert and every move between projects, whatever the caller supplied, and raises when there
//      is nothing to derive. It runs with definer rights so the value is the parent's real org,
//      never the subset of `projects` the caller's RLS happens to show.
//   2. `propagate_project_org_id()` (programmables.sql) — an AFTER UPDATE OF org_id trigger on
//      `projects` that rewrites every child row, so a project changing org cannot strand them.
//   3. The `<table>_org_id_nn` CHECK below — so no path that skips the triggers (a replica-mode
//      session, a disabled trigger) can leave a row with no tenant at all.
//
// The column is NULLABLE in the drizzle type on purpose: that is what keeps `org_id` optional in
// every `$inferInsert` (the trigger fills it), and the CHECK is what makes NULL unstorable.
// `topic_subscriptions`, `cluster_admins`, `service_bindings` and `service_binding_injections` carry
// no `project_id` and still take their tenancy through their parent row; `audit_log` is an audit
// trail, not a component, and keeps its own user-scoped policies.
const tenantOrg = () => uuid();
/** The storage-level "every component row has a tenant" guarantee for one table (see above). */
const tenantOrgRequired = (table: string, orgId: AnyPgColumn) =>
	check(`${table}_org_id_nn`, sql`${orgId} IS NOT NULL`);

// ── Singletons (1:1 per project environment) ────────────────────────────────────

export const projectNetwork = pgTable(
	"project_network",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		provision_network: boolean().default(true).notNull(),
		network_id: text(),
		// Brownfield (existing-VPC) subnet selection: the native subnet ids the user
		// picked from cloud inventory (#1352). Empty = auto-discover (today's behaviour),
		// so it stays backward compatible. Consumed per-cloud via ProviderTfvars /
		// deploy.go rather than guessing every subnet in the VPC.
		subnet_ids: text().array().default([]),
		cidr_block: text().default("10.0.0.0/16"),
		single_nat_gateway: boolean().default(true),
		allowed_cidr_blocks: text().array().default([]),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_network", t.org_id),
		unique("project_network_project_id_environment_id_key").on(
			t.project_id,
			t.environment_id,
		),
	],
);

export const projectCluster = pgTable(
	"project_cluster",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		// The environment that OWNS this cluster row. For a `dedicated` placement this is the env
		// itself (env↔Fabric 1:1, the legacy env=cluster shape). For a shared Fabric the owning env is
		// the `dedicated`/first env that provisioned it; `namespace`/`vcluster` envs placed on the same
		// Fabric have NO cluster row of their own and resolve the shared cluster via `fabric_id`
		// (see lib/queries/cluster-for-env.ts). Kept populated so transitional env-keyed readers work.
		environment_id: envRef(),
		// The Fabric (infra unit) this cluster realizes — the AUTHORITATIVE key for the cluster in the
		// decoupled env-model. A Fabric has at most one cluster (enforced by the partial unique below),
		// shared by every environment placed on it. Nullable only for legacy rows the programmables.sql
		// backfill hasn't linked yet (#836 seam); the app always sets it. ON DELETE SET NULL.
		fabric_id: uuid().references(() => projectFabrics.id, { onDelete: "set null" }),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// No cloud-specific defaults: the provider mapper resolves the K8s version /
		// node instance types per cloud at provision time (the form supplies explicit
		// values for a chosen provider).
		cluster_version: text(),
		// Cloud-indifferent node capability ({vcpu, memory_gb}); the Go resolver maps it to
		// the nearest per-provider instance type at provision time — but ONLY when instance_types
		// is empty (packages/core/cloud/resolve.go). Writers keep the two exclusive: setting one
		// clears the other (lib/cloud-providers/node-sizing.ts, #5267).
		node_size: jsonb().$type<NodeSize>(),
		// Concrete provider SKUs. A non-empty list WINS over node_size at provision time.
		instance_types: text().array(),
		node_min_size: integer().default(2),
		node_max_size: integer().default(5),
		node_desired_size: integer().default(2),
		// The node pool's purchase option (#5266): `on_demand`, `spot`, or NULL = the template default
		// (ON_DEMAND since #5266). Carried onto the snapshot only when set. Clusters provisioned while
		// the aws default was SPOT were pinned to `spot` by migration 0156, so the default's change
		// replaced none of their node groups.
		capacity_type: nodeCapacityType(),
		// Worker-node root disk size (GB). NULL → the per-cloud template default applies
		// (EKS 50 / GKE 50 / AKS 100). Maps to eks_disk_size / gke_disk_size_gb / aks_disk_size_gb.
		node_disk_size_gb: integer(),
		provider_config: jsonb().$type<ClusterProviderConfig>().default({}),
		cluster_name: text(),
		cluster_endpoint: text(),
		argocd_url: text(),
		// Provider-specific resource identifiers (ARN/KMS/… on AWS) — cloud-agnostic.
		provider_outputs: jsonb().$type<ProviderOutputs>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_cluster", t.org_id),
		// Legacy per-env uniqueness. KEPT during the transition: the generic CLI singleton upsert
		// (lib/cli/project-components.ts) and the createProject insert still name this composite as
		// their conflict target. A `dedicated` env owns its Fabric 1:1, so this stays 1 row per env.
		unique("project_cluster_project_id_environment_id_key").on(
			t.project_id,
			t.environment_id,
		),
		// The shared-cluster invariant: a Fabric realizes at most ONE cluster, shared by every env
		// placed on it. Partial (WHERE fabric_id IS NOT NULL) so legacy un-backfilled rows are exempt.
		// This is what makes `namespace`/`vcluster` placement a real tenant-on-a-shared-cluster model
		// rather than a second full cluster.
		uniqueIndex("project_cluster_fabric_id_key")
			.on(t.fabric_id)
			.where(sql`${t.fabric_id} is not null`),
	],
);

// A cluster's day-2 admins — the sole source since the contract phase dropped the
// project_cluster.cluster_admins JSONB. `groups` is a real text[] column; `ordinal` preserves author
// order so buildConfigSnapshot and the CLI config read (both via lib/db/normalized-reads.ts) re-embed
// a byte-identical array. Tenancy flows through the parent
// cluster → project (join-through RLS in programmables.sql). ON DELETE CASCADE: clearing the cluster
// drops its admins.
export const clusterAdmins = pgTable(
	"cluster_admins",
	{
		id: uuid().primaryKey().defaultRandom(),
		cluster_id: uuid()
			.notNull()
			.references(() => projectCluster.id, { onDelete: "cascade" }),
		username: text().notNull(),
		groups: text()
			.array()
			.notNull()
			.default(sql`'{}'::text[]`),
		ordinal: integer().notNull(),
		created_at: ts(),
	},
	(t) => [index("cluster_admins_cluster_id_idx").on(t.cluster_id)],
);

export const projectDns = pgTable(
	"project_dns",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		enabled: boolean().default(false).notNull(),
		// Pluggable provider selector (connectors.slug). NULL / "native" = the cluster
		// cloud's native DNS (Route 53 / Cloud DNS / Azure DNS).
		provider: text(),
		zone_id: text(),
		domain_name: text(),
		managed_certificate: boolean().default(false),
		waf_enabled: boolean().default(false),
		provider_config: jsonb().$type<DnsProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_dns", t.org_id),
		unique("project_dns_project_id_environment_id_key").on(
			t.project_id,
			t.environment_id,
		),
	],
);

// Observability component — no cloud-native default today; provider chooses the
// backend (datadog / grafana). Singleton per project environment like DNS.
export const projectObservability = pgTable(
	"project_observability",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		enabled: boolean().default(false).notNull(),
		provider: text(),
		provider_config: jsonb().$type<ObservabilityProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_observability", t.org_id),
		unique("project_observability_project_id_environment_id_key").on(
			t.project_id,
			t.environment_id,
		),
	],
);

// Marketplace add-ons — free OSS apps (Grafana, Loki, Vault, …) the cluster comes up with,
// deployed as ArgoCD Helm Applications. One row per enabled catalog add-on per environment
// (UNIQUE on (project_id, environment_id, addon_id)). `addon_id` references the code catalog
// (lib/addons/catalog.ts), NOT a DB enum, so the catalog grows without a migration. Health +
// sync_status are read back from ArgoCD after deploy. Multi-component (1:N per env) like the
// databases/caches tables.
export const projectAddons = pgTable(
	"project_addons",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		// Catalog id (lib/addons/catalog.ts) — e.g. "kube-prometheus-stack" — for source='catalog'.
		// For source='byo' it's a per-env slug for the user's chart (e.g. its release name). Not a
		// DB enum. UNIQUE per env either way.
		addon_id: text().notNull(),
		// 'catalog' = a marketplace OSS chart (chart coords come from the code catalog); 'byo' = the
		// customer's OWN Helm chart pulled from a connected git repo (chart_repo=git URL, chart_path
		// = the chart dir within it, version = git ref). Governs which resolver builds the install spec.
		source: text().default("catalog").notNull(),
		// The chart directory within the git repo for source='byo' (e.g. "charts/payments"). NULL for
		// catalog add-ons (their chart lives in a Helm registry).
		chart_path: text(),
		// For source='byo': the git repo URL that holds the chart (ArgoCD clones it). NULL for catalog.
		chart_repo: text(),
		// For source='byo': the projectGitCredentials row (purpose='applications') used to clone the
		// chart repo. NULL = the runner's git-token route answers: the GitHub App installation for a
		// github.com repo, the owner's OAuth link for GitLab and Bitbucket, or none for a public repo.
		git_credential_id: uuid().references(() => projectGitCredentials.id, {
			onDelete: "set null",
		}),
		enabled: boolean().default(true).notNull(),
		mode: addonMode().default("managed").notNull(),
		// Chart version override; NULL = the catalog's pinned default.
		version: text(),
		// The user's tuned knobs (validated per add-on by its Zod configSchema), or a raw
		// Helm-values override in gitops mode.
		values: jsonb().$type<AddOnValues>().default({}),
		// Raw Helm-values YAML the user typed (Advanced) — deep-merged on top of the schema
		// knobs at resolve time (highest precedence). NULL = none.
		values_yaml: text(),
		namespace: text(),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		// ArgoCD Application health read back after deploy: Healthy | Progressing | Degraded |
		// Missing | Unknown. NULL until the first post-deploy read.
		health: text(),
		// ArgoCD sync state: Synced | OutOfSync | Unknown.
		sync_status: text().$type<ArgocdSyncStatus>(),
		last_synced_at: timestamp({ withTimezone: true }),
		// When a read-back FIRST saw this add-on's Application in a running state (Healthy,
		// Progressing, Degraded or Suspended) — set once by recordAddonHealth, never cleared (#6541).
		// `health` is the CURRENT state and a drift scan rewrites it to Unknown for an Application it
		// cannot find (after a re-provision, say); this is the sticky "the chart has run in this
		// environment" the BYO admission decision reads (lib/addons/byo-admission.ts). Backfilled by
		// its migration from rows whose health was a running state.
		first_observed_running_at: timestamp({ withTimezone: true }),
		// BYO chart-safety scan (source='byo'): the elench verify.Report over the chart's rendered
		// manifests (helm template → EvaluateManifests), its lifecycle, and when it last ran.
		scan_status: text().$type<ScanStatus>().default("unscanned").notNull(), // unscanned | scanning | done | failed
		scan_report: jsonb().$type<VerifyReport>(),
		scanned_at: timestamp({ withTimezone: true }),
		// GitOps mode only: the pull request Alethia opened in the apps repo to move this add-on's
		// seeded `spec.source.targetRevision` to a newer chart (#6549), so the Deploy tab and the card
		// can link to it and a second click finds it instead of opening another. NULL = none offered.
		gitops_bump: jsonb().$type<GitopsBumpRecord>(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_addons", t.org_id),
		unique("project_addons_project_id_environment_id_addon_id_key").on(
			t.project_id,
			t.environment_id,
			t.addon_id,
		),
	],
);

export const projectRepositories = pgTable(
	"project_repositories",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		apps_destination_repo: text(),
		// Subdirectory of apps_destination_repo that ArgoCD syncs for THIS environment —
		// the per-tier Kustomize overlay (e.g. "overlays/dev"). Nullable with no default,
		// deliberately: the runner contract is `apps_path,omitempty` where empty means the
		// repository root, so the key must be able to be ABSENT from the config snapshot.
		// A `.default("").notNull()` here (the scan_path / iac_sources.path precedent) would
		// put the key on every snapshot and break byte-identity for existing deploys.
		apps_path: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_repositories", t.org_id),
		unique("project_repositories_project_id_environment_id_key").on(
			t.project_id,
			t.environment_id,
		),
	],
);

// Source repos scanned to infer the project (1:N — a project may aggregate several
// repos, and a monorepo yields per-service entries). Distinct from projectRepositories,
// which is the single GitOps *destination* (apps_destination_repo) ArgoCD deploys from.
export const projectSourceRepos = pgTable(
	"project_source_repos",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		repo_url: text().notNull(),
		// Branch/tag/sha; NULL = the repo's default branch.
		ref: text(),
		// Subpath scanned within the repo; "" = root. Lets one monorepo attach multiple
		// times (once per service subtree) under distinct scan paths.
		scan_path: text().default("").notNull(),
		// Monorepo-aware services detected at scan time (path + name + runtime/port).
		services: jsonb().$type<DetectedService[]>().default([]),
		// Optional per-repo git credential (project_git_credentials.id) for a private repo;
		// NULL = public / inherit. Soft reference (matches provider_identity_id's pattern).
		git_credential_id: uuid(),
		// The GitHub App repository this source is reached through (git wave §4.8), so a scan or a
		// re-scan on push reads it with an installation token; NULL = reached without the App.
		installation_repo_id: uuid().references((): AnyPgColumn => gitInstallationRepos.id, {
			onDelete: "set null",
		}),
		// The commit the last scan read; a push whose head equals it needs no re-scan.
		last_scanned_sha: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_source_repos", t.org_id),
		check(
			"project_source_repos_last_scanned_sha_commit",
			sql`${t.last_scanned_sha} IS NULL OR ${t.last_scanned_sha} ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'`,
		),
		unique(
			"project_source_repos_project_env_repo_path_key",
		).on(t.project_id, t.environment_id, t.repo_url, t.scan_path),
	],
);

// Bring-your-own IaC (E3): a git repo holding an OpenTofu ROOT MODULE attached to a project
// environment. When an enabled row exists (and the flag is on), that environment's
// PLAN/DEPLOY/DESTROY/DETECT_DRIFT jobs run the customer's module instead of the built-in
// per-cloud template (v1 = REPLACE mode). Patterned on projectSourceRepos (repo coords) +
// the BYO columns of projectAddons (git credential + scan lifecycle). Singleton per env for
// v1 (UNIQUE(project_id, environment_id)); `name` exists so multi-stack can relax that later.
export const projectIacSources = pgTable(
	"project_iac_sources",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		// The environment the source was attached THROUGH (informational). Ownership moved to the
		// Fabric in #839 — the single-stack ceiling + snapshot resolution key on `fabric_id`, not this.
		environment_id: envRef(),
		// #839: the Fabric (infra unit) this BYO-IaC module belongs to — the single-stack ceiling is
		// per-Fabric (one source per Fabric, shared by every env placed on it). NULLABLE during the
		// transition: the programmables.sql backfill sets it from the env's `fabric_id` (every env has
		// one post-#836) and the app sets it on every attach going forward.
		fabric_id: uuid().references(() => projectFabrics.id, { onDelete: "cascade" }),
		// Stack name — reserved for future multi-stack support; v1 always 'default'.
		name: text().default("default").notNull(),
		repo_url: text().notNull(),
		// Branch/tag to scan; NULL = the repo's default branch.
		ref: text(),
		// Root-module directory within the repo; "" = repo root.
		path: text().default("").notNull(),
		// The commit pinned by the last successful IAC_SCAN — provisioning checks out THIS
		// sha (never the moving ref), so what was scanned is exactly what applies (TOCTOU
		// protection). NULL until the first successful scan; provisioning is gated on it.
		commit_sha: text(),
		// The commit a successful DEPLOY actually applied (the module that created live
		// state). Set by finalizeDeployment on DEPLOY success, cleared on DESTROY success.
		// DESTROY tears down THIS commit's module (not a newer unpinned re-scan), and detach
		// is blocked while it is set (the env holds live BYO infra).
		deployed_commit_sha: text(),
		// The projectGitCredentials row (purpose='infrastructure') used to clone the repo.
		// NULL = the runner's git-token route answers: the GitHub App installation for a github.com
		// repo, the owner's OAuth link for GitLab and Bitbucket, or none for a public repo.
		git_credential_id: uuid().references(() => projectGitCredentials.id, {
			onDelete: "set null",
		}),
		// Customer-supplied NON-SECRET tfvars for the root module (scalars only).
		var_values: jsonb().$type<IacVarValues>().default({}),
		enabled: boolean().default(true).notNull(),
		// IaC-safety scan lifecycle: unscanned | scanning | done | failed (projectAddons pattern).
		scan_status: text().$type<ScanStatus>().default("unscanned").notNull(),
		scan_report: jsonb().$type<IacScanReport>(),
		scanned_at: timestamp({ withTimezone: true }),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_iac_sources", t.org_id),
		// #839: the single-stack ceiling is now per-Fabric (one BYO-IaC source per Fabric). For a
		// `dedicated` placement (env owns its Fabric 1:1) this is equivalent to the old per-env ceiling;
		// for a shared placement, co-Fabric envs share the one source. Nullable fabric_id → NULLs are
		// distinct in the momentary window before the programmables backfill fills them.
		unique("project_iac_sources_project_id_fabric_id_key").on(
			t.project_id,
			t.fabric_id,
		),
	],
);

// ── Multi (1:N per project environment, UNIQUE on (project_id, environment_id, name)) ──

export const projectDatabases = pgTable(
	"project_databases",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// Cloud-indifferent engine family ("postgres" | "mysql") — the Go resolver maps it
		// to the cloud's managed DB (Aurora / Cloud SQL / Azure DB) at provision time.
		engine_family: text(),
		// Legacy concrete provider engine (e.g. "aurora-postgresql"); kept for back-compat
		// — the resolver falls back to it when engine_family is unset.
		engine: text(),
		engine_version: text(),
		// Provider-neutral instance sizing. NULL → template default. Maps to
		// rds_instance_type (AWS) / cloud_sql_tier (GCP) / azure_db_sku_name (Azure).
		instance_class: text(),
		min_capacity: numeric({ precision: 6, scale: 2, mode: "number" }).default(0.5),
		max_capacity: numeric({ precision: 6, scale: 2, mode: "number" }).default(4),
		// Cloud-indifferent in-cluster sizing; used by compute-only clouds (e.g. Hetzner,
		// where a database node deploys as a CloudNativePG cluster instead of a managed
		// service): persistent-volume size in GiB and instance count. NULL → the in-cluster
		// mapper's defaults stay authoritative (10Gi / 1 instance).
		storage_gb: integer(),
		replicas: integer(),
		port: integer().default(5432),
		backup_retention_days: integer().default(7),
		iam_auth: boolean().default(false),
		endpoint: text(),
		reader_endpoint: text(),
		// Provider-specific database knobs the typed columns above do not model, passed
		// through to the template variables by name (mergeProviderConfig). Databases were
		// the last multi-instance component table without this, which is why a knob like
		// the CloudWatch log-export set had to be hardcoded in Go.
		provider_config: jsonb().$type<DatabaseProviderConfig>().default({}),
		// Provider-specific resource identifiers (cluster ARN/identifier, credential
		// secret refs, KMS key on AWS) — cloud-agnostic JSONB.
		provider_outputs: jsonb().$type<ProviderOutputs>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_databases", t.org_id),
		unique("project_databases_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

export const projectCaches = pgTable(
	"project_caches",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		engine: cacheEngine().default("redis"),
		// Engine version. NULL → template default (Redis 7.1 / Memorystore REDIS_7_0 /
		// Azure 6). Maps to redis_engine_version / memorystore_redis_version / azure_cache_redis_version.
		engine_version: text(),
		// Provider-neutral: the mapper picks the cloud's cache node type/SKU.
		// Cloud-indifferent size in GB; the Go resolver maps it to the nearest provider cache
		// SKU. Legacy concrete node_type below is the resolver's fallback.
		memory_gb: numeric({ precision: 8, scale: 2, mode: "number" }),
		// Cloud-indifferent in-cluster sizing; used by compute-only clouds (e.g. Hetzner,
		// where a cache node deploys as a Valkey chart): persistent-volume size in GiB.
		// NULL → the in-cluster mapper falls back to memory_gb, then its default (8Gi).
		storage_gb: integer(),
		node_type: text(),
		num_cache_nodes: integer().default(1),
		multi_az: boolean().default(false),
		allowed_cidr_blocks: text().array().default([]),
		// Per-cloud cache knobs the typed columns above do not model (redis_*/valkey_*,
		// memorystore_*, azure_cache_*, kvstore_*), passed through to the template by name —
		// the same contract project_databases has carried since the keyless work. Caches and
		// topics were the two array kinds with no such column, so nothing typed here could
		// ever reach a declared template variable.
		provider_config: jsonb().$type<CacheProviderConfig>().default({}),
		endpoint: text(),
		// Redis/ElastiCache exposes a separate reader endpoint; the deploy finalizer
		// persists it. Missing from the original vine_caches table (the write silently
		// failed) — added during the Drizzle migration per the fix-as-you-go rule.
		reader_endpoint: text(),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_caches", t.org_id),
		unique("project_caches_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

export const projectQueues = pgTable(
	"project_queues",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		ordered: boolean().default(false),
		// Cloud-indifferent in-cluster sizing; used by compute-only clouds (e.g. Hetzner,
		// where a queue node deploys as a RabbitMQ chart): persistent-volume size in GiB.
		// NULL → the in-cluster mapper's default stays authoritative (8Gi).
		storage_gb: integer(),
		// Cross-cloud: SQS visibility ≈ Azure lock_duration ≈ Pub/Sub ack deadline.
		visibility_timeout: integer().default(30),
		message_retention: integer().default(345600),
		// Provider-specific queue knobs (SQS delay_seconds — no Azure/GCP equivalent).
		provider_config: jsonb().$type<QueueProviderConfig>().default({}),
		// Connection endpoint written back by the deploy finalizer. Databases + caches have had
		// these since day one; queues never did, so an in-cluster RabbitMQ (Hetzner, where a queue
		// deploys as an ArgoCD Application rather than a managed cloud resource) had nowhere to
		// record its Service DNS name. `provider_outputs.secret_ref` carries a REFERENCE to the
		// credential Secret ("<namespace>/<name>") — never the credential itself (#427).
		endpoint: text(),
		provider_outputs: jsonb().$type<ProviderOutputs>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_queues", t.org_id),
		unique("project_queues_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

export const projectTopics = pgTable(
	"project_topics",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// Per-cloud topic knobs (SNS / Pub/Sub / Service Bus / MNS), passed through by name.
		provider_config: jsonb().$type<TopicProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_topics", t.org_id),
		unique("project_topics_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

// A topic's delivery subscriptions — the sole source since the contract phase dropped the
// project_topics.subscriptions JSONB (the finite `protocol` is a real enum column + `topic_id` gives
// FK integrity). `ordinal` preserves author order, so buildConfigSnapshot (which reads these back via
// lib/db/normalized-reads.ts) re-embeds a byte-identical array.
// Tenancy flows through the parent topic → project (join-through RLS in programmables.sql, like the
// support-case child tables). ON DELETE CASCADE: clearing a topic drops its subscriptions.
export const topicSubscriptions = pgTable(
	"topic_subscriptions",
	{
		id: uuid().primaryKey().defaultRandom(),
		topic_id: uuid()
			.notNull()
			.references(() => projectTopics.id, { onDelete: "cascade" }),
		protocol: topicSubscriptionProtocol().notNull(),
		endpoint: text().notNull(),
		ordinal: integer().notNull(),
		created_at: ts(),
	},
	(t) => [index("topic_subscriptions_topic_id_idx").on(t.topic_id)],
);

export const projectNosqlTables = pgTable(
	"project_nosql_tables",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		table_type: nosqlTableType().default("standard"),
		partition_key: text().notNull(),
		partition_key_type: nosqlKeyType().default("S"),
		sort_key: text(),
		sort_key_type: nosqlKeyType(),
		capacity_mode: nosqlCapacityMode().default("on_demand"),
		point_in_time_recovery: boolean().default(true),
		global_replicas: text().array().default([]),
		provider_config: jsonb().$type<NosqlProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_nosql_tables", t.org_id),
		unique("project_nosql_tables_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

export const projectContainerRegistries = pgTable(
	"project_container_registries",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// Pluggable provider selector (connectors.slug). NULL / "native" = the
		// cluster cloud's native registry (ECR / Artifact Registry / ACR).
		provider: text(),
		repository_url: text(),
		// Cross-cloud registry switches. They lived in provider_config, which was a misfiling: all
		// four managed clouds show them, so they are cross-cloud settings like storage's
		// `encryption_enabled` below, not per-provider knobs. Typed columns because the offer-parity
		// carrier probe can only follow a TYPED Go struct field — a value read out of an untyped
		// `provider_config` map traces to nothing, so a landed fix would have been indistinguishable
		// from an unfixed gap (#1811).
		//
		// Both DEFAULT TRUE, and that is load-bearing rather than taste: the AWS template already
		// defaults to IMMUTABLE + scan-on-push, so carrying a `?? false` canvas default would
		// DOWNGRADE every existing repository to MUTABLE and switch scanning off on the next apply.
		immutable_tags: boolean().default(true),
		vulnerability_scanning: boolean().default(true),
		// Remaining provider-specific knobs (pluggable registry host, cross-account references).
		provider_config: jsonb().$type<RegistryProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_container_registries", t.org_id),
		unique("project_container_registries_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

// Private chart-repo (helm_registry connector) selected per project/environment. Mirrors
// projectContainerRegistries, but has NO cloud-native form and thus no `repository_url`
// output column — its downstream artifact is an ArgoCD repository-credential Secret (seeded
// by the runner via ConnectorCredentialFor("helm_registry", provider)), not a dockerconfigjson
// pull secret. `provider` = the chosen connectors.slug; the non-secret repo URL/host lives in
// provider_config, the username/password/token in connector_credentials (never on the snapshot).
export const projectHelmRegistries = pgTable(
	"project_helm_registries",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// Pluggable provider selector (connectors.slug) — no cloud-native form for helm.
		provider: text(),
		// Provider-specific non-secret knobs (repo_url / registry_host) — neutral JSONB.
		provider_config: jsonb().$type<HelmRegistryProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_helm_registries", t.org_id),
		unique("project_helm_registries_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

export const projectSecrets = pgTable(
	"project_secrets",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// Pluggable provider selector (connectors.slug). NULL / "native" = the
		// cluster cloud's native secrets store (Secrets Manager / Secret Manager / Key Vault).
		provider: text(),
		generate: boolean().default(true),
		length: integer().default(32),
		special_chars: boolean().default(true),
		// Pluggable-provider knobs (Vault mount_path / kv_version) — neutral JSONB.
		provider_config: jsonb().$type<SecretsProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_secrets", t.org_id),
		unique("project_secrets_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

export const projectStorageBuckets = pgTable(
	"project_storage_buckets",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		versioning: boolean().default(false),
		// Cross-cloud: whether at-rest encryption is on. The specific algorithm
		// (AES256 / aws:kms / CMEK …) is a provider-specific knob in provider_config.
		encryption_enabled: boolean().default(true),
		public_access: boolean().default(false),
		cors_origins: text().array().default([]),
		provider_config: jsonb().$type<StorageProviderConfig>().default({}),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_storage_buckets", t.org_id),
		unique("project_storage_buckets_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
	],
);

// A first-class application workload on the cluster (W1 — the north-star service model). Unlike the
// infra kinds above, a service is the customer's own code: built from a repo (Dockerfile → image in
// W2) or a prebuilt image, run as a Deployment/Job/CronJob/StatefulSet. Infra-binding edges
// (service→db/cache/secret) are W3; secret env-from is W4. The runner turns these into k8s manifests.
export const projectServices = pgTable(
	"project_services",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		name: text().notNull(),
		// Per-resource cloud placement — NULL inherits projects.cloud_identity_id / region.
		cloud_identity_id: ownerRef(),
		region: text(),
		// Workload type: deployment (default) | job | cronjob | statefulset. pgEnum-backed so the
		// column can't drift from the service form fragment's `type` union.
		type: serviceWorkloadType().default("deployment").notNull(),
		// Where the image comes from — {kind:"repo",repo_url,path} | {kind:"image",image}.
		source: jsonb().$type<ServiceSource>().notNull(),
		// Build config when source.kind === "repo" (Dockerfile/context); NULL for a prebuilt image.
		build: jsonb().$type<ServiceBuild>(),
		// Plain environment variables (secret env-from is W4).
		env: jsonb().$type<ServiceEnvVar[]>().default([]).notNull(),
		// W3 bindings (service→database/cache/queue/secret edges + injected env) live in the
		// service_bindings child table — the JSONB column was dropped in the contract phase (#1426).
		// Container ports the workload exposes.
		ports: jsonb().$type<ServicePort[]>().default([]).notNull(),
		replicas: integer().default(2).notNull(),
		// Compute requests/limits (k8s quantity strings, e.g. "100m"/"128Mi"); NULL → template defaults.
		resources: jsonb().$type<ServiceResources>(),
		// Readiness/liveness probe; NULL = none.
		probe: jsonb().$type<ServiceProbe>(),
		// The design contract's service fields (#10680, stored by #10798). Every one is nullable and
		// NULL means "not set" — the renderer's behaviour before the field existed — so no row is
		// backfilled. The CHECKs below restate the contract's closed rules; the design validator
		// (refineServiceContract) gives the sentence, these make a row that skipped it impossible.
		// A cron job's schedule: five cron fields or one macro.
		schedule: text(),
		// A job's or cron job's retries before it is marked failed (Kubernetes backoffLimit); NULL = 6.
		retries: integer(),
		// Split health checks with timing; NULL falls back to the single `probe`.
		readiness_probe: jsonb().$type<ServiceContractProbe>(),
		liveness_probe: jsonb().$type<ServiceContractProbe>(),
		// A long-running service's PodDisruptionBudget; NULL = the renderer's default (1).
		disruption_budget: jsonb().$type<ServiceDisruptionBudget>(),
		// A long-running service's CPU autoscaler; NULL = a fixed `replicas` count.
		autoscale: jsonb().$type<ServiceAutoscale>(),
		// Whether the service answers on the internet at its own HTTPS hostname (DECISIONS SL-D19:
		// private by default, public is a switch per service; #10685). Migration 0242 backfilled it
		// true for every service whose environment already had a domain, so no hostname that answered
		// before the column existed is taken away. A design save carries it forward by service name
		// when the input leaves it out (lib/projects/service-exposure.ts).
		public: boolean().default(false).notNull(),
		// The DNS label the service answers on under the environment's domain; NULL means the
		// service's own name. Only a public service may hold one (CHECK below).
		hostname: text(),
		// W2 — the build's write-back slot (output column, like registries.repository_url):
		// the pushed image digest URI (e.g. "<acct>.dkr.ecr.<region>.amazonaws.com/<repo>@sha256:…")
		// persisted from a BUILD job's result. Distinct from `source` (the user's input);
		// never designed by the user, stripped from the form/design view.
		resolved_image: text(),
		status: componentStatus().default("PENDING").notNull(),
		status_message: text(),
		estimated_monthly_cost: cost(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_services", t.org_id),
		unique("project_services_project_id_environment_id_name_key").on(
			t.project_id,
			t.environment_id,
			t.name,
		),
		...serviceContractChecks(),
	],
);

/**
 * A CHECK body admitting NULL or a split probe the contract accepts: http|tcp, a port, an http path.
 * The conjunction is wrapped in `IS TRUE` because a missing key reads as SQL NULL, and a CHECK that
 * evaluates to NULL PASSES — without it `{"type":"http","port":80}` (no path) would be admitted.
 */
function serviceProbeCheck(column: "readiness_probe" | "liveness_probe") {
	return sql.raw(
		`${column} IS NULL OR (jsonb_typeof(${column}) = 'object'` +
			` AND ${column}->>'type' IN ('http', 'tcp')` +
			` AND jsonb_typeof(${column}->'port') = 'number'` +
			` AND (${column}->>'port')::numeric BETWEEN 1 AND 65535` +
			` AND (${column}->>'type' <> 'http' OR left(${column}->>'path', 1) = '/')) IS TRUE`,
	);
}

/**
 * The closed rules of the design contract's service fields, as CHECKs on project_services. Each JSONB
 * body ends in `IS TRUE` for the reason {@link serviceProbeCheck} gives: a missing key must refuse. What a
 * CHECK cannot say — "a cron job NEEDS a schedule", which would refuse rows saved before the field
 * existed — stays with the design validator alone.
 */
function serviceContractChecks() {
	return [
		check("project_services_retries_range", sql.raw("retries IS NULL OR retries BETWEEN 0 AND 10")),
		check(
			"project_services_schedule_cron",
			sql.raw(
				"schedule IS NULL OR (char_length(schedule) <= 128 AND schedule ~ " +
					"'^(@(yearly|annually|monthly|weekly|daily|hourly)|[0-9A-Za-z*?,/-]+( [0-9A-Za-z*?,/-]+){4})$')",
			),
		),
		check("project_services_schedule_cronjob_only", sql.raw("schedule IS NULL OR type = 'cronjob'")),
		check("project_services_retries_job_only", sql.raw("retries IS NULL OR type IN ('job', 'cronjob')")),
		check(
			"project_services_long_running_only",
			sql.raw("(disruption_budget IS NULL AND autoscale IS NULL) OR type NOT IN ('job', 'cronjob')"),
		),
		check("project_services_readiness_probe_shape", serviceProbeCheck("readiness_probe")),
		check("project_services_liveness_probe_shape", serviceProbeCheck("liveness_probe")),
		check(
			"project_services_disruption_budget_min",
			sql.raw(
				"disruption_budget IS NULL OR (jsonb_typeof(disruption_budget->'max_unavailable') = 'number'" +
					" AND (disruption_budget->>'max_unavailable')::numeric BETWEEN 1 AND 100) IS TRUE",
			),
		),
		check(
			"project_services_autoscale_bounds",
			sql.raw(
				"autoscale IS NULL OR (jsonb_typeof(autoscale->'min_replicas') = 'number'" +
					" AND jsonb_typeof(autoscale->'max_replicas') = 'number'" +
					" AND jsonb_typeof(autoscale->'cpu_target_percent') = 'number'" +
					" AND (autoscale->>'min_replicas')::numeric BETWEEN 1 AND 100" +
					" AND (autoscale->>'max_replicas')::numeric BETWEEN 1 AND 100" +
					" AND (autoscale->>'min_replicas')::numeric <= (autoscale->>'max_replicas')::numeric" +
					" AND (autoscale->>'cpu_target_percent')::numeric BETWEEN 10 AND 95) IS TRUE",
			),
		),
		// The contract's hostname rules (hostnameSchema, HOSTNAME_REQUIRES_PUBLIC_REASON): one DNS label,
		// and only on a public service.
		check(
			"project_services_hostname_label",
			sql.raw("hostname IS NULL OR hostname ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'"),
		),
		check("project_services_hostname_public_only", sql.raw("hostname IS NULL OR public")),
	];
}

// A workload DESCRIBED from a BYO Helm chart's rendered manifests (W5 Path A — Option B). The chart
// (a project_addons source='byo' row) stays the single DEPLOY UNIT — its ArgoCD Application deploys
// everything. These rows are read-mostly DESCRIPTIONS Alethia never renders or deploys itself: they
// are deliberately NOT project_services rows, so a described workload can never enter the deploy
// path (no double-deploy). One row per rendered workload (Deployment/StatefulSet/DaemonSet/CronJob/
// Job). `rendered` is refreshed verbatim on every CHART_SCAN; the user overlay (bindings/config/
// value_paths) is PRESERVED across re-scans. See management/spec/features/w5-path-a-byo-services.md.
export const projectChartWorkloads = pgTable(
	"project_chart_workloads",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		// The owning BYO chart addon (project_addons.id, source='byo') — the deploy unit. ON DELETE
		// CASCADE so detaching the chart removes its described workloads.
		addon_id: uuid()
			.notNull()
			.references(() => projectAddons.id, { onDelete: "cascade" }),
		// The rendered workload's metadata.name (unique within a chart addon).
		name: text().notNull(),
		// Which workload kind the manifest declared (normalized lowercase).
		workload_kind: chartWorkloadKind().notNull(),
		// The pure description extracted from `helm template` output — OVERWRITTEN wholesale on every
		// re-scan (it mirrors the chart, not the user).
		rendered: jsonb().$type<ChartWorkloadRendered>().notNull(),
		// W3 bindings (declared edges to backing resources) live in the service_bindings child table —
		// the JSONB column was dropped in the contract phase (#1426); service_bindings is preserved
		// across re-scans and each binding writes into the chart's values at deploy (Lane 2).
		// The user's editable overlay (v1: replicas + env), written back into the chart's values on
		// deploy. PRESERVED across re-scans.
		config: jsonb().$type<ChartWorkloadConfig>().default({}).notNull(),
		// Where each binding/config knob writes into the chart's values (logical knob → dot-path).
		// Auto-inferred at scan + user-overridable (Lane 2). PRESERVED across re-scans.
		value_paths: jsonb().$type<ChartValuePathMap>().default({}).notNull(),
		created_at: ts(),
		updated_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_chart_workloads", t.org_id),
		unique("project_chart_workloads_project_env_addon_name_key").on(
			t.project_id,
			t.environment_id,
			t.addon_id,
			t.name,
		),
	],
);

// W3 service→backing-resource bindings, normalized out of the JSONB `bindings` on BOTH
// project_services and project_chart_workloads. Polymorphic owner via two nullable FKs + an
// exactly-one CHECK (both ON DELETE CASCADE). `target_kind` is a real enum; `ordinal` preserves
// author order so buildConfigSnapshot re-embeds a byte-identical array. Tenancy flows through the
// owner → project (2-path join-through RLS in programmables.sql).
// BYO-IaC target fields (#824): `target_address` = the customer module's Terraform address, and the
// three `output_*` columns are the ServiceBinding.target.output_keys facet→output-name map. All
// nullable — a first-class component target leaves them NULL. (These complete the child table so a
// later contract PR can drop the JSONB `bindings` columns without losing BYO-IaC data.)
export const serviceBindings = pgTable(
	"service_bindings",
	{
		id: uuid().primaryKey().defaultRandom(),
		service_id: uuid().references(() => projectServices.id, {
			onDelete: "cascade",
		}),
		chart_workload_id: uuid().references(() => projectChartWorkloads.id, {
			onDelete: "cascade",
		}),
		target_kind: serviceBindingKind().notNull(),
		target_name: text().notNull(),
		target_address: text(),
		output_endpoint: text(),
		output_port: text(),
		output_credential_secret: text(),
		ordinal: integer().notNull(),
		created_at: ts(),
	},
	(t) => [
		// Exactly one owner: a binding belongs to a service XOR a chart workload.
		check(
			"service_bindings_one_owner_ck",
			sql`(${t.service_id} IS NOT NULL) <> (${t.chart_workload_id} IS NOT NULL)`,
		),
		index("service_bindings_service_id_idx").on(t.service_id),
		index("service_bindings_chart_workload_id_idx").on(t.chart_workload_id),
	],
);

// The env vars one binding injects — one row per {env ← facet of the bound resource}. `from_facet`
// is a real enum (endpoint/port are non-secret templated; the rest inject keylessly via ESO).
export const serviceBindingInjections = pgTable(
	"service_binding_injections",
	{
		id: uuid().primaryKey().defaultRandom(),
		binding_id: uuid()
			.notNull()
			.references(() => serviceBindings.id, { onDelete: "cascade" }),
		env: text().notNull(),
		from_facet: serviceBindingFacet().notNull(),
		ordinal: integer().notNull(),
		created_at: ts(),
	},
	(t) => [index("service_binding_injections_binding_id_idx").on(t.binding_id)],
);

export const projectGitCredentials = pgTable(
	"project_git_credentials",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		org_id: tenantOrg(),
		environment_id: envRef(),
		purpose: gitCredentialPurpose().notNull(),
		method: gitCredentialMethod().notNull(),
		provider_identity_id: uuid(),
		secret_ref: text(),
		created_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_git_credentials", t.org_id),
		check(
			"project_git_credentials_source_ck",
			sql`${t.provider_identity_id} IS NOT NULL OR ${t.secret_ref} IS NOT NULL`,
		),
	],
);

// Durable staging for canvas edits before they go live — the diff (desired graph vs the
// saved config) the Pending Changes bar reads. applyStagedChanges() writes them into the
// component tables + clears these rows; Deploy then provisions the target environment.
export const projectChanges = pgTable(
	"project_changes",
	{
		id: uuid().primaryKey().defaultRandom(),
		project_id: projectRef(),
		// The environment a change targets; NULL = project-level config (the default).
		environment_id: uuid().references(() => projectEnvironments.id, {
			onDelete: "cascade",
		}),
		user_id: uuid().notNull(),
		// The owning project's org — derived by the database, never by the app. See `tenantOrg`.
		org_id: tenantOrg(),
		// Canvas node kind (database, cache, cluster, …) the change applies to.
		component_type: text().notNull(),
		// Target component row for UPDATE/DELETE; NULL for CREATE.
		component_id: uuid(),
		op: changeOp().notNull(),
		// The desired component config for CREATE/UPDATE (a cloud-indifferent delta).
		payload: jsonb().$type<StagedChangePayload>(),
		created_at: ts(),
	},
	(t) => [
		tenantOrgRequired("project_changes", t.org_id),
		index("idx_project_changes_project").on(t.project_id),
	],
);

// Append-only audit trail (user-readable; runners write via the service role).
export const auditLog = pgTable(
	"audit_log",
	{
		id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		project_id: projectRef(),
		user_id: uuid().notNull(),
		action: auditAction().notNull(),
		component_type: text(),
		component_id: uuid(),
		changes: jsonb().$type<AuditChanges>(),
		created_at: ts(),
	},
	(t) => [index("idx_audit_log_project").on(t.project_id)],
);
