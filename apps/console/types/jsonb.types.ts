// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Typed JSONB shapes for the Drizzle schema's `.$type<>()` columns (lib/db/schema).
//
// A `Mirrors the Go X` comment below is a LOCK, not a note.
// `packages/core/jsonbmirror/jsonb_mirror_test.go` holds one committed fixture per mirrored
// interface and requires three sets to be equal: the interface's properties, the fixture's keys,
// and the Go struct's json tags. Adding, removing or renaming a property on either side alone
// turns that test red. The fixtures are hand-written — fix a failure by bringing the three into
// agreement, not by regenerating.
//
// Exactly three things in this file that name a Go type are NOT locked, and the test file lists
// the same three:
//   - the VALUES of `ArgocdHealthStatus` / `ArgocdSyncStatus` — ArgoCD's vocabulary is bare
//     string literals on the Go side, with no constant set to compare against;
//   - the VALUES of `GitopsStatusReport.mode` — `argocd.GitopsStatus.Mode` is a bare `string`;
//   - `HelmRegistryProviderConfig`, whose claim is about what the Go providers READ, not about a
//     struct's tags.
// Their FIELDS are still locked where an interface carries them. Every other string union here is
// checked against the Go constant block that defines it.

import type {
	AlertSeverity,
	BillingPlan,
	CloudProvider,
	EnvironmentStage,
	ProjectStatus,
	ServiceBindingFacet,
	ServiceBindingKind,
	TopicSubscriptionProtocol,
} from "@/lib/db/schema/enums";
// The compat report contract lives in its own file (types/compat.types) to keep the
// `wave:compat` scope disjoint; re-referenced here only for the ExecutionMetadata field.
import type { CompatReport } from "@/types/compat.types";
import type { TaxIdType } from "@/lib/billing/tax-ids";
import type { MentionType } from "@/lib/ai/mentions";
import type { InferredStack } from "@/lib/scanner/schema";

export type { ServiceBindingKind, ServiceBindingFacet };

// Per-domain JSONB shapes (beta seams, #10663): each domain declares its shapes in its own file under
// types/jsonb/, re-exported here so every import stays "@/types/jsonb.types". A new domain file is
// the one reason to edit this list.
export * from "./jsonb/events.types";
import type { EventChange, EventDetails } from "./jsonb/events.types";
import type { ActorKind, EventVia } from "@/lib/events/kinds";
export * from "./jsonb/deployments.types";
export * from "./jsonb/upgrades.types";
export * from "./jsonb/backups.types";
export * from "./jsonb/previews.types";

// ── Typed JSONB interfaces ─────────────────────────────────────────

/**
 * The `credential_source` block of a GCP Workload Identity Federation
 * `external_account` credential — the union of the file/url/aws/executable
 * source shapes Google's client library accepts. All fields optional: the
 * concrete subset present depends on the federation type.
 */
export interface WifCredentialSource {
	file?: string;
	url?: string;
	headers?: Record<string, string>;
	environment_id?: string;
	region_url?: string;
	regional_cred_verification_url?: string;
	executable?: { command: string; timeout_millis?: number; output_file?: string };
	format?: { type?: string; subject_token_field_name?: string };
}

/**
 * A GCP Workload Identity Federation credential config (the pasted
 * `external_account` JSON). Fields are optional because the value is parsed
 * from untrusted input and validated field-by-field in `parseWifConfig`.
 */
export interface WifCredentialConfig {
	type?: string;
	audience?: string;
	subject_token_type?: string;
	token_url?: string;
	token_info_url?: string;
	service_account_impersonation_url?: string;
	service_account_impersonation?: { token_lifetime_seconds?: number };
	credential_source?: WifCredentialSource;
	universe_domain?: string;
}

export interface CloudCredentials {
	// AWS
	role_arn?: string | null;
	external_id?: string | null;
	account_id?: string | null;
	// GCP (WIF)
	project_id?: string | null;
	project_number?: string | null;
	service_account_email?: string | null;
	wif_config?: WifCredentialConfig | null;
	// Azure (Federated Identity)
	tenant_id?: string | null;
	client_id?: string | null;
	subscription_id?: string | null;
	// The one resource group the managed identity's role is assigned on (the resource-group scope);
	// absent or null for the subscription scope. Recorded so the runner deploys into it and the
	// preflight checks permissions at that scope.
	resource_group?: string | null;
	// The location of that resource group, recorded by the capability sync — the region a new project
	// on this connection starts on.
	resource_group_location?: string | null;
	// Alibaba (RAM role via AssumeRoleWithOIDC) — keyless + account-free: the role_arn above plus the
	// customer's RAM OIDC provider ARN. Zero stored credentials (the assertion is minted per-call).
	oidc_provider_arn?: string | null;
	// The workload subject this connection's trust last verified with (keyless clouds), written on a
	// successful verify. Absent on a connection whose trust has never accepted its organization's
	// subject — what lib/cloud-providers/trust-upgrade.ts reads as "set up before the per-org subject".
	trust_subject?: string | null;
	// DigitalOcean / Hetzner / Civo — no role-federation exists for these clouds, so a
	// scoped API token is stored ENCRYPTED at rest (decrypted only on the runner at claim).
	token?: EncryptedSecret | null;
	// Hetzner Object Storage (S3-compatible) — an access-key/secret-key pair, DISTINCT from the
	// Cloud API `token` above. Hetzner has NO API to mint these, so the customer generates them
	// by hand in the Hetzner Console (Object Storage → S3 credentials) and pastes them into the
	// connector. Stored ENCRYPTED at rest (AES-GCM) exactly like `token`, decrypted only on the
	// runner at claim to provision buckets via the aminueza/minio provider against the Hetzner S3
	// endpoint. Optional (both-or-neither): token-only Hetzner connections that use no buckets
	// leave them null, so those connections keep working unchanged.
	s3_access_key?: EncryptedSecret | null;
	s3_secret_key?: EncryptedSecret | null;
	// OVHcloud — an OAuth2 service account whose IAM policy is scoped to one Public Cloud project
	// (#10062). Its client id is `client_id` above; the project it works in is `ovh_project_id` (its
	// own key, because a GCP project id is a different identifier and `project_id` is how a GCP
	// connection is recognised); `ovh_endpoint` is the API region (ovh-eu, ovh-ca or ovh-us). The
	// client secret is stored ENCRYPTED at rest, like `token`. No save path writes these yet.
	ovh_project_id?: string | null;
	ovh_endpoint?: string | null;
	ovh_client_secret?: EncryptedSecret | null;
	// Self-managed mode (token clouds only): no token is stored in Alethia at all — the
	// customer's self-hosted runner supplies it from its own environment (HCLOUD_TOKEN,
	// CIVO_TOKEN, DIGITALOCEAN_ACCESS_TOKEN). The honest zero-trust path for clouds with
	// no federation: the secret never enters Alethia's database.
	self_managed?: boolean | null;
}

export interface VpcInfo {
	ID: string;
	CIDR: string;
	Name: string;
	IsDefault: boolean;
}

/**
 * A service detected inside a source repo by the scanner (monorepo-aware). One repo
 * may yield several — e.g. `apps/api` + `apps/web` in a workspace. Stored on
 * `project_source_repos.services` and consumed by per-service inference.
 */
export interface DetectedService {
	/** Path within the repo, relative; "" = repo root. */
	path: string;
	/** Service name, derived from the directory or manifest. */
	name: string;
	/** Whether a Dockerfile exists at this service's path. */
	hasDockerfile: boolean;
	/** Inferred runtime (node/python/go/…), when detected. */
	runtime?: string;
	/** Container port, when detected from the Dockerfile/manifest. */
	port?: number;
	/** Normalized backing-service signals found in THIS service's own files (per-service
	 * attribution of the repo-wide signals) — mapped to SUGGESTED ServiceBindings (W3,
	 * lib/scanner/suggest-bindings.ts) for the user to accept/edit. */
	needs?: string[];
	/** Env-variable KEY names declared in THIS service's own .env.example-family files (values
	 * dropped). The scan authors them as empty-valued `services[].env` entries (Path-B W6
	 * "skeleton → real": the env surface arrives pre-populated for the user to fill). */
	env?: string[];
}

// ── Service / workload (W1) ─────────────────────────────────────────
// The typed JSONB shapes for a `project_services` row — a first-class canvas workload.
// Infra-binding edges (service→db/cache/secret) are W3; secret env-from is W4.

/** Where a service's container image comes from. */
export type ServiceSource =
	| { kind: "repo"; repo_url: string; path: string }
	| { kind: "image"; image: string };

/** Build config when `source.kind === "repo"` (the Dockerfile drives the W2 build/push). */
export interface ServiceBuild {
	dockerfile?: string;
	context?: string;
}

/** A plain environment variable on a service (secret env-from is W4). */
export interface ServiceEnvVar {
	name: string;
	value: string;
}

/** A container port a service exposes. */
export interface ServicePort {
	name?: string;
	container_port: number;
	protocol?: "TCP" | "UDP";
}

/** Compute requests/limits — Kubernetes quantity strings (e.g. "100m" / "128Mi"). */
export interface ServiceResources {
	requests: { cpu: string; memory: string };
	limits: { cpu: string; memory: string };
}

/** Readiness/liveness probe. */
export interface ServiceProbe {
	type: "http" | "tcp";
	path?: string;
	port: number;
}

// ── The design contract's service fields (#10680), stored on project_services (#10798) ──────────
// Each shape is the contract's zod schema (lib/validations/design-contract.ts) as a stored value;
// tests/db/service-contract-columns.test.ts holds each interface equal to its schema's output type,
// and the contract fixture holds that schema equal to the Go struct. NULL on the column = not set.

/** `readiness_probe` / `liveness_probe`: a split health check with its timing. */
export interface ServiceContractProbe {
	type: "http" | "tcp";
	/** Required for `http`, starting with "/". A path on the pod, never a host. */
	path?: string;
	port: number;
	initial_delay_seconds?: number;
	period_seconds?: number;
	failure_threshold?: number;
}

/** `disruption_budget`: the most pods of a long-running service that may be down at once (≥ 1). */
export interface ServiceDisruptionBudget {
	max_unavailable: number;
}

/** `autoscale`: a long-running service's CPU autoscaler. */
export interface ServiceAutoscale {
	min_replicas: number;
	max_replicas: number;
	cpu_target_percent: number;
}

// ── Service → backing-infra binding (W3) ────────────────────────────
// A service declares it NEEDS a backing resource and how that resource's connection info is
// injected into the workload's container env. Resolution is DEPLOY-TIME, not snapshot-time: a
// database's endpoint is a provisioned output unknown when the config is authored, so a binding
// models the INTENT and the runner resolves it against the provisioned resource.

/** The kind of backing resource a service can bind to (referenced together with its name — the
 * config join key every component shares). */
// ServiceBindingKind (database|cache|queue|secret|bucket) and ServiceBindingFacet
// (endpoint/port non-secret templated; username/password/connection_string keyless via ESO) are
// the `service_binding_kind` / `service_binding_facet` pgEnums (imported + re-exported above).

/** One env var on the workload ← one facet of the bound resource. */
export interface ServiceBindingInjection {
	env: string;
	from: ServiceBindingFacet;
}

/** The customer module's tofu OUTPUT names a BYO-IaC binding resolves its facets against
 * (chosen at bind time from IacScanReport.outputs). Only present on a BYO-IaC target. An
 * absent key makes that facet unsatisfiable (fail-closed) — never guessed. Wire keys mirror
 * the Go `ServiceBindingOutputKeys` json tags. */
export interface ServiceBindingOutputKeys {
	/** Output holding the connection endpoint/host. */
	endpoint?: string;
	/** Output holding the port; empty → the kind's conventional default. */
	port?: string;
	/** Output holding the master-credentials secret name/ARN (the ExternalSecret RemoteKey);
	 * empty → no keyless credential path, credential facets are unsatisfiable. */
	credential_secret?: string;
}

/** A service's edge to a backing resource plus the env it injects. `target` references the
 * resource by {kind, name}; the runner resolves the connection info at deploy time. A BYO-IaC
 * target additionally carries `address` (its Terraform address) + `output_keys` mapping each
 * facet to the customer module's real output, because a customer module's outputs follow the
 * customer's naming, which no platform key map can know (#687). */
export interface ServiceBinding {
	target: {
		kind: ServiceBindingKind;
		name: string;
		/** Terraform address of a BYO-IaC target; absent for a first-class component. */
		address?: string;
		/** Facet→output-name map for a BYO-IaC target; absent for a first-class component. */
		output_keys?: ServiceBindingOutputKeys;
	};
	inject: ServiceBindingInjection[];
}

// ── BYO chart described workload (W5 Path A — Option B) ─────────────
// A workload extracted from a bring-your-own Helm chart's rendered manifests (`helm template`) and
// surfaced as a read-mostly canvas node. The chart addon (project_addons source='byo') stays the
// single DEPLOY UNIT — its ArgoCD Application deploys everything; these rows only DESCRIBE what it
// runs and carry the user's binding/config overlay. Stored on `project_chart_workloads`. They are
// deliberately NOT `project_services` rows, so a described workload can never enter the deploy path
// (no double-deploy). See management/spec/features/w5-path-a-byo-services.md.

/**
 * The immutable description of a chart workload extracted from `helm template` output — image,
 * ports, env keys, resources, rendered replicas. Refreshed VERBATIM on every CHART_SCAN (it mirrors
 * the chart, not the user), so it never carries user edits. Env is reduced to KEY NAMES only
 * (values/valueFrom refs dropped, like the repo scanner) so a description never persists a rendered
 * secret value.
 */
export interface ChartWorkloadRendered {
	/** The workload's primary container image (first container). */
	image: string;
	/** Container ports declared across the workload's containers. */
	ports: ServicePort[];
	/** Env-variable KEY names on the containers (values + valueFrom dropped — names only). */
	env_keys: string[];
	/** Compute requests/limits from the first container that declares them; omitted otherwise. */
	resources?: ServiceResources;
	/** Replica count as rendered (Deployment/StatefulSet); omitted for DaemonSet/Job/CronJob. */
	replicas?: number;
}

/**
 * The user's editable overlay on a described chart workload (v1: replicas + env). Written back into
 * the owning chart's Helm `values` at the declared value-paths on deploy (Lane 2) — Alethia never
 * re-renders the workload itself. Preserved across re-scans.
 */
export interface ChartWorkloadConfig {
	replicas?: number;
	env?: ServiceEnvVar[];
}

/**
 * Where each logical binding/config knob writes into the owning chart's Helm `values`: a map from a
 * logical knob key (e.g. "replicas", or a binding target `"database:orders-db"`) to the dot-path
 * within the chart values (e.g. "postgresql.auth.existingSecret"). Auto-inferred at scan +
 * user-overridable (Lane 2). Preserved across re-scans.
 */
export type ChartValuePathMap = Record<string, string>;

// ── Support cases ───────────────────────────────────────────────────
// SupportContactPrefs / SupportCaseContext / SupportAbuseDetails moved to @repo/support
// (shared with the admin app); re-exported so `@/types/jsonb.types` still surfaces them.
export * from "@repo/support/types";

/**
 * One resource that has drifted from its provisioned state — mirrors the Go
 * `drift.ResourceDrift` (packages/core/drift). Stored on `environment_drift.details`;
 * produced by a DETECT_DRIFT job's `tofu plan -refresh-only` → `drift.Analyze`.
 */
/** How a resource diverged from state (mirrors the Go `drift.Kind`). */
export type DriftResourceKind = "modified" | "deleted" | "other";

// Mirrors the Go `drift.ResourceDrift` (packages/core/drift). This is the shape on the live
// path: `environment_drift.details` and `fabric_drift.details` are typed with it, and the canvas,
// evidence and drift readers all go through it.
export interface DriftDetail {
	/** Terraform address of the drifted resource. */
	address: string;
	/** Resource type (e.g. aws_db_instance). */
	type: string;
	/** "modified" | "deleted" | "other" — how it diverged. */
	kind: DriftResourceKind;
	/**
	 * The attribute PATHS that differed — never VALUES, same rule as
	 * DriftNormalizedResource.attributes and for the same reason.
	 *
	 * Optional because it is genuinely absent for verdicts reached before the leaf diff
	 * runs (a non-update action, or a change whose sides do not parse as objects). Empty
	 * therefore means "not computed", never "nothing differed".
	 *
	 * This field was missing here while a second, near-identical `DriftResource` interface
	 * carried it — the duplicate is gone and this one is locked, so they cannot diverge again.
	 */
	attributes?: string[];
}

/**
 * Honest structured result of a cluster-alive probe (BYOC B2) — mirrors the Go
 * `provisioner.ProbeDetail` (packages/core/provisioner, built in B2.2). Stored on
 * `environment_probes.detail`; produced by a PROBE_CLUSTER job that dials the env's
 * cluster API server. Every field is optional because a probe records only what it
 * could observe: an unreachable cluster fills `error` and little else; a reachable one
 * fills the health fields. NEVER holds a secret (no kubeconfig / token / cert material).
 */
export interface ProbeDetail {
	/** Cluster API-server endpoint the probe dialed (host:port or URL), when known. */
	endpoint?: string;
	/** How liveness was checked, e.g. "apiserver-readyz" | "apiserver-version". */
	method?: string;
	/** HTTP status the API-server health endpoint returned, when it answered. */
	statusCode?: number;
	/** Kubernetes server version reported by a reachable API server. */
	serverVersion?: string;
	/** Nodes the probe saw, and how many were Ready — omitted when it didn't list nodes. */
	nodeCount?: number;
	readyNodeCount?: number;
	/** The control-plane nodes among them (node-role.kubernetes.io/control-plane) and how many are
	 *  Ready — "2 of 3 healthy" (#10725). 0 Ready is kept; absent when the node list was not read. */
	controlPlaneNodeCount?: number;
	readyControlPlaneNodeCount?: number;
	/** Round-trip latency of the liveness check, in milliseconds. */
	latencyMs?: number;
	/** Failure reason when unreachable (dial error / TLS / timeout) — a message, never a secret. */
	error?: string;
	/** The failure POSITIVELY shows the cluster no longer exists — a cloud "not found", or its
	 *  cloud-managed API hostname no longer resolves (Go `clusterGone`, #6736). */
	gone?: boolean;
	/** The Kubernetes version the cloud reports the cluster RUNS (#10669). A failed read is present
	 *  with `state: "not_read"` and its reason; absent only when no read was attempted (a gone
	 *  cluster, or a probe from before the read-back existed). Read it through
	 *  `lib/clusters/version-readback.ts`, which decides what a surface may claim from it. */
	versionReadback?: VersionReadbackResult;
}

/** Whether the version was read. Mirrors the Go `readback.State`. */
export type VersionReadbackState = "read" | "not_read";

/** The applied version compared with the running one. Mirrors the Go `readback.DriftStatus`. */
export type VersionReadbackDriftStatus = "none" | "ahead" | "behind" | "unpinned" | "unknown";

/** Where a support end date came from. Mirrors the Go `readback.SupportSource`. */
export type VersionReadbackSupportSource = "provider_api" | "dated_table";

/** The running control-plane version. Mirrors the Go `readback.ControlPlane`. */
export interface VersionReadbackControlPlane {
	/** Kubernetes version, e.g. "1.31.4" (EKS reports major.minor only). */
	version: string;
	/** The cloud's platform revision where there is one (EKS `eks.N`, Talos `vX.Y.Z`). */
	platformVersion?: string;
}

/** A node pool whose version differs from the control plane. Mirrors the Go `readback.NodePool`. */
export interface VersionReadbackNodePool {
	name: string;
	version: string;
}

/** Drift between the applied and the running version. Mirrors the Go `readback.Drift`. */
export interface VersionReadbackDrift {
	status: VersionReadbackDriftStatus;
	/** "minor" or "patch" when the status is ahead or behind. */
	level?: "minor" | "patch";
}

/** The end of support for the running minor on that cloud. Mirrors the Go `readback.Support`. */
export interface VersionReadbackSupport {
	plan: "standard" | "extended" | "upstream";
	standardEnd?: string;
	extendedEnd?: string;
	/** The end that applies on the cluster's plan, YYYY-MM-DD (UTC). */
	end: string;
	source: VersionReadbackSupportSource;
	sourceUrl: string;
	/** Set for a dated table: the date it was copied. A surface must show it. */
	asOf?: string;
}

/**
 * One version read-back of a cluster: what runs, the pools that differ, the support end and drift.
 * Mirrors the Go `readback.Result` (packages/core/upgrade/readback). Holds versions, dates, pool
 * names and messages only — never a token, kubeconfig or credential.
 */
export interface VersionReadbackResult {
	state: VersionReadbackState;
	provider: string;
	/** When the read was attempted, RFC 3339. */
	readAt: string;
	method: string;
	controlPlane?: VersionReadbackControlPlane;
	/** Only the pools whose version differs from the control plane. */
	nodePools: VersionReadbackNodePool[];
	nodePoolsRead: number;
	nodePoolsUnread?: string;
	designed?: string;
	drift: VersionReadbackDrift;
	support?: VersionReadbackSupport;
	supportUnknown?: string;
	error?: string;
}

/**
 * The honest outcome of a cluster-alive probe (BYOC B2) — mirrors the Go
 * `provisioner.ProbeResult` (packages/core/provisioner, built in B2.2). Posted by a
 * PROBE_CLUSTER job on `execution_metadata.probe_result` and ingested by the job-status
 * route into an `environment_probes` history row. An UNREACHABLE cluster is a SUCCESSFUL
 * probe with `reachable=false` (the honest "it's down" signal) — never a job failure —
 * and carries NO secret (no kubeconfig / token / cert material).
 */
export interface ProbeResult {
	/** True when the cluster API server answered the liveness probe. */
	reachable: boolean;
	/** Short human-readable summary for the console badge (esp. WHY unreachable). Never a secret. */
	message?: string;
	/** Structured, non-secret probe detail (mirrors environment_probes.detail). */
	detail?: ProbeDetail;
}

export interface SubnetInfo {
	ID: string;
	CIDR: string;
	VpcID: string;
	AvailabilityZone: string;
}

export interface HostedZoneInfo {
	ID: string;
	Name: string;
	RecordCount: number;
	IsPrivate: boolean;
}

export interface IAMUserInfo {
	username: string;
	arn: string;
	path: string;
}

export interface CachedResources {
	regions: string[];
	vpcs: Record<string, VpcInfo[]>;
	subnets: Record<string, Record<string, SubnetInfo[]>>;
	hosted_zones: HostedZoneInfo[];
	iam_users?: IAMUserInfo[];
}

export interface GcpNetworkInfo {
	name: string;
	selfLink: string;
	autoCreateSubnetworks: boolean;
}

export interface GcpSubnetInfo {
	name: string;
	region: string;
	ipCidrRange: string;
	network: string;
}

export interface GcpManagedZoneInfo {
	name: string;
	dnsName: string;
	visibility: string;
}

export interface GcpCachedResources {
	regions: string[];
	networks: GcpNetworkInfo[];
	subnets: Record<string, GcpSubnetInfo[]>;
	managed_zones: GcpManagedZoneInfo[];
}

export interface AzureVnetInfo {
	name: string;
	id: string;
	location: string;
	addressPrefixes: string[];
}

export interface AzureSubnetInfo {
	name: string;
	id: string;
	addressPrefix: string;
	vnetName: string;
}

export interface AzureDnsZoneInfo {
	name: string;
	id: string;
	zoneType: string;
}

export interface AzureCachedResources {
	locations: string[];
	vnets: AzureVnetInfo[];
	subnets: Record<string, AzureSubnetInfo[]>;
	dns_zones: AzureDnsZoneInfo[];
}

export interface ClusterAdmin {
	username: string;
	groups: string[];
}

export interface ClusterProviderConfig {
	enable_karpenter?: boolean;
	enable_autopilot?: boolean;
	enable_cluster_autoscaler?: boolean;
	// Each cloud's own Spot knob, from before `capacity_type` owned it (#5315). The console never
	// writes these any more; a value set by hand still applies while `capacity_type` is unset, so it
	// is read (lib/cloud-providers/node-capacity.ts) to show the capacity the cluster really has.
	gke_spot?: boolean;
	gke_preemptible?: boolean;
	aks_spot_enabled?: boolean;
	/** ACK `spot_strategy`: "NoSpot" | "SpotAsPriceGo" | "SpotWithPriceLimit". */
	ack_node_capacity_type?: string;
}

export interface DnsProviderConfig {
	acm_certificate?: boolean;
	managed_certificate?: boolean;
	cloudfront_waf?: boolean;
	application_waf?: boolean;
	cloud_armor?: boolean;
	azure_waf?: boolean;
	// Cloudflare (pluggable DNS provider)
	zone_id?: string;
	proxied?: boolean;
}

export interface NosqlProviderConfig {
	partition_key_path?: string;
}

export interface RegistryProviderConfig {
	// `immutable_tags` and `vulnerability_scanning` used to live here. They are shown on all four
	// managed clouds, so they were cross-cloud switches misfiled as provider knobs — they are now
	// typed columns on project_container_registries (#1811). Nothing reads them from here; the
	// validator's `.strip()` discards any that survive in an old row.
	// Docker Hub
	namespace?: string;
	// The registry host for the providers that serve any host (generic-cr, ghcr-enterprise, harbor,
	// scaleway-cr require it; gitlab-cr and quay accept it). LOAD-BEARING, not cosmetic:
	// categories/registry_generic.go fails validation without it, and pullAuth uses it as the
	// dockerconfig `auths` key — so a pull secret built without it authenticates against nothing.
	registry_url?: string;
	// Cross-account keyless registries (*-xacct) — identity/resource REFERENCES, never keys.
	target_account_id?: string; // ecr-xacct
	target_project_id?: string; // gar-xacct
	target_subscription_id?: string; // acr-xacct
	region?: string;
	registry_host?: string;
	target_role_arn?: string; // ecr-xacct
	target_service_account?: string; // gar-xacct
	target_identity_client_id?: string; // acr-xacct
}

// Helm chart-repo connector (helm_registry category) — non-secret knobs only; the
// username/password/token credential lives in connector_credentials, never here. The
// keys mirror what the Go providers read from ProviderConfig (packages/core/categories/
// helm_registry_*.go): `repo_url` for the HTTPS repo (helm-https), `registry_host` for
// the OCI registries (generic/gitlab/scaleway CR). Fixed-host OCI providers
// (github_cr → oci://ghcr.io, docker_hub → oci://registry-1.docker.io) need neither.
export interface HelmRegistryProviderConfig {
	// HTTPS chart repository URL, e.g. "https://charts.example.com" (helm-https).
	repo_url?: string;
	// OCI registry host, e.g. "registry.example.com" (generic/gitlab/scaleway CR).
	registry_host?: string;
}

// Vault (pluggable secrets provider) — non-secret knobs only; the address/token
// credential lives in connector_credentials, never here.
//
// Also carries the cross-account keyless cloud-secret-manager (*-xacct) target: AWS Secrets Manager /
// GCP Secret Manager / Azure Key Vault / Alibaba KMS in a DIFFERENT account than the cluster. These are
// KEYLESS — no credential; the target account/project/subscription and the customer-created trust
// anchor (an identity/resource REFERENCE, never a key) live here and are read by
// categories.KeylessSecretTarget on the runner. Exactly one provider's field set applies per store.
export interface SecretsProviderConfig {
	// Vault / generic (credential-based)
	mount_path?: string;
	kv_version?: string;
	// Doppler — which project + config (its name for an environment) the token reads.
	project?: string;
	config?: string;
	// Infisical. It addresses one project by TWO identifiers and both are needed: workspace_id (the id)
	// is what the tofu write path provisions against, project_slug (the slug, copied from the project
	// settings) is what ESO's secretsScope reads in-cluster. They are not interchangeable.
	host?: string;
	workspace_id?: string;
	project_slug?: string;
	env_slug?: string;
	folder_path?: string;
	// 1Password — the vault the service account may read.
	vault?: string;
	// Cross-account keyless cloud secret managers (*-xacct)
	target_account_id?: string; // aws-sm-xacct / alibaba-kms-xacct (target RAM account)
	target_project_id?: string; // gcp-sm-xacct
	target_subscription_id?: string; // azure-kv-xacct
	region?: string; // aws / alibaba (required), gcp (optional regional secrets)
	target_role_arn?: string; // aws / alibaba — the role the ESO identity assumes
	vault_url?: string; // azure — the target Key Vault URL
	target_oidc_provider_arn?: string; // alibaba — the target-account RAM OIDC provider ARN
	// aws ONLY, optional: the sts:ExternalId the target role's trust policy requires, when the customer's
	// bootstrap set one. Omitted = the trust policy has no ExternalId condition (the default). The other
	// lanes have no equivalent — they bind the grant to a concrete principal instead. See
	// categories.KeylessSecretTarget for why this is an explicit per-cloud exclusion, not an oversight.
	external_id?: string;
}

// Datadog / Grafana Cloud — non-secret knobs only.
export interface ObservabilityProviderConfig {
	// Datadog
	site?: string;
	// Grafana Cloud remote-write
	remote_write_url?: string;
}

// project_addons.values — the user's tuned knobs for a marketplace add-on. Validated + typed
// per add-on by its Zod `configSchema` (lib/addons/catalog.ts); stored open here since the
// shape varies by add-on. In gitops mode this may instead hold a raw Helm-values override.
// W4: a `secret`-typed AddOnField's value is stored here as an `EncryptedSecret` envelope (below,
// encrypted-at-rest via lib/crypto/secrets.ts), NOT as plaintext — server code discriminates by
// shape and decrypts only when assembling the deploy snapshot.
export type AddOnValues = Record<string, unknown>;

// project_iac_sources.var_values — the customer's NON-SECRET tfvars for a bring-your-own IaC
// root module (scalar values only; secrets belong in the cloud's secret store / the module's
// own data sources, never here). Written verbatim into the job's tfvars at provision time.
export type IacVarValues = Record<string, string | number | boolean>;

// One issue raised by an IAC_SCAN over a BYO IaC module (static checks + `tofu validate`).
export interface IacScanFinding {
	severity: string;
	rule: string;
	file: string;
	line?: number;
	detail: string;
}

// One resource DECLARED by a BYO IaC module, as inventoried by the static IAC_SCAN walk
// (packages/core/iacsafety). This is the pre-plan skeleton the canvas draws so a BYO-IaC
// environment reads as an architecture before it has ever been planned.
//
// Declared, NOT expanded: the static gate never evaluates HCL, so a `count = 3` block
// appears once here where a plan reports three. A real plan's `resource_changes` therefore
// SUPERSEDES this wholesale — see lib/canvas/iac-inventory.ts.
export interface IacScanResource {
	/** The Terraform address — the key cost, drift and verify findings all join on. */
	address: string;
	/** Resource type, e.g. "aws_s3_bucket". */
	type: string;
	/** Local name, e.g. "assets". */
	name: string;
	/** Module path prefix — absent/"" for the root module, else "module.vpc". */
	module?: string;
}

// project_iac_sources.scan_report / execution_metadata.iac_scan_result — the result of an
// IAC_SCAN job: the runner clones the repo, pins the commit it checked out, inventories the
// module (providers + module sources + resources) and validates it. `ok=false` blocks
// provisioning. Keep in lockstep with the Go `types.IacScanReport`.
export interface IacScanReport {
	ok: boolean;
	/** Whether `tofu validate` ran clean on the root module. */
	validated: boolean;
	findings: IacScanFinding[];
	/** Provider sources the module requires (e.g. "registry.opentofu.org/hashicorp/aws"). */
	providers: string[];
	/** Module sources referenced by the root module (registry / git / local paths). */
	modules: string[];
	/**
	 * The module's declared resources. OPTIONAL on purpose: rows scanned by a runner older
	 * than W8 have no inventory, and the canvas must degrade to the PLAN-derived one rather
	 * than fabricate an empty architecture. Absent ≠ "the module has no resources".
	 */
	resources?: IacScanResource[];
	/**
	 * The ROOT module's declared `output` block names. When a service binds to a BYO-IaC
	 * resource, these are the choices the bind sheet offers for the endpoint / credential-secret
	 * output the binding maps to (#687) — they are exactly the keys of the deploy-time tofu
	 * outputs a W3 binding resolves against. OPTIONAL for the same reason as `resources`: a row
	 * scanned by a runner older than the output-capture change has none, and the picker must
	 * degrade (no candidates) rather than treat absence as "the module exports nothing".
	 */
	outputs?: string[];
	/** The commit the scan actually checked out — finalizeIacScan pins it onto the row's
	 *  commit_sha so deploys apply exactly what was scanned (TOCTOU protection). */
	commit_sha?: string;
}

// AES-256-GCM envelope for the secret fields of a connector credential
// (lib/crypto/secrets.ts). The plaintext is a JSON map of {fieldKey: value}.
export interface EncryptedSecret {
	v: number;
	// Key id (keyring) that sealed this envelope — lets a leaked key be rotated online without
	// downtime (decryption selects the matching key). ABSENT on legacy ciphertext written before
	// rotation existed; those decrypt under the active ALETHIA_CRED_ENCRYPTION_KEY. New writes
	// always stamp the active kid. See lib/crypto/secrets.ts.
	kid?: string;
	iv: string;
	tag: string;
	data: string;
}

// connector_credentials.credentials — non-secret fields (e.g. Vault address,
// Docker Hub username) stored plaintext; secret fields encrypted into `secret`.
export interface ConnectorCredentials {
	fields?: Record<string, string>;
	secret?: EncryptedSecret | null;
}

/**
 * A component's per-cloud knobs that the typed interfaces do not model: each key is a DECLARED
 * OpenTofu root variable (or a per-item object attribute), reached by name through the provider
 * passthrough. Open by nature — the set is whatever the templates declare, and the generated
 * manifest is what says which of them a given cloud × component can reach.
 *
 * This is the one shape CLAUDE.md's "no `Record<string, unknown>` for a JSONB field" rule does not
 * reach, because there is no known shape to write down: an index signature on a TYPED interface
 * (ClusterProviderConfig and friends) would swallow every typo in the keys that ARE documented,
 * which is exactly what that rule exists to stop. A field that carries both keeps its interface and
 * intersects this at the WRITE site instead.
 */
export type TemplateKnobs = Record<string, unknown>;

/** A typed provider config plus the declared template knobs written alongside it. */
export type WithTemplateKnobs<T> = T & TemplateKnobs;

// Per-cloud cache knobs (redis_*/valkey_*, memorystore_*, azure_cache_*, kvstore_*). No typed key
// yet: every entry is a declared template variable reached by name through the passthrough.
export type CacheProviderConfig = TemplateKnobs;

// Per-cloud topic knobs (SNS / Pub/Sub / Service Bus / MNS), reached by name like the cache's.
export type TopicProviderConfig = TemplateKnobs;

export interface StorageProviderConfig {
	// AES256 / aws:kms (S3), google-managed / CMEK (GCS), etc.
	encryption_algorithm?: string;
	kms_key?: string;
}

export interface QueueProviderConfig {
	// SQS-only delivery delay (Azure Service Bus / Pub/Sub have no direct equivalent).
	delay_seconds?: number;
}

// The CloudWatch log types a managed database can export. Finite and known, so a union
// rather than string[]: Aurora MySQL accepts audit/error/general/slowquery and Aurora
// PostgreSQL accepts only postgresql — a set that does not match the engine is rejected
// fail-closed at apply by RDS-ENGINE-003 (infra/templates/project/aws/checks_data.tf).
export type DatabaseLogExport =
	| "audit"
	| "error"
	| "general"
	| "slowquery"
	| "postgresql";

export interface DatabaseProviderConfig {
	// AWS only — `rds_logs_exports` is the sole DB log-export variable any template
	// declares (gcp/azure/alibaba have none). Unset → {audit, error, slowquery} on MySQL,
	// {postgresql} on Postgres.
	//
	// `general` is deliberately NOT a default: the MySQL general log records every
	// statement with its literal parameter values, so switching it on ships whatever the
	// application put in a WHERE clause to the customer's CloudWatch. `audit` covers the
	// security-forensics case without the statement text.
	log_exports?: DatabaseLogExport[];
}

// Provider-specific resource identifiers captured after a deploy (cloud-agnostic
// keys). Replaces the AWS-shaped typed columns (cluster_arn, *_secret_arn, kms…)
// — AWS fills arn/secret_ref/kms_key; GCP/Azure fill the keys their model uses.
export interface ProviderOutputs {
	arn?: string;
	identifier?: string;
	secret_ref?: string;
	extra_secret_ref?: string;
	kms_key?: string;
}

export interface TopicSubscription {
	protocol: TopicSubscriptionProtocol;
	endpoint: string;
}

export interface AuditChanges {
	[key: string]: unknown;
}

/** The design keys of a component kind stored as many named rows per environment (#10694). */
export type NamedDesignKind =
	| "databases"
	| "caches"
	| "queues"
	| "topics"
	| "nosql_tables"
	| "secrets"
	| "storage_buckets"
	| "container_registries"
	| "helm_registries"
	| "services";

/**
 * Every design key a Design history entry can name: the named kinds, the source repos (keyed by URL and
 * path), the four per-environment singletons, and `project` for the project row every environment shares.
 */
export type DesignKind = NamedDesignKind | "source_repos" | "network" | "cluster" | "dns" | "repositories" | "project";

/** An explicit rename on a design write: the component keeps its row, and its id, under `to`. */
export interface DesignRename {
	kind: NamedDesignKind;
	from: string;
	to: string;
}

/**
 * One component a design write changed, by its stable id (#10694). `fields` is the field-level diff with
 * objects flattened to dotted names; a secret or credential field is named with `redacted: true` and no
 * value, and an added component lists the fields it was created with. A removed one lists none.
 */
export interface DesignComponentChange {
	kind: DesignKind;
	id: string;
	/** The component's name after the change (before it, for a removal); null for a singleton. */
	name: string | null;
	op: "added" | "removed" | "changed";
	/** Set when the write renamed the component; `name` is then the new name. */
	renamed_from?: string;
	fields: EventChange[];
}

/** The actor of a design write as the Design history shows it. The person is the row's `user_id`. */
export interface DesignChangeActor {
	kind: ActorKind;
	via: EventVia | null;
	/** Which credential of its kind (a service token id, an OAuth client id); never a secret. */
	credential_ref: string | null;
}

/**
 * The `design` member of a design write's `audit_log.changes` (#10694, GP-X-12): one entry per design
 * change, written in the same transaction as the change. Bounded: at most
 * `DESIGN_DIFF_LIMITS.components` components and `DESIGN_DIFF_LIMITS.fieldsPerComponent` fields each;
 * `truncated` counts what was left out.
 */
export interface DesignChangeRecord {
	/** The environment whose design this write changed, always set (unlike `changes.environment_id`). */
	environment_id: string;
	/** The surface the change came through: the console (dock and canvas), the CLI, MCP, … */
	surface: EventVia;
	actor: DesignChangeActor;
	/** The approval the change was made under, or null when none was required. */
	approval_id: string | null;
	components: DesignComponentChange[];
	truncated: number;
}

/** `audit_log.changes` of a design write (`UPDATED`, written by updateProjectDesign). */
export interface DesignWriteAuditChanges extends AuditChanges {
	project_name: string;
	environment_id?: string;
	idempotency_key?: string;
	design?: DesignChangeRecord;
}

/**
 * `audit_log.changes` for a project's CREATED row (lib/projects/created-audit.ts), whatever surface
 * made the project. The two hashes are SHA-256 hex and present only when the caller sent a key.
 */
export interface ProjectCreatedAuditChanges extends AuditChanges {
	project_name: string;
	/** The stage of the project's first environment. */
	environment: string;
	environment_id: string;
	/** The kind of credential the creator acted with (`CredentialKind`). */
	credential: string;
	/** Which credential of that kind: a service token id, an OAuth client id, an assistant thread. */
	credential_ref?: string;
	surface: "console" | "assistant" | "mcp" | "cli";
	idempotency_key?: string;
	request_sha256?: string;
}

/**
 * `audit_log.changes` for a re-run (Jobs S11, lib/jobs/related.ts). Written when a person re-plans a
 * project's job from the Jobs page, on the NEW job's row (`component_type` "job", `component_id` the
 * new job), so the old job can say "re-planned as" and the new one "re-run of".
 */
export interface JobRerunAuditChanges extends AuditChanges {
	event: "job.rerun";
	/** The job that was re-run. */
	rerun_of: string;
}

/**
 * `audit_log.changes` for a kubeconfig mint (#5281; lib/kubeconfig-mint/audit.ts). One row when the
 * mint is REQUESTED (written in the same transaction as the job, so before any credential exists)
 * and one when its sealed result is DELIVERED (written in the same transaction as the read-once
 * delete). It names who, which cluster, which tier, for how long and from where — and NEVER the
 * credential: there is no field here that could carry a token, a certificate, the ciphertext or the
 * client's key.
 */
export interface KubeconfigMintAuditChanges extends AuditChanges {
	event: "kubeconfig_mint.requested" | "kubeconfig_mint.delivered";
	mint_id: string;
	cluster_id: string;
	job_id: string | null;
	tier: "readonly" | "admin";
	shape: "exec" | "static";
	ttl_seconds: number;
	/** End of the poll window (kubeconfig_mint_requests.expires_at), ISO-8601. */
	request_expires_at: string;
	/** The latest instant the credential can still be valid: the poll window's end plus the TTL. */
	credential_expires_by: string;
	/** Which surface asked: the `alethia` CLI or the console. */
	client: "cli" | "console";
	/** Which kind of bearer the call carried (a person's session or a service token). Null only on
	 *  rows written before #5310, when the console did not record one. */
	credential_kind: "session" | "service_token" | null;
	/**
	 * WHICH credential, when it was a service token: `cli_service_tokens.id` (#5310). An id, never the
	 * token or its hash — it names the row an owner sees in the console's token list, nothing more.
	 * Null for a session, which has no per-credential id the mint binds to. Absent on rows written
	 * before #5310.
	 */
	credential_id?: string | null;
	/** The caller's IP from the deployment's trusted proxy header, or null when it sent none. */
	source_ip: string | null;
}

export interface RunnerDeployConfig {
	region: string;
	cloud_provider: CloudProvider;
	image_tag: string;
	alethia_url: string;
	cpu: number;
	memory: number;
	image_repository: string;
	// NOTE: the runner_token is deliberately NOT persisted here — it is a live bearer credential and
	// this JSONB is plaintext at rest. The console keeps only its SHA-256 hash and mints a fresh token
	// when each DEPLOY_RUNNER/UPDATE_RUNNER job is claimed (lib/runners/lifecycle-token.ts, #945).
}

export interface RunnerMetadata {
	deploy_config?: RunnerDeployConfig | null;
	/**
	 * Cloud instance id of the VM hosting this managed runner (e.g. a Hetzner server
	 * id). Set at bootstrap; lets the fleet scaler correlate a DB runner ↔ its server
	 * for graceful scale-down. Null for non-fleet (bundled/self) runners.
	 */
	cloud_instance_id?: string | null;
}

// fleet_actions.metadata — forensic context the fleet controller attaches to a ledger row
// (all optional; the load-bearing columns are provider/action/reason/queue_depth/pool_size).
export interface FleetActionMetadata {
	/** Location the create targeted / the affected instance lives in. */
	location?: string;
	/** Cloud instance id (drain/destroy) the action pertained to. */
	instance_id?: string;
	/** Image/version a create was launched at, when known. */
	version?: string | null;
}

// jobs.execution_metadata — written by the runner via update_job_status. Known
// shape (deploy outputs + cached cloud resources from CONNECTION_TEST/FETCH jobs).
export interface ExecutionMetadata {
	cluster_name?: string;
	cluster_endpoint?: string;
	/** The post-apply reachability gate confirmed the API server answered + nodes are Ready
	 *  (a working cluster, not just "tofu apply exited 0"). Set by the runner on a real deploy. */
	cluster_ready?: boolean;
	argocd_url?: string;
	// The ArgoCD admin password is deliberately absent: the runner never persists it (it is
	// retrieved on-demand from the cluster's argocd-initial-admin-secret), so it never appears
	// in execution_metadata. See the runner's buildDeployMetadata + scrubMetadataTree.
	outputs?: Record<string, unknown>;
	cached_resources?:
		| CachedResources
		| GcpCachedResources
		| AzureCachedResources;
	// PLAN jobs: the runner stores the raw OpenTofu plan JSON + Infracost breakdown
	// here (opaque payloads parsed by lib/plan/parse-plan.ts / parse-cost.ts).
	plan_result?: Record<string, unknown>;
	cost_breakdown?: Record<string, unknown>;
	// PLAN jobs: whether the plan was priced and, when not, why (Go provisioner.CostEstimate). An
	// runner-written payload — read only through lib/plan/cost-estimate.ts, which validates it. Absent
	// on plans that ran before the runner recorded it.
	cost_estimate?: PlanCostEstimate;
	// Destroy-mode PLAN jobs (#7455): the runner marks the plan as a teardown plan and records the
	// lowercase-hex SHA-256 of the saved plan file it stored as the job's artifact. A destroy plan has
	// no verify receipt, so this is where its digest comes from (lib/approvals/plan-binding.ts).
	destroy_plan?: boolean;
	plan_file_sha256?: string;
	// ANALYZE_REPO jobs: the runner's static repo analysis (packages/core/scanner).
	repo_digest?: RepoDigest;
	// ANALYZE_REPO jobs queued by a re-scan on push (GIT-G12, lib/git/rescan/**): what its end came to.
	rescan?: RescanRecord;
	// PLAN/DEPLOY jobs: the elench verification gate's result for the plan
	// (packages/core/verify). On DEPLOY a blocking verdict stops apply.
	verify_result?: VerifyReport;
	// PLAN/DEPLOY jobs: the signed evidence receipt sealing the report to the plan
	// hash + tool versions (packages/core/verify Receipt/SignedReceipt).
	verify_receipt?: SignedReceipt;
	// PLAN/DEPLOY jobs: the version-compatibility gate result for the config
	// (packages/core/compat, #1215). On DEPLOY a blocking verdict stops apply
	// under COMPAT-001. Rendered by CompatBlock in the artifact panel (#1219).
	compat_result?: CompatReport;
	// DETECT_DRIFT jobs: the per-environment drift posture (packages/core/drift).
	drift_posture?: DriftPosture;
	// PROBE_CLUSTER jobs: the cluster-alive probe result (BYOC B2). An unreachable cluster is a
	// SUCCESS with reachable=false — the status route ingests it into environment_probes and
	// alerts on a true→false liveness transition.
	probe_result?: ProbeResult;
	// BUILD jobs (W2): per-service pushed-image digest map { service_name → image_digest_uri }
	// (e.g. "<acct>.dkr.ecr.<region>.amazonaws.com/<repo>@sha256:…") for every service with
	// source.kind === "repo". The console persists each entry into project_services.resolved_image.
	// Digests are non-secret (pass the scrub denylist); registry credentials must NEVER appear here.
	build_result?: Record<string, string>;
	// DEPLOY jobs: post-apply ArgoCD health/sync per managed marketplace add-on, keyed by
	// the ArgoCD Application name ("addon-<id>"). Written back to project_addons by the
	// deploy finalizer. Mirrors the Go `argocd.AddOnHealth`.
	addon_status?: Record<string, AddOnStatusEntry>;
	// DEPLOY jobs: the cluster's aggregated Trivy-Operator vulnerability posture (L9), written
	// back to environment_security by the deploy finalizer. Mirrors the Go `argocd.SecurityPosture`.
	security_report?: SecurityReport;
	// IAC_SCAN jobs: the BYO IaC module scan result — finalizeIacScan writes it back onto the
	// project_iac_sources row (scan_report + pinned commit_sha).
	iac_scan_result?: IacScanReport;
	// CANCELLED DEPLOY jobs: set by the runner when a cancel tore down a job that had already
	// started `tofu apply`, so cloud resources may exist outside tofu state (an operator must
	// reconcile). The status route raises a `system.project.orphan_risk` alert on this.
	orphan_risk?: boolean;
	orphan_risk_reason?: string;
	// DEPLOY jobs (#5162): ISO timestamp the runner posts the moment its stage reaches `tofu apply`.
	// recover_stale_jobs never requeues a job carrying it — a retry would apply a second time — and
	// fails it for reconciliation instead, stamping recovery_refused_requeue_at and orphan_risk.
	apply_started_at?: string;
	recovery_refused_requeue_at?: string;
	// Jobs recover_stale_jobs failed TERMINAL (#9468): when, and which rule failed it. It keeps
	// runner_id, so the heartbeat tells the runner holding it to stop (lib/jobs/runner-stop.ts), and
	// update_job_status flags orphan_risk on that runner's later outcome or apply-started report.
	recovery_failed_at?: string;
	recovery_failed_reason?: "max_attempts" | "apply_started";
	// FAILED jobs: the runner's classification of why (apps/runner withCapacityFailure /
	// withAccountSetupFailure / withPermissionFailure) — `cloud_capacity`, `cloud_account_setup`,
	// `cloud_account_restricted`, `cloud_quota` or `cloud_permission` — and the user's next step as a
	// clause. Read by the failure summary the job page and the board share
	// (components/jobs/job-failure-summary.tsx).
	failure_class?: string;
	failure_hint?: string;
	// DEPLOY + DETECT_DRIFT jobs (#574): GitOps wiring outcome + apps-Application health
	// snapshot. On a wiring hard-fail the runner posts a PARTIAL result carrying which step
	// died; absent on pre-#574 jobs. Mirrors the Go `argocd.GitopsStatus`.
	gitops_status?: GitopsStatusReport;
	// CHART_SCAN jobs (W5 Path A — DESCRIBE): the chart's rendered workloads extracted from the
	// helm-template render. An opaque wire payload — validated by lib/validations/chart-workloads.ts
	// before reconcileChartWorkloads persists it into project_chart_workloads.
	chart_workloads?: unknown;
	// PLAN/DEPLOY/DESTROY jobs (IAC-P0a, IAC-P2d): the OpenTofu engine the run asked for, resolved
	// and ran, and why. Unsigned; parsed by lib/iac-engine/metadata.ts before anything reads it.
	iac_engine?: IacEngineMetadata;
}

/** Why a plan carries no cost breakdown. Mirrors the Go `provisioner.CostReason`. */
export type PlanCostUnpricedReason = "no_pricing_key" | "estimate_failed" | "no_result";

/**
 * `execution_metadata.cost_estimate` on a PLAN job, as the runner writes it
 * (packages/core/provisioner/plan_cost.go): whether the plan was priced and, when not, why. `detail`
 * is the Infracost error with the pricing key redacted. Mirrors the Go `provisioner.CostEstimate`.
 */
export interface PlanCostEstimate {
	status: "priced" | "unpriced";
	reason?: PlanCostUnpricedReason;
	detail?: string;
}

/**
 * The engine resolver's deciding step (Go `tofu.Step*`, docs/design/iac-engine-selection.md §2.2).
 * `plan` is an apply that carries out a saved plan and runs that plan's engine.
 */
export type IacEngineStep = "pin" | "version_file" | "required_version" | "default" | "held" | "plan";

/** A stable engine warning code (Go `tofu.WarnEngine*`, §4.1). */
export type IacEngineWarningCode = "engine_eol" | "engine_flagged" | "engine_unlisted" | "engine_raised";

/** The warning codes that are `warning`-level and audited (§4.2); `engine_raised` is a notice. */
export type IacEngineAuditedCode = Exclude<IacEngineWarningCode, "engine_raised">;

/** One non-blocking finding about the resolved engine. Mirrors Go `tofu.EngineWarning`. */
export interface IacEngineWarning {
	/** Stable code; kept a string because a newer runner may send one this console does not know. */
	code: string;
	/** `warning` is shown with a warning badge and audited; `notice` is shown, not audited. */
	level: "warning" | "notice";
	message: string;
}

/**
 * `execution_metadata.iac_engine` as the runner writes it. Mirrors Go `tofu.Engine` (its JSON form).
 * A job from before IAC-P2d carries only `requested`, `ran`, `source` and, on a mismatch, `reason`.
 */
export interface IacEngineMetadata {
	/** The version the deciding step yielded, before the ratchet. */
	requested: string;
	/** The version the job ran with: `requested`, or the engine that last applied when raised. */
	resolved?: string;
	/** The version the binary itself reported. */
	ran?: string;
	/** Where the binary came from: baked | path | cache | download. */
	source: string;
	step?: string;
	reason?: string;
	raised?: boolean;
	warnings?: IacEngineWarning[];
}

/**
 * `audit_log.changes` for a job that ran on an out-of-support, flagged or untested engine (IAC-P2f,
 * docs/design/iac-engine-selection.md §4.2; lib/iac-engine/audit.ts). One row per such job.
 */
export interface IacEngineWarningAuditChanges extends AuditChanges {
	event: "iac_engine.warning";
	job_id: string;
	environment_id: string | null;
	requested: string;
	resolved: string;
	step: IacEngineStep;
	codes: IacEngineAuditedCode[];
}

/** ArgoCD Application/resource health (packages/core/argocd). ArgoCD's fixed health set. */
export type ArgocdHealthStatus =
	| "Healthy"
	| "Progressing"
	| "Degraded"
	| "Suspended"
	| "Missing"
	| "Unknown";

/** ArgoCD sync state (status.sync.status). ArgoCD's fixed sync set. */
export type ArgocdSyncStatus = "Synced" | "OutOfSync" | "Unknown";

/**
 * The scan lifecycle shared by the chart-describe (CHART_SCAN) and IaC-safety (projectAddons)
 * flows: `unscanned` → `scanning` → `done` | `failed`.
 */
export type ScanStatus = "unscanned" | "scanning" | "done" | "failed";

/** Which GitOps wiring step died (packages/core/argocd `GitopsStatus.FailedStep`). */
export type GitopsFailedStep =
	| "argocd_install"
	| "git_token"
	| "repo_credentials"
	| "templates_missing"
	| "render"
	| "apply";

// One managed add-on's ArgoCD status (packages/core/argocd `AddOnHealth`). Health ∈
// {Healthy, Progressing, Degraded, Suspended, Missing, Unknown}; sync ∈ {Synced, OutOfSync,
// Unknown}.
export interface AddOnStatusEntry {
	health: ArgocdHealthStatus;
	sync: ArgocdSyncStatus;
}

/**
 * GitOps wiring outcome + apps-Application health snapshot for one DEPLOY (or the day-2
 * DETECT_DRIFT refresh). Mirrors the Go `argocd.GitopsStatus` (#574). Fail-loud contract:
 * `failed_step` set ⇒ the deploy died INSIDE the wiring and no health was read — render
 * every component Unknown, never a stale pass.
 */
export interface GitopsStatusReport {
	/** "gitops" when an apps destination repo is wired, "direct" otherwise. */
	mode: "gitops" | "direct";
	/** The customer's apps destination repo URL (gitops mode only). */
	apps_repo?: string;
	/** The ArgoCD Application syncing the apps repo ("apps"). */
	argocd_app?: string;
	/** The apps Application's status.sync.revision — the deployed commit. */
	revision?: string;
	/** Which wiring step died: argocd_install | git_token | repo_credentials |
	 *  templates_missing | render | apply. Absent ⇒ the wiring did not fail. */
	failed_step?: GitopsFailedStep;
	/** The wiring failure message, token-sanitized at the source (Go). */
	error?: string;
	/** The whole apps Application's aggregate health/sync — the honest fallback row. */
	app_health?: AddOnStatusEntry;
	/** Per-workload health from the apps Application's resources, keyed by name.
	 *  Empty = unreadable (an honest unknown), NOT "no services". */
	services?: Record<string, GitopsServiceHealth>;
	/** Non-fatal manifest-generation warnings (skipped service, unresolved binding endpoint,
	 *  unsatisfiable credential facet). No secret values — names only (Go `ManifestWarnings`). */
	manifest_warnings?: string[];
	/** Each bring-your-own namespace's admission mode as this deploy left it, and what its rules
	 *  refuse there (#6541). Absent when the environment has no BYO chart, or from a runner that
	 *  predates it. */
	byo_admission?: ByoAdmissionNamespaceReport[];
	/** Each GitOps-mode add-on whose seeded `addons/<id>.yaml` installs an older chart than the deploy
	 *  would seed (#6549, Go `AddonDrift`). Absent when nothing drifted, or from a runner that
	 *  predates it — that runner still puts the sentence in `manifest_warnings`. */
	addon_drift?: AddonDriftReport[];
	/** Each public service whose cert-manager certificate is not Ready, keyed by service name
	 *  (#10685, Go `Certificates`). Absent when every certificate is issued, on AWS (ACM), or from a
	 *  runner that predates it. */
	certificates?: Record<string, GitopsCertificateStatus>;
}

/**
 * One GitOps-mode add-on whose seeded manifest is behind the version the deploy would seed. Mirrors
 * Go `argocd.AddonDriftStatus`. Catalog names, a repo-relative path and version strings only.
 */
export interface AddonDriftReport {
	/** The catalog id (`ingress-nginx`). */
	addon_id: string;
	/** The manifest's path inside the apps repo (`addons/ingress-nginx.yaml`). */
	file: string;
	/** The Helm chart the file installs. */
	chart: string;
	/** The file's `spec.source.targetRevision`, exactly as written. */
	seeded_version: string;
	/** The version the deploy would seed: the catalog's, or the user's pin. */
	desired_version: string;
	/** The exact sentence the same deploy put in `manifest_warnings` for this add-on. A console that
	 *  reads `addon_drift` drops that entry and renders this row instead (see the Go field). */
	warning: string;
}

/** A BYO namespace's admission mode: the two the runner renders, or `refused` when its charts were
 *  not deployed. */
export type ByoAdmissionModeReport = "enforce" | "warn" | "refused";

/**
 * One bring-your-own namespace as a deploy left it (#6541). Mirrors the Go
 * `argocd.ByoAdmissionNamespaceStatus`. `reason` is the Go `ByoAdmissionReason` vocabulary, kept a
 * string here so a reason a newer runner adds still renders. No secret values: names, modes, and
 * the findings' object kinds, names and fields.
 */
export interface ByoAdmissionNamespaceReport {
	namespace: string;
	/** The ids of the charts in it, sorted. */
	charts: string[];
	mode: ByoAdmissionModeReport;
	/** The mode it had before this deploy; absent when it had none. */
	previous?: "enforce" | "warn";
	reason: string;
	/** What the rules refuse there, or would once it is in enforce: each live object's kind, name
	 *  and field, then Pod Security baseline's pod summaries. */
	findings?: string[];
	/** Why the cluster runs no admission policy; absent when it runs one. */
	policy_unavailable?: string;
	/** Per kind, whether this deploy checked the namespace. Absent for a refused namespace, and from a
	 *  runner before the checks were recorded — which the console must read as NOT checked. */
	checks?: ByoAdmissionCheckReport[];
}

/** One kind of check a deploy ran on a BYO namespace (#6541). Mirrors the Go `argocd.ByoAdmissionCheck`. */
export interface ByoAdmissionCheckReport {
	/** "Service", "Ingress", "Secret" or "PodSecurity". */
	kind: string;
	/** `checked`; `failed` (nothing is known about this kind); `enforced` (Pod Security in an enforce
	 *  namespace: the label already enforces). */
	state: "checked" | "failed" | "enforced";
}

/** One workload's ArgoCD resource status inside the apps Application (Go `argocd.ServiceHealth`):
 *  health/sync plus ArgoCD's per-resource health message ("Deployment exceeded its progress
 *  deadline…"); empty when healthy. */
export interface GitopsServiceHealth {
	health: ArgocdHealthStatus;
	sync: ArgocdSyncStatus;
	message?: string;
}

/** Why one service's cert-manager certificate is not Ready (Go `argocd.CertificateStatus`, #10685):
 *  the Ready condition's reason and message, and a failing ACME challenge's reason. Upstream words,
 *  never a key. */
export interface GitopsCertificateStatus {
	reason?: string;
	message?: string;
	challenge?: string;
}

// The cluster's aggregated Trivy-Operator vulnerability posture (packages/core/argocd
// `SecurityPosture`). `scanned=false` means Trivy-Operator isn't installed / no reports yet.
export interface SecurityReport {
	critical: number;
	high: number;
	medium: number;
	low: number;
	report_count: number;
	scanned: boolean;
	/**
	 * The most severe critical and high vulnerabilities, at most 20, one per (vulnerability,
	 * package, image). Absent from a runner older than the list, and when nothing critical or high
	 * was found.
	 */
	findings?: SecurityFinding[];
	/** Every such pair before the cap, so "20 of 140" can be said. Absent with `findings`. */
	findings_total?: number;
}

/**
 * One critical or high vulnerability in one running image, as the Trivy scan reported it. Every
 * string is the scanner's, clipped by the runner. Mirrors the Go `argocd.SecurityFinding`.
 */
export interface SecurityFinding {
	id: string;
	severity: "CRITICAL" | "HIGH";
	package: string;
	installed: string;
	/** Absent when no fixed version exists. */
	fixed?: string;
	title?: string;
	image: string;
	workload: string;
}

// Why a refresh delta was dismissed rather than counted as drift.
// Mirrors the Go `drift.NormalizedReason` (packages/core/drift/normalize.go).
//
// Every value but one says the delta is representational. `kubernetes_owned` does not: the
// resource DID change outside OpenTofu, and a component of the cluster owns that change (an AWS
// Load Balancer Controller security-group rule for a TargetGroupBinding that exists at scan
// time, or a GKE node pool's node count the cluster autoscaler moved within the pool's own
// bounds). A surface that renders reasons must not present it as "no change".
export type DriftNormalizedReason =
	| "empty_collection"
	| "undeclared_collection"
	| "computed_attribute"
	| "sensitivity_only"
	| "assignment_back_reference"
	| "inapplicable_field"
	| "kubernetes_owned";

// One resource whose every refresh delta was representational — a difference in how the
// provider encodes a value, not a difference in the infrastructure.
//
// `attributes` carries attribute PATHS and never VALUES: plan JSON values are plaintext
// secrets, and this shape reaches the job log, execution_metadata and Postgres.
export interface DriftNormalizedResource {
	address: string;
	type: string;
	attributes?: string[];
	reason: DriftNormalizedReason;
}

// Mirrors the Go `drift.Posture` (packages/core/drift). `unmanaged_known` is false for a
// refresh-only plan — it cannot see resources that exist in the cloud but not in state.
export interface DriftPosture {
	in_sync: boolean;
	drifted: number;
	details?: DriftDetail[];
	// What the detector examined and dismissed. Kept rather than dropped so the
	// dismissal is auditable — "0 drifted" with no trace is a control that cannot be
	// shown to have operated.
	normalized?: number;
	normalized_details?: DriftNormalizedResource[];
	unmanaged: number;
	unmanaged_known: boolean;
	scanned_at?: string;
}

// The headline totals of a PLAN job's stored Infracost breakdown
// (`execution_metadata.cost_breakdown`) — the top-level fields of the Go `infracost.CostBreakdown`
// (packages/core/infracost/types.go). Infracost emits every amount as a decimal STRING. The diff is
// the plan's monthly cost CHANGE; the total is the monthly cost after it. The job detail page's
// result block reads only these (the per-resource ranking is lib/plan/parse-cost.ts's).
export interface InfracostBreakdownTotals {
	currency?: string;
	totalMonthlyCost?: string;
	pastTotalMonthlyCost?: string;
	diffTotalMonthlyCost?: string;
}

// ── Verification gate (elench) ───────────────────────────────────────────────
// Mirrors the Go `verify.Report` (packages/core/verify/types.go). The deterministic
// policy gate runs between `tofu plan` and `tofu apply`; `not_evaluable` means the
// plan JSON lacked the information to judge a control — NEVER a silent pass.

export type VerifyStatus = "pass" | "fail" | "warn" | "not_evaluable";

export interface VerifyFinding {
	address: string;
	message: string;
}

export interface VerifyControlResult {
	id: string;
	title: string;
	severity: "high" | "medium" | "low";
	status: VerifyStatus;
	frameworks?: string[];
	provider: string;
	findings?: VerifyFinding[];
	/** Plain-language note on what this control could NOT inspect on this plan. */
	coverage?: string;
}

export interface VerifySummary {
	pass: number;
	fail: number;
	warn: number;
	not_evaluable: number;
}

export interface VerifyReport {
	verdict: VerifyStatus;
	catalog_version: string;
	provider: string;
	controls: VerifyControlResult[];
	summary: VerifySummary;
	/**
	 * "applied" on a report evaluated after the apply, against the state it wrote (an apply job's
	 * `verify_result`, and a receipt's `post_apply.report`). Absent on a report evaluated on the plan.
	 */
	phase?: "applied";
}

// Mirrors the Go `verify.PostApplyEvidence` — the verdict on what an apply produced, sealed into
// the receipt as `post_apply` and signed with it. The receipt's own `verdict`/`report` stay the
// pre-apply decision. Not a receipt-1 key, so `canonicalReceiptJson` encodes it sorted at every depth.
export interface VerifyPostApplyEvidence {
	/** SHA-256 of the state JSON the report was evaluated against. */
	state_sha256: string;
	verdict: VerifyStatus;
	report: VerifyReport;
	evaluated_at?: string;
}

// A waiver recorded in the receipt when an apply proceeded despite a failing
// control (the verdict itself is NOT rewritten — the exception explains why).
export interface RecordedException {
	controls: string[];
	reason: string;
	by: string;
	expiry?: string;
}

// jobs.verify_override — an authorized, time-boxed waiver attached to a DEPLOY job.
// The runner passes it to the fail-closed gate (packages/core/verify Override). `by`
// is set server-side to the authorizing actor; `expiry` is RFC3339.
export interface VerifyOverrideInput {
	controls: string[];
	reason: string;
	by: string;
	expiry?: string;
	/** Who ended the waiver before its expiry (user id), when someone did (Go `EndedBy`). */
	ended_by?: string;
	/** When it was ended early, RFC3339 (Go `EndedAt`): from then on it covers nothing. */
	ended_at?: string;
	/** The optional reason given for ending it (Go `EndedNote`). */
	ended_note?: string;
}

// Mirrors the Go `verify.Receipt` — the per-apply evidence record.
export interface VerifyReceiptBody {
	version: string;
	plan_sha256: string;
	/** The engine that RAN — the plan JSON's own version. */
	tofu_version?: string;
	/**
	 * The engine version the run was ASKED for: since IAC-P2d the version the engine resolver's
	 * deciding step yielded (pin, `.opentofu-version`, `required_version`, default, held, or the
	 * plan's engine); before it, the project's `iac_version`. Signed since #9070; absent on
	 * receipts signed before it. Not a receipt-1 key, so `canonicalReceiptJson` places it after
	 * the receipt-1 keys, sorted (#9069).
	 */
	tofu_version_requested?: string;
	/** What Alethia chose to run after the engine ratchet (IAC-P2d); absent on older receipts. */
	tofu_version_resolved?: string;
	/** The engine resolver's one-line why (IAC-P2d); absent on older receipts. */
	tofu_version_reason?: string;
	/** Why `tofu_version` is not `tofu_version_requested`; absent when they are the same release. */
	tofu_version_note?: string;
	provider_versions?: Record<string, string>;
	catalog_version: string;
	provider: string;
	verdict: VerifyStatus;
	report: VerifyReport;
	exception?: RecordedException;
	runner?: string;
	evaluated_at?: string;
	/** The post-apply verdict (Go `PostApplyEvidence`); absent on plan receipts and older ones. */
	post_apply?: VerifyPostApplyEvidence;
}

// Mirrors the Go `verify.SignedReceipt`. `algorithm` is "ed25519" when signed or
// "none" when a signing key was not configured.
export interface SignedReceipt {
	receipt: VerifyReceiptBody;
	algorithm: string;
	key_id?: string;
	signature?: string;
	/**
	 * base64(std) ed25519 public key the signature verifies under (#884). Lets an auditor
	 * self-verify a downloaded receipt offline. "Is this the org's key?" is answered out-of-band
	 * (the recorded key_id→public_key history / a Rekor anchor), never by trusting this field.
	 * Empty on unsigned receipts / pre-#884 signatures.
	 */
	public_key?: string;
	/**
	 * Transparency-log anchor (#885): offline proof this receipt's digest was entered into an
	 * append-only Rekor log. Populated console-side after the receipt is authenticated; absent
	 * when anchoring is disabled or the log was unreachable (anchoring is additive evidence).
	 * Mirrors the Go `verify.RekorAnchor`.
	 */
	rekor?: RekorAnchor;
}

// Mirrors the Go `verify.RekorInclusionProof` — the RFC 6962 Merkle audit path + signed
// checkpoint proving the entry is in the log tree.
export interface RekorInclusionProof {
	log_index: number;
	/** lowercase-hex Merkle root the audit path resolves to. */
	root_hash: string;
	tree_size: number;
	/** lowercase-hex sibling hashes (leaf→root). */
	hashes: string[];
	/** the log's signed tree head; stored for the consistency-monitor follow-on. */
	checkpoint?: string;
}

// Mirrors the Go `verify.RekorAnchor` — a self-contained, offline-verifiable Rekor inclusion
// proof for a receipt digest. The receipt BODY is never logged (a `hashedrekord` hash-only
// entry); the logged signature is a dedicated platform ECDSA-P256 anchor signature, separate
// from the ed25519 receipt signature.
export interface RekorAnchor {
	log_url?: string;
	/** lowercase-hex SHA-256 of the DER log public key. */
	log_id: string;
	log_index: number;
	/** log self-asserted integration time (Unix seconds, Rekor v1); not externally trustworthy. */
	integrated_time?: number;
	/** base64(std) canonicalized `hashedrekord` entry as logged (the Merkle leaf source). */
	body: string;
	inclusion_proof: RekorInclusionProof;
	/** base64(std) signed entry timestamp — the log key's signed inclusion promise (Rekor v1). */
	signed_entry_timestamp?: string;
	/** anchor-signature scheme, always "ecdsa-p256-sha256" today. */
	anchor_algorithm: string;
	/** base64(std) ASN.1-DER ECDSA-P256 signature over sha256(canonical receipt). */
	anchor_signature: string;
	/** base64(std) PEM-encoded ECDSA-P256 public key the anchor signature verifies under. */
	anchor_public_key: string;
}

// One captured (truncated) file from a scanned repo. Mirrors the Go `types.RepoFile`
// (packages/core/types/repo_digest.go).
export interface RepoFile {
	path: string;
	content: string;
	truncated?: boolean;
}

// Deterministic static analysis of a repository (ANALYZE_REPO job). Mirrors the Go
// `RepoDigest` (packages/core/types/repo_digest.go); fed to the model to infer a Project.
/**
 * What a re-scan on push came to (GIT-G12, lib/git/rescan/rescan.ts), recorded on its ANALYZE_REPO job
 * as `execution_metadata.rescan`. `signature` is the inferred stack's needs as sorted `<kind>:<engine>`
 * (lib/git/rescan/stack.ts), present once the stack was inferred; the next re-scan of the same source
 * compares against it.
 */
export interface RescanRecord {
	project_id: string;
	source_id: string;
	sha: string;
	signature?: string[];
	outcome: RescanOutcomeKind;
	/** `proposed`: the re-scan render job the change-PR writer queued. */
	render_job_id?: string;
	/** `refused`: why the writer refused to start. */
	reason?: string;
}

/** What one re-scan's end came to. */
export type RescanOutcomeKind =
	| "scan_failed"
	| "disabled"
	| "plan_refused"
	| "baseline"
	| "unchanged"
	| "nothing_to_add"
	| "no_actor"
	| "not_found"
	| "proposed"
	| "refused";

export interface RepoDigest {
	repo_url: string;
	ref?: string;
	scanned_at: string;
	file_count: number;
	truncated?: boolean;
	languages?: Record<string, number>;
	manifests?: RepoFile[];
	dockerfiles?: RepoFile[];
	compose?: RepoFile[];
	k8s_manifests?: RepoFile[];
	ci_configs?: RepoFile[];
	env_examples?: RepoFile[];
	signals?: string[];
	/** Monorepo-aware deployable services detected in the repo (path + runtime/port). */
	services?: DetectedService[];
}

// ── Alerting (dataroom/spec/mvp/25-alerting-notifications.md) ────────────────────────────

// alert_channels.config — non-secret channel settings. The sensitive material
// (a destination URL, the webhook signing secrets, a routing key or token) lives in the
// encrypted `secret` column, never here.
export interface AlertChannelConfig {
	// email channel: who receives the alert.
	recipients?: string[];
	/**
	 * email channel: send to a group of members resolved at each send instead of `recipients`.
	 * `owners_and_admins` is the organization's owners and admins (lib/alerts/recipients.ts), the
	 * destination the recommended rules use (lib/alerts/recommended.ts).
	 */
	audience?: "owners_and_admins";
	/**
	 * webhook channel: the body it is sent. `standard` (the default) is Alethia's own versioned body;
	 * `alertmanager` is Prometheus Alertmanager's webhook body (version 4), for receivers already
	 * written against it. Both are signed the same way.
	 */
	format?: WebhookFormat;
	/**
	 * webhook channel: when the previous signing secret stops signing after a rotation (ISO 8601).
	 * Not a secret — the console shows it, and "End now" clears it with the previous secret.
	 */
	signing_overlap_until?: string;
}

/** The body a webhook destination is sent (AlertChannelConfig.format). */
export type WebhookFormat = "standard" | "alertmanager";

// alert_rules.match — field-equality narrowing of an event type. Empty = "all
// events of this type". Compound/boolean expressions are an ee/ capability.
export interface AlertRuleMatch {
	job_types?: string[];
	project_ids?: string[];
	resource_types?: string[];
	actions?: string[];
	min_severity?: AlertSeverity;
	/** Only events about these environments (by id). Empty or absent = every environment. */
	environment_ids?: string[];
	/**
	 * Only events about environments in these stages. `production` is the production stage;
	 * `nonprod` is every other stage. An event that names no stage (an org-level signal such as a
	 * runner or a usage threshold) passes this filter only when it is absent or empty.
	 */
	stages?: AlertRuleStage[];
	/**
	 * Tell the rule's destinations again while an alert stays open and unacknowledged: `once`
	 * (default) never repeats; `1h` and `4h` send a reminder at that interval.
	 */
	repeat?: AlertRepeat;
	/**
	 * Tell chat, email and webhook destinations when the alert resolves. On-call destinations
	 * (PagerDuty, incident.io) are always told, because their incident must close.
	 */
	notify_on_resolve?: boolean;
}

/** The stage filter of a rule: the production stage, or every other stage. */
export type AlertRuleStage = "production" | "nonprod";

/** How often a rule reminds its destinations about an open, unacknowledged alert. */
export type AlertRepeat = "once" | "1h" | "4h";

/**
 * Why an alert was resolved (alerts.resolved_reason): the condition ended on its own (`auto`), it
 * ran out unanswered (`expired`, an approval nobody decided), a person resolved it (`person`), or
 * the rule that opened it was changed or deleted (`rule_changed`).
 */
export type AlertResolvedReason = "auto" | "expired" | "person" | "rule_changed";

/** How one delivery attempt ended (alert_delivery_attempts.outcome). */
export type AlertDeliveryAttemptOutcome = "sent" | "failed";

// alert_deliveries.context — the rendered event payload captured at emit time, so
// a delivery is replayable and the Activity view is self-describing. Fields are
// optional because they vary by source (authz vs jobs vs connector health).
export interface AlertEventContext {
	title: string;
	summary?: string;
	severity?: AlertSeverity;
	// authz / governance sources
	actor_id?: string;
	action?: string;
	resource_type?: string;
	resource_id?: string;
	reason?: string;
	// job / project sources
	job_id?: string;
	job_type?: string;
	project_id?: string;
	// connector source
	connector_slug?: string;
	// The environment a job, drift or cluster event is about, and its stage.
	environment_id?: string;
	environment_stage?: EnvironmentStage;
	// The specific thing the event is about, when it is one of these.
	cluster_id?: string;
	runner_id?: string;
	connection_id?: string;
	approval_id?: string;
	promotion_id?: string;
	// deep link into the console
	link?: string;
	/**
	 * A stable identity for the condition this event reports (for example
	 * `audit-stream:<destination id>`). On-call destinations use it as their dedup key, so a
	 * repeat updates one incident and a `resolved` event closes it.
	 */
	subject_key?: string;
	/**
	 * The alert this delivery tells about (alerts.id), set by the pipeline, never by an emit site.
	 * On-call destinations prefer it as their dedup key: one alert is one incident.
	 */
	alert_id?: string;
	/**
	 * True when this event reports that the condition named by `subject_key` has ended. PagerDuty
	 * then sends `resolve` for that dedup key instead of opening an incident, and incident.io sends
	 * `status: "resolved"`.
	 */
	resolved?: boolean;
	/**
	 * True when this alert was not raised by an event but found already true when its rule was turned
	 * on (lib/alerts/catch-up.ts). The alert's timeline says so; the condition itself is real.
	 */
	caught_up?: boolean;
}

/**
 * Why a destination was switched off by Alethia rather than by its owner (alert_channels.retired_reason):
 * its type is no longer offered (Slack, Rocket.Chat, Discord), or it is a Microsoft Teams destination
 * still pointing at an Office 365 connector URL, which Microsoft retired in May 2026.
 */
export type AlertChannelRetiredReason = "type_removed" | "teams_connector_url";

// email_suppression.detail — the salient bits of the SES bounce/complaint
// notification that produced the suppression, kept for audit/debugging.
export interface EmailSuppressionDetail {
	// SES feedback id (bounce/complaint) — also the natural idempotency key.
	feedback_id?: string;
	// Original outbound message id, when the event carries it.
	ses_message_id?: string;
	// Bounce classification (e.g. "Permanent" / "General").
	bounce_type?: string;
	bounce_sub_type?: string;
	// Complaint feedback type (e.g. "abuse").
	complaint_feedback_type?: string;
	// Remote MTA diagnostic text, if any.
	diagnostic?: string;
}

/**
 * Payload of a staged project change (project_changes.payload). It's a cloud-indifferent
 * component-config delta whose shape depends on component_type (database, cache, …), so it
 * is intentionally an open record rather than one fixed interface — the canvas diff and
 * applyStagedChanges validate it against the matching drizzle-zod schema before it lands.
 */
export type StagedChangePayload = Record<string, unknown>;

/**
 * Cloud-indifferent cluster node capability (project_cluster.node_size). The Go catalog
 * resolver maps it to the nearest per-provider instance type at provision time.
 */
export interface NodeSize {
	vcpu: number;
	memory_gb: number;
}

/**
 * Provider-nuance bag on a cloud inventory row (cloud_* tables' `attributes`). The typed columns
 * carry the cross-cloud common shape; this holds the genuinely provider-specific extras
 * (e.g. AWS `arn`, Azure `resource_group`, GCP `self_link`, tags) — heterogeneous by design, so a
 * constrained primitive map rather than one fixed interface.
 */
export type CloudInventoryAttributes = Record<
	string,
	string | number | boolean | null | string[]
>;

/**
 * The reconnaissance-sensitive attributes of an inventory row (CIDRs, IPs, endpoints, DNS domains).
 * Sealed with AES-GCM into the `sensitive` text column (via inventory/upsert `sealSensitive`) and
 * decrypted only on read (`openSensitive`). All values are strings (the AES envelope stores a
 * `Record<string,string>`). We never store raw resource tags.
 */
export interface CloudSensitiveAttrs {
	cidr_block?: string;
	private_ip?: string;
	public_ip?: string;
	endpoint?: string;
	domain?: string;
	repository_url?: string;
}

// ============================================================
// Classification enforcement. Stored on `classification_value.enforcement` (nullable).
// ============================================================

/**
 * The promotion-gate policy a classification value imposes on any environment carrying it.
 * When an env is tagged with a value that has this config, promotions INTO that env inherit
 * these gates on top of the env's own protection rules — the label drives the policy. Null on
 * the column ⇒ the value is inert (the default). See lib/promotions/gates.ts.
 */
export interface ClassificationEnforcement {
	/** Force manual approval on promotions into an env carrying this value. */
	require_approval: boolean;
	/** Force the elench verify gate on those promotions. */
	require_verify_pass: boolean;
	/** Minimum distinct approvals when approval is required (≥ 1). */
	min_approvals: number;
}

/**
 * The frozen per-dimension classification captured into a job's `config_snapshot` at
 * enqueue time (B1.1). Keyed by classification dimension `key`; each entry is the sorted,
 * de-duplicated list of assigned value slugs on that dimension. Environment-level
 * assignments OVERRIDE the project's values per dimension (the environment is the more
 * specific scope); dimensions the environment doesn't touch inherit the project's values.
 * Keys and value arrays are sorted so the snapshot's `configuration_hash` is deterministic
 * regardless of DB row order. The runner (B1.2+) maps this onto per-cloud resource
 * tags/labels. Built by `resolveClassificationSnapshot` (lib/classification/snapshot.ts).
 */
export interface ClassificationSnapshot {
	/** dimension `key` → sorted, de-duplicated assigned value slugs */
	[dimension: string]: string[];
}

// ============================================================
// Environment promotion (Phase 2). Stored on environment_promotions / _protection_rules.
// ============================================================

/** Who may approve a promotion into a protected environment. Stored on `environment_protection_rules.approvers`. */
export interface ApproverSpec {
	/** Explicit user ids allowed to approve. */
	user_ids: string[];
	/** A built-in role (owner/admin/operator/…) whose members may approve; null = only listed users. */
	role: string | null;
	/** How many distinct approvals are required. */
	min_count: number;
}

/** A single field's before/after in a promotion UPDATE. */
export interface ComponentFieldChange {
	from: unknown;
	to: unknown;
}

/** One component's change in a promotion changeset. `key` is the component_type for singletons,
 * else the resource `name` (source_repos: `repo_url|scan_path`). */
export interface ComponentChange {
	component_type: string;
	key: string;
	op: "CREATE" | "UPDATE" | "DELETE";
	/** Structural field diffs (UPDATE only). */
	fields?: Record<string, ComponentFieldChange>;
}

/** The promotable delta from a source env's design to a target env's, plus a human summary.
 * Stored on `environment_promotions.diff_summary`. */
export interface PromotionDiff {
	changes: ComponentChange[];
	summary: string[];
	/** Whether the actor opted into applying DELETEs (target-only components). */
	include_removals: boolean;
}

/** Per-rule outcome of a protection-gate evaluation. */
export interface GateResult {
	type:
		| "predecessor_healthy"
		| "manual_approval"
		| "verify_pass"
		| "soak_timer"
		| "cost_delta";
	status: "pass" | "fail" | "pending" | "skipped";
	detail: string;
}

/** The overall gate evaluation for a promotion. Stored on `environment_promotions.gate_evaluations`. */
export interface GateEvaluation {
	overall: "pass" | "blocked" | "pending_approval";
	results: GateResult[];
	/** RFC3339 timestamp of the evaluation. */
	evaluated_at: string;
}

// ── Generative dashboard DSL (Elench "build_dashboard" tool) ─────────
// A small, renderable block list the AI agent emits; the console interprets it with
// grayscale primitives (no charting library). Kept intentionally minimal.

/** A single headline metric (big number/value + optional caption). */
export interface DashboardStatBlock {
	kind: "stat";
	title: string;
	value: string | number;
	sub?: string;
}

/** A categorical comparison rendered as vertical grayscale bars. */
export interface DashboardBarBlock {
	kind: "bar";
	title: string;
	data: Array<{ label: string; value: number }>;
}

/** A trend rendered as an ink-weight sparkline. */
export interface DashboardLineBlock {
	kind: "line";
	title: string;
	points: number[];
	label?: string;
}

/** A compact key/value grid (a set of labelled cells). */
export interface DashboardGridBlock {
	kind: "grid";
	title: string;
	cells: Array<{ label: string; value: string | number }>;
}

/** One renderable dashboard block (discriminated by `kind`). */
export type DashboardBlock =
	| DashboardStatBlock
	| DashboardBarBlock
	| DashboardLineBlock
	| DashboardGridBlock;

/** A full generative dashboard: a title and an ordered list of blocks. */
export interface DashboardSpec {
	title: string;
	blocks: DashboardBlock[];
}

/**
 * The recorded `input` of a break-glass action (breakglass_audit.input, and the
 * approval-binding surface). Deliberately a small, explicit shape — NOT
 * Record<string, unknown> — so what an operator asked to do is legible in the
 * immutable audit forever. Every field is optional because the relevant subset
 * depends on the action (see lib/breakglass/catalog.ts); the dispatcher validates
 * per-action required fields with zod before writing the row.
 */
export interface BreakglassActionInput {
	/** unstick_env: the explicit CAS precondition — the env must currently be in one of these. */
	expectedFrom?: ProjectStatus[];
	/** unstick_env: the target status to move the env to (the CAS `to`). */
	to?: ProjectStatus;
	/** force_release_state_lock / state_surgery: the tofu state object key. */
	stateKey?: string;
	/** drain_runner / restart_runner: the fleet-action "why" reason token echoed to the ledger. */
	fleetReason?: string;
	/** orphan_detect / orphan_clean: the run scope these are constrained to (never account-wide). */
	projectId?: string;
	environmentId?: string;
	/** state_surgery: a free-form operator description of the intended repair (audit only). */
	surgeryNote?: string;
	/** replay_webhook: whether the replay suppressed the branded emails (default true). */
	suppressEmails?: boolean;
	/**
	 * replay_webhook: whether the replay suppressed the invoice.payment_failed backup-card retry
	 * (default true — a replay re-processes state, it must not re-charge a customer unless opted in).
	 */
	suppressPaymentRetry?: boolean;
}

// ── Elench widget grid (per-chat bento canvas) ─────────
// Structured tool results pin to a 5-column grid next to the chat as widgets
// (`thread_widgets` rows). A widget either replays a read tool (`source` set) or
// renders a frozen DashboardBlock (`block` set, from an exploded build_dashboard).

/** The replayable tool call behind a live widget (`null` args = call with no input). */
export interface WidgetSource {
	/** Tool name from the AI tool registry (read tools only). */
	tool: string;
	args: Record<string, unknown> | null;
}

/** live = refetches via `source` on an interval; frozen = a pinned snapshot. */
export type WidgetMode = "live" | "frozen";

/** How a widget renders (drives the body renderer + default size). */
export type WidgetKind = "table" | "stat" | "bar" | "line" | "keyvalue";

/** The data payload a widget renders: a tool output snapshot or a dashboard block. */
export interface WidgetData {
	/** Snapshot of the source tool's output (tool-driven widgets). */
	output?: unknown;
	/** A single generative dashboard block (exploded build_dashboard widgets). */
	block?: DashboardBlock;
}

/** One widget inside a saved artifact — a portable thread_widgets row (no ids). */
export interface ArtifactWidget {
	kind: WidgetKind;
	title: string;
	source: WidgetSource | null;
	data: WidgetData;
	mode: WidgetMode;
	position: { x: number; y: number };
	size: { colspan: number; rowspan: number };
}

/** A saved artifact's payload (`agent_artifacts.spec`): widgets + relative layout.
 * kind "widget" = one entry; "dashboard" = a whole grid, positions normalized. */
export interface ArtifactSpec {
	widgets: ArtifactWidget[];
}

/**
 * One pinned knowledge document on `agent_context.documents` — the analogue of a file in a
 * Claude Project's knowledge base. Every document rides the system prompt of every chat in
 * that scope, so each one is a named, individually removable unit rather than one opaque blob.
 */
export interface KnowledgeDoc {
	id: string;
	title: string;
	content: string;
	/** ISO-8601. Stored as a string so the JSONB round-trips without a Date revival step. */
	updated_at: string;
}

/**
 * One priced resource from an Infracost breakdown, persisted on `environment_cost.resources`.
 * `address` is the Terraform address — the same key the drift map uses — so a cost line can be
 * attributed back to the canvas card that designed it.
 */
export interface CostResourceLine {
	address: string;
	resourceType: string;
	monthlyCost: number;
}

// ── Contract formation and consumer rights (#2372) ───────────────────────────

/**
 * Request evidence on `legal_acceptance.evidence` — the minimum that makes an acceptance
 * attributable to a person at a moment.
 *
 * Deliberately narrow. It is personal data, and every field beyond attribution is data we would
 * have to justify holding for the life of a contract; a session id, a referrer or a device
 * fingerprint would not make the acceptance any more provable.
 */
export interface LegalAcceptanceEvidence {
	/** The submitting IP, as observed. May be null behind a proxy that strips it — recorded as null
	 *  rather than as a placeholder, so an absent value never reads as a real one. */
	ip: string | null;
	userAgent: string | null;
	/** ISO-8601, as the CLIENT reported it. Kept alongside the server's `accepted_at`: a large gap
	 *  between the two is itself a signal, and reconciling them later needs both. */
	clientTimestamp: string | null;
	/** How the acceptance was presented — which surface rendered the checkbox or the order button. */
	surface: "signup" | "console-gate" | "checkout";
}

/** A billing address as GIVEN, snapshotted on `commerce_order.billing_address`. Free-form lines
 *  rather than a normalized shape: address formats differ by country, and normalizing would lose
 *  what the payer actually wrote — which is the thing the record has to preserve. */
export interface CommerceBillingAddress {
	line1: string;
	line2: string | null;
	city: string;
	postalCode: string;
	/** Region/state/province, where the country uses one. */
	region: string | null;
	/** ISO 3166-1 alpha-2, upper-case. Mirrors `commerce_order.billing_country`. */
	country: string;
}

/**
 * The legal documents in force when an order was placed, on `commerce_order.document_versions`.
 * Version AND hash for each, so the order names text that can still be reproduced.
 */
export interface CommerceDocumentVersions {
	documents: {
		id: string;
		version: string;
		hash: string;
	}[];
}

// ── Privacy operations (#2373) ───────────────────────────────────────────────

/**
 * What a privacy case covers, and what was actually done — on `privacy_case.scope` and, after the
 * fact, on `privacy_erasure_tombstone.scope`.
 *
 * `pseudonymized` is separate from `erased` because they are different outcomes with different
 * consequences. Deleting a row that other tenants' records point at (a message author, a job's
 * actor) would break THEIR data, so the identifier is replaced instead and the record stays
 * coherent. Recording that as "erased" would overstate what happened; omitting it would understate
 * it. Both are wrong in a way the subject is entitled to know about.
 */
export interface PrivacyCaseScope {
	/** Tables from which rows were removed outright. */
	erased: string[];
	/** Tables where the identifier was replaced but the row was kept, with why. */
	pseudonymized: { table: string; reason: string }[];
	/** Tables deliberately NOT touched, with the obligation that requires keeping them. */
	retained: { table: string; basis: string }[];
	/** Third parties told to erase, and whether each confirmed. */
	vendors: { name: string; notifiedAt: string; confirmedAt: string | null }[];
}

/**
 * Structured detail on one `privacy_case_event`.
 *
 * ⚠️ It must NEVER carry the subject's personal data. The ledger outlives the erasure it records, so
 * anything copied in here is data that survived a deletion — inside the very machinery that
 * performed it. Counts, table names and reasons; never values.
 */
export interface PrivacyEventDetail {
	/** One line of what happened, safe to show the subject. */
	summary: string;
	/** Optional counts, e.g. `{ rows_erased: 412 }`. Numbers only. */
	counts?: Record<string, number>;
	/** Tables involved, when the event is about specific ones. */
	tables?: string[];
}

/**
 * The signed manifest that ships with an export, on `privacy_case.export_manifest`.
 *
 * An archive with no manifest is a bag of files the recipient has to trust. The manifest says what
 * was included, what each part contains, and the digest of the archive it describes — so a person
 * can verify they received what we said we sent, and we can show later what that was.
 */
export interface PrivacyExportManifest {
	/** Manifest schema version, so an old export stays readable. */
	version: 1;
	/** ISO-8601, when the archive was produced. */
	generatedAt: string;
	/** SHA-256 of the archive bytes, lower-case hex. */
	archiveSha256: string;
	/** Byte length of the archive, so a truncated download is detectable. */
	archiveBytes: number;
	/** One entry per file inside, in the order they appear. */
	parts: {
		path: string;
		/** What this part holds, in plain language. */
		describes: string;
		rows: number;
		sha256: string;
	}[];
	/** Ed25519 signature over the canonical manifest body, base64. Null when signing is unavailable. */
	signature: string | null;
	/** The key that signed it, so the signature can be checked later. Null when unsigned. */
	signingKeyId: string | null;
}

/**
 * What the client that ran `alethia login` said about itself, on `cli_logins.client_metadata`.
 *
 * Every field here is **attacker-controllable** — it arrives on the unauthenticated
 * `/api/auth/cli/start` request, from a process nobody has authenticated yet. That is exactly
 * why the three of them live together in one column instead of being spread across the table
 * next to `request_ip`: `request_ip` is read from the deployment's trusted proxy header and is
 * server-derived, these are not, and a reader of the schema must not have to guess which is
 * which. Render them as a claim the user is being asked to weigh ("this device says it is
 * alethia-cli v0.42 on macOS"), never as a fact the control plane is asserting.
 *
 * Null on any row written before the client registered, and on any field the client omitted.
 */
export interface CliDeviceClientMetadata {
	/** The product name the client reported, e.g. `alethia-cli`. */
	client_name: string | null;
	/** The version the client reported, e.g. `0.42.1`. */
	client_version: string | null;
	/** The `user-agent` header on the registration request. */
	user_agent: string | null;
}

/**
 * `pending_org_setups.billing` (#5445) — the billing details a customer typed at the create-a-team
 * checkout, kept server-side so a setup resumed from ANY tab (or after the tab that paid is gone)
 * still sends the tax id to the Stripe customer and still honours "use as the team's address".
 * The same shape as the checkout form's `CollectedBilling`. Nulled once the setup is declared.
 */
export interface PendingOrgSetupBilling {
	name: string;
	line1: string;
	line2?: string;
	city: string;
	state?: string;
	postalCode: string;
	country: string;
	/** A Stripe tax-id `type` from `lib/billing/tax-ids.ts`. */
	taxType: TaxIdType;
	taxValue: string;
	useAsPrimary: boolean;
}

// ── Elench drafts (ADR 0001 §3.1, `elench_drafts`) ───────────────────────────
//
// A draft's content is `text` (held once, as a column) plus the three JSONB fields below. The
// shapes are the ones `contentSchema` in lib/elench/draft-content.ts admits; that schema, not this
// file, is what validates a write. None of these carries draft text except as offsets into it, and
// the two markers carry none at all.

/** Which send a draft claim is: the thread's first message, or a later turn of a listed thread. */
export type ElenchDraftSendKind = "first" | "later";

/**
 * One mention pill on `elench_drafts.mentions`: the resource it names and the span `[start, end)`
 * of the draft text, in UTF-16 offsets, that holds its `"@" + label`. One entry per pill, not per
 * distinct resource.
 */
export interface ElenchDraftMention {
	id: string;
	type: MentionType;
	label: string;
	start: number;
	end: number;
}

/**
 * `elench_drafts.cell_target`: the widget-grid cell the draft's text is aimed at (the routes'
 * `{ x, y }` shape, x in 0-4). Part of the content: set only by a failed cell prompt, kept by a
 * release, emptied with the text by a consume.
 */
export interface ElenchCellTarget {
	x: number;
	y: number;
}

/**
 * `elench_drafts.failed_send`: a send of this draft was claimed and then released. It holds no
 * text; the text is the draft's. `turnId` is null only when the thread already holds the claimed
 * turn id with another text, so the next claim must mint a fresh one. `uncertain` is true only when
 * the server cannot know whether a later turn's route accepted it.
 */
export interface ElenchFailedSend {
	turnId: string | null;
	kind: ElenchDraftSendKind;
	/** A failure code, never model output or the user's text. */
	error: string;
	/** ISO-8601, the server's clock. */
	at: string;
	uncertain: boolean;
}

/**
 * `elench_drafts.last_sent`: the last claim of this draft that was consumed (became a turn). It
 * holds no text; it is how another tab learns that the draft it showed was sent elsewhere.
 */
export interface ElenchLastSent {
	turnId: string;
	kind: ElenchDraftSendKind;
	/** ISO-8601, the server's clock. */
	at: string;
}

/**
 * `project_addons.gitops_bump`: the pull request Alethia opened in the customer's apps repo to move a
 * GitOps-mode add-on's `spec.source.targetRevision` to a newer chart version (#6549). One per add-on
 * row; it describes the latest version offered. Holds no secret: a pull-request number and URL, a
 * branch name and version strings.
 */
export interface GitopsBumpRecord {
	/** The chart version the pull request moves the file to. */
	version: string;
	/** The git provider that hosts the apps repo. */
	provider: "github" | "gitlab" | "bitbucket";
	/** The provider's pull-request number. */
	number: number;
	/** The pull request's web URL, which the Deploy tab and the add-on card link to. */
	url: string;
	/** The head branch, deterministic per add-on and version. */
	branch: string;
	/** Where the pull request stands. `declined` is one the user closed without merging; it is never
	 *  reopened without an explicit ask. */
	state: "open" | "merged" | "declined";
	/** The user whose click opened it. */
	opened_by: string;
	/** When this record was last written (ISO). */
	updated_at: string;
}

// ── The Bulgarian фактура (#7367, INV-S) ─────────────────────────────────────

/** One party on a фактура: the supplier or the recipient (Art. 114(1), points 4 and 5 ЗДДС). */
export interface FacturaParty {
	/** The legal name as printed. */
	name: string;
	/** The postal address as printed, one entry per line. */
	addressLines: string[];
	/** ISO 3166-1 alpha-2, upper-case. */
	country: string;
	/** Identification numbers as printed: the ЕИК, a VAT number, or another register number. */
	identifiers: { label: string; value: string }[];
}

/** One line of a фактура: the service, its quantity, unit price and amount (Art. 114(1), points 6-9). */
export interface FacturaLine {
	description: string;
	quantity: number;
	/** The unit price in the invoice currency's minor unit. */
	unitAmountMinor: number;
	/** The line amount in the invoice currency's minor unit. */
	amountMinor: number;
	/** The service period the line covers (YYYY-MM-DD), when it has one. */
	periodStart: string | null;
	periodEnd: string | null;
	/**
	 * The Н-18 tax group of the line (Наредба Н-18 чл. 27, ал. 1; lib/billing/factura/vat-treatment.ts
	 * `taxGroupOf`). Present on a registered supplier's Stripe document, absent on every earlier row.
	 */
	taxGroup?: FacturaTaxGroup;
	/** The line's VAT rate in percent, with `taxGroup`. */
	vatRatePercent?: number;
	/** The line's VAT in the currency's minor unit, with `taxGroup`. The lines' VAT adds up to `vatMinor`. */
	vatMinor?: number;
}

/** A Наредба Н-18 tax group: "А" no VAT charged, "Б" the standard 20% (чл. 27, ал. 1). */
export type FacturaTaxGroup = "А" | "Б";

/**
 * The Наредба Н-18 чл. 52о, ал. 1, т. 3-6 data a фактура carries so that it replaces the e-shop's
 * per-payment document (чл. 52о, ал. 3): the shop, the order, the payment and its QR code
 * (lib/billing/factura/snapshot.ts). The lines' tax groups (т. 5) are on the lines.
 */
export interface FacturaEshopDocument {
	/** The e-shop's unique number, as the NRA assigned it on registration (Прил. 33). */
	eshopNumber: string;
	/** The unique customer order number (т. 3). */
	orderNumber: string;
	/** The reference number of the financial transaction (т. 4): the Stripe PaymentIntent id. */
	transactionReference: string;
	/** The payment method (т. 5): a stable code and the printed label. */
	paymentMethod: { type: string; label: string };
	/** The moment of payment in Sofia: YYYY-MM-DD and HH:MM:SS, as the QR code encodes it. */
	paidOn: { date: string; time: string };
	/** The sale's total in EUR, two decimals with a dot, as the QR code encodes it. */
	totalEur: string;
	/**
	 * The discount Stripe applied to the order, net of VAT, in EUR with two decimals: the Прил. 38
	 * `ord_disc` of this order (packages/nra audit-input.ts `discountEur`). Absent when there was none,
	 * and on every document issued before it was recorded.
	 */
	discountEur?: string;
	/** The exact text the QR code encodes (Прил. 18а), ASCII. */
	qrPayload: string;
}

/**
 * `factura.vies_evidence`: what VIES said about the recipient's VAT number when a reverse-charge
 * фактура was issued (lib/billing/factura/issue.ts). The evidence for Art. 21(2): the number, its
 * state, the verdict and when it was asked.
 */
export interface FacturaViesEvidence {
	/** ISO 3166-1 alpha-2 of the recipient. */
	country: string;
	/** The VAT number checked, with its prefix. */
	vatNumber: string;
	/**
	 * VIES's answer; `unavailable` when no answer could be had. A reverse-charge фактура is issued on an
	 * `unavailable` answer only with `prior` (lib/billing/factura/issue.ts); without one it is held.
	 */
	verdict: "valid" | "invalid" | "unavailable";
	/** When VIES answered (ISO 8601); null when it did not. */
	checkedAt: string | null;
	/** VIES's consultation number, when it gave one. */
	requestIdentifier: string | null;
	/** The registered name VIES disclosed, when it did. */
	name: string | null;
	/** Why no answer could be had, for `unavailable`. */
	reason: string | null;
	/**
	 * For an `unavailable` answer: the EARLIER confirmation that the same number was valid, on which
	 * the reverse charge was applied (research stripe-direct-open-questions-2026-12.md §11). Absent on
	 * every other evidence.
	 */
	prior?: FacturaViesPrior;
}

/** An earlier confirmation that a VAT number was VIES-valid (`FacturaViesEvidence.prior`). */
export interface FacturaViesPrior {
	/**
	 * Where it was found: `factura`, an earlier фактура whose own VIES answer was `valid`;
	 * `stripe_tax_id`, Stripe's verification of the customer's tax id (`verification.status = verified`,
	 * which Stripe checks against VIES when the id is entered).
	 */
	source: "factura" | "stripe_tax_id";
	/** The earlier фактура's number, or the Stripe tax id (`txi_…`). */
	reference: string;
	/** When VIES confirmed it (ISO 8601), when known. */
	checkedAt: string | null;
	/** VIES's consultation number of that confirmation, when known. */
	requestIdentifier: string | null;
}

/**
 * The EUR equivalent printed on a фактура in another currency (Art. 114(5) ЗДДС): the taxable amount
 * and the tax in euro cents, the rate used and the date it is for.
 */
export interface FacturaEurEquivalent {
	taxBaseEurMinor: number;
	vatEurMinor: number;
	/** EUR per one unit of the invoice currency, an 8-place decimal string. */
	rate: string;
	/** The publication date of the rate (YYYY-MM-DD). */
	rateDate: string;
	/** Where the rate came from, e.g. `ECB:2027-01-15`. */
	source: string;
}

/**
 * Every Art. 114 field of an issued фактура or credit note, on `factura.snapshot`. The PDF is
 * rendered from this and nothing else, so the stored document can be reproduced from the row.
 * It is written once, at issue; the row is immutable (the trigger in programmables.sql).
 */
export interface FacturaSnapshot {
	/** The shape of this snapshot, so a later reader can tell old rows from new ones. */
	version: 1;
	/** The document name as printed: "ФАКТУРА" or "КРЕДИТНО ИЗВЕСТИЕ". */
	documentName: string;
	/** The ten-digit number, as on the row. */
	number: string;
	/** YYYY-MM-DD, as on the row. */
	issueDate: string;
	/** The date of the chargeable event (YYYY-MM-DD), as on the row. */
	chargeableDate: string;
	supplier: FacturaParty;
	recipient: FacturaParty;
	lines: FacturaLine[];
	/** ISO 4217, upper-case. */
	currency: string;
	/** The taxable amount, in the currency's minor unit. */
	taxBaseMinor: number;
	/** The VAT charged, in the currency's minor unit (0 while the supplier is not VAT-registered). */
	vatMinor: number;
	/** The amount payable, in the currency's minor unit. */
	totalMinor: number;
	/** The ground for charging no VAT, e.g. "чл. 113, ал. 9 ЗДДС"; null when VAT is charged. */
	noVatGround: string | null;
	/** Present exactly when `currency` is not EUR. */
	eurEquivalent: FacturaEurEquivalent | null;
	/** For a credit note: the фактура it corrects. Null on a фактура. */
	original: { number: string; issueDate: string } | null;
	/**
	 * For a credit note: why it was issued, as printed (Art. 115(3) ЗДДС asks for the reason). Absent
	 * on a фактура, and on rows written before credit notes existed (#7369).
	 */
	reason?: string | null;
	/** Stripe's own number for the paid invoice, printed as a reference. */
	stripeInvoiceNumber: string | null;
	/**
	 * Where the document came from (L6b). Absent on rows written before the `manual` source existed,
	 * all of which are `stripe`. Decides the payment note printed on the document.
	 */
	source?: "stripe" | "manual";
	/**
	 * The VAT treatment the document was issued under (lib/billing/factura/vat-treatment.ts). Absent
	 * on rows written before L6b, all of which are `unregistered` (Art. 113(9)).
	 */
	vatTreatment?: FacturaVatTreatment;
	/** The VAT rate in percent when VAT is charged (Art. 114(1), point 11); absent or null otherwise. */
	vatRatePercent?: number | null;
	/** The operator's reference for a manual document (a contract or payout id), printed as such. */
	reference?: string | null;
	/**
	 * The Н-18 чл. 52о data of a Stripe фактура that is the e-shop's per-payment document (чл. 52о,
	 * ал. 3). Present on a registered supplier's Stripe фактура for a card payment; absent otherwise.
	 */
	eshop?: FacturaEshopDocument | null;
	/** For a Stripe credit note issued by a registered supplier: the Stripe refund it records. */
	refundReference?: string | null;
}

/**
 * The VAT treatment of a фактура (lib/billing/factura/vat-treatment.ts):
 *  - `unregistered`: the supplier is not VAT-registered; no VAT, Art. 113(9);
 *  - `domestic`: a supply in Bulgaria by a registered supplier; VAT at the standard rate;
 *  - `eu_consumer`: a service to a consumer in another member state, under the EU-wide EUR 10,000
 *    threshold; Bulgarian VAT at the standard rate (the Stripe checkout only);
 *  - `eu_reverse_charge`: a service to a business in another member state; no VAT, Art. 21(2), the
 *    recipient accounts for it (reverse charge);
 *  - `outside_scope`: a service to a business outside the EU; no VAT, Art. 21(2).
 */
export type FacturaVatTreatment = "unregistered" | "domestic" | "eu_consumer" | "eu_reverse_charge" | "outside_scope";

// ── Paddle Billing (L1) ───────────────────────────────────────────────────────

/**
 * `paddle_transaction.custom_data` — what the console puts on a Paddle transaction when it creates
 * one server-side, echoed back by Paddle on every `transaction.*` event. Checkout always opens a
 * server-created transaction, so this cannot be set or altered client-side.
 */
export interface PaddleTransactionCustomData {
	/** The organization the purchase is for (uuid). */
	organizationId: string;
	/** What is being bought. */
	kind: "plan" | "ai_tier" | "credit_pack" | "usage_charge";
	/** The plan (`pro`, …) or AI tier (`ai_plus`, …) ordered; absent for packs and charges. */
	plan?: string;
	/** The `commerce_order` row the checkout was opened for, when there is one (uuid). */
	commerceOrderId?: string;
	/** The user who opened the checkout (uuid). */
	userId?: string;
	/** For a `credit_pack`: how many AI credits it buys (one of `AI_CREDIT_PACKS`). */
	credits?: number;
}

// ── Gifted plan time (#7984) ──────────────────────────────────────────────────

/** The plan a gift or pass carries: Pro only (`pro`). Mirrors `GIFT_PLANS` (plan-gifts.ts). */
export type PlanCreditPlan = "pro";

/** How a credit was applied. Mirrors `PLAN_CREDIT_MODES` (lib/db/schema/plan-gifts.ts). */
export type PlanCreditApplied = "granted" | "extended" | "renewal_deferred";

/** What a credit's organization falls back to when it ends. */
export type PlanCreditFallback = "hobby" | "own_plan";

/**
 * Who a due notice is for. Resolved by the sender at delivery from the org's CURRENT membership, so a
 * person who left between the write and the send is not told: the org's owners and every member who
 * holds the billing permission (ruling of 2026-11-28).
 */
export type PlanCreditNoticeAudience = "owners_and_billing_admins";

/**
 * `plan_credit_event.payload` — one shape per event kind, discriminated by `kind` (the same value as
 * the row's `kind` column). The due notices (`credit_ending`, `credit_ended`) carry everything a
 * template needs, so the sender reads no other table. A pass event never names who redeemed it.
 */
export type PlanCreditEventPayload =
	| { kind: "gift_created"; plan: PlanCreditPlan; termMonths: number; seats: number | null; expiresAt: string }
	| { kind: "gift_revoked" }
	| { kind: "gift_redeemed"; userId: string; creditId: string; applied: PlanCreditApplied }
	| { kind: "pass_issued"; userId: string; allowanceMonth: string; expiresAt: string }
	| { kind: "pass_revoked"; userId: string }
	| { kind: "pass_redeemed"; creditId: string; applied: PlanCreditApplied }
	| {
			kind: "credit_ending";
			audience: PlanCreditNoticeAudience;
			/** 7 or 1 for a gift, 3 or 1 for a guest pass. */
			leadDays: 7 | 3 | 1;
			creditId: string;
			source: "gift" | "guest_pass";
			plan: PlanCreditPlan;
			applied: PlanCreditApplied;
			endsAt: string;
			fallsTo: PlanCreditFallback;
	  }
	| {
			kind: "credit_ended";
			audience: PlanCreditNoticeAudience;
			creditId: string;
			source: "gift" | "guest_pass";
			plan: PlanCreditPlan;
			applied: PlanCreditApplied;
			endsAt: string;
			fallsTo: PlanCreditFallback;
	  }
	| { kind: "provider_deferral_pending"; creditId: string; termDays: number; provider: "stripe" | "paddle" };

// ── Enterprise requests (#8079) ───────────────────────────────────────────────

/** A company-size band. Mirrors `ENTERPRISE_COMPANY_SIZES` (lib/db/schema/enterprise.ts). */
export type EnterpriseCompanySizeBand = "1_10" | "11_50" | "51_200" | "201_1000" | "over_1000";

/** Where staff have got to with a lead. Mirrors `ENTERPRISE_LEAD_STATUSES`. */
export type EnterpriseLeadState = "new" | "pilot" | "contract_sent" | "closed";

/** What a lead said, as an outbox row carries it so the sender reads no other table. */
export interface EnterpriseLeadSnapshot {
	leadId: string;
	/** Null for a lead from the public form, which does not ask for it. */
	name: string | null;
	company: string;
	/** Null for a lead from the public form, which does not ask for it. */
	companySize: EnterpriseCompanySizeBand | null;
	need: string;
	requesterEmail: string;
	/** Which form it came from (#8227). Absent on rows written before the public form existed: `in_app`. */
	source?: "in_app" | "marketing";
}

/** An activation's kind. Mirrors `ENTERPRISE_ACTIVATION_KINDS` (lib/db/schema/enterprise.ts). */
export type EnterpriseActivationType = "contract" | "pilot";

/**
 * What the admin contact gave at step 2 of a contract activation. `vat` records what the EU VIES
 * register answered when a VAT number was given for an EU country: `valid` carries VIES's consultation
 * number, `unavailable` means the register could not be asked (the activation is not refused for it),
 * and `not_applicable` means no VAT number, or a country outside the EU.
 */
export interface EnterpriseBillingDetails {
	contactName: string;
	email: string;
	legalEntity: string;
	/** ISO 3166-1 alpha-2. */
	country: string;
	/** The canonical `PREFIX+number` form for an EU number; as given otherwise; null when none. */
	vatNumber: string | null;
	vat: { status: "valid"; requestIdentifier: string | null; checkedAt: string }
		| { status: "unavailable"; checkedAt: string }
		| { status: "not_applicable" };
	poNumber: string | null;
}

/**
 * The plan columns of an org's billing row before a pilot started (`hadRow: false`: it had none).
 * Mirrors `billingPlan` / `billingStatus` (lib/db/schema/enums.ts).
 */
export interface EnterprisePreviousPlan {
	hadRow: boolean;
	plan: "community" | "pro" | "enterprise";
	status: "none" | "trialing" | "active" | "past_due" | "canceled";
	seats: number | null;
	currentPeriodEnd: string | null;
}

/**
 * The org's paid Pro subscription that ends when a contract starts (ruling of 2026-11-28, revised
 * 2026-11-30: Pro ends AT the contract's start, through the provider's API, and its unused time is
 * credited on the first Enterprise invoice). `waiting` from activation until the start; `due` once the
 * start has come and the subscription is being ended at the provider; `settled` once it is ended and
 * Enterprise is on. The credit is the unused share of the last paid Pro period, from the start to that
 * period's end, in that period's currency; `amountMinor` is null when no paid period covering the start
 * is mirrored (a Stripe subscription, or a mirror gap) — the days are still recorded.
 *
 * The provider call (#8227): `providerEndedAt` is when the provider accepted the immediate cancellation.
 * A failed call leaves the handover `due` with `attempts`, `lastAttemptAt` and `lastError`, which is
 * the staff queue's "Pro still active" item; the org stays on the Pro it pays for until a retry works.
 * The four are optional because rows written before the provider call existed have none.
 */
export interface EnterpriseProHandover {
	provider: "stripe" | "paddle";
	subscriptionId: string;
	state: "waiting" | "due" | "settled";
	credit: {
		days: number;
		periodStart: string | null;
		periodEnd: string | null;
		amountMinor: number | null;
		currency: string | null;
	} | null;
	providerEndedAt?: string | null;
	attempts?: number;
	lastAttemptAt?: string | null;
	/** The provider's error, cut to 500 characters. Never a credential: provider errors carry none. */
	lastError?: string | null;
}

/** What an activation outbox row carries, so the sender reads no other table. */
export interface EnterpriseActivationSnapshot {
	activationId: string;
	activationKind: EnterpriseActivationType;
	contactEmail: string;
	contactName: string | null;
	salesOwnerEmail: string;
	organizationId: string | null;
	seats: number;
	termStart: string | null;
	termEnd: string | null;
	orderFormReference: string | null;
}

/**
 * `enterprise_event.payload` — one shape per event kind, discriminated by `kind` (the same value as
 * the row's `kind` column). An outbox row names its `audience`: `sales_inbox` is resolved by the sender
 * from its own configuration (the sales address is deployment config, not data); `requester` is
 * `requesterEmail`, the account's verified address when the form was sent; `admin_contact` is the
 * activation's `contactEmail`, with the sales owner in Cc where the notice says so.
 */
export type EnterpriseEventPayload =
	| {
			kind: "lead_created";
			/** Null for a lead from the public form, which has no account behind it. */
			requesterUserId: string | null;
			companySize: EnterpriseCompanySizeBand | null;
			source?: "in_app" | "marketing";
	  }
	| { kind: "lead_confirmed" }
	| {
			kind: "lead_confirmation_notice";
			audience: "requester";
			/** The link is rebuilt by the sender from the lead id (lib/enterprise-plan/lead-confirm.ts); it is never stored. */
			leadId: string;
			requesterEmail: string;
			company: string;
	  }
	| {
			kind: "lead_updated";
			/** Each field is present only when that act changed it. */
			status?: { from: EnterpriseLeadState; to: EnterpriseLeadState };
			ownerEmail?: { from: string | null; to: string | null };
	  }
	| ({ kind: "lead_received_notice"; audience: "sales_inbox" } & EnterpriseLeadSnapshot)
	| ({ kind: "lead_copy_notice"; audience: "requester" } & EnterpriseLeadSnapshot)
	| ({ kind: "activation_created" } & EnterpriseActivationSnapshot)
	| { kind: "activation_resent"; linkGeneration: number; linkExpiresAt: string }
	| { kind: "activation_revoked" }
	| { kind: "activation_org_bound"; organizationId: string; boundBy: "staff" | "contact"; userId: string | null }
	| { kind: "activation_order_form_acknowledged"; userId: string; orderFormSha256: string }
	| { kind: "activation_activated"; userId: string; startsAt: string; scheduled: boolean; contractId: string | null }
	| { kind: "activation_started"; startsAt: string; endsAt: string; planEndsAt: string }
	| { kind: "pilot_extended"; byDays: number; termEnd: string }
	| { kind: "pilot_converted"; contractActivationId: string }
	| { kind: "pilot_ended"; termEnd: string; graceEnd: string }
	| { kind: "pilot_returned"; restored: EnterprisePreviousPlan["plan"] }
	| ({
			kind: "activation_link_notice";
			audience: "admin_contact";
			/** The link is rebuilt by the sender from the id and this (lib/enterprise-plan/link.ts); it is never stored. */
			linkGeneration: number;
			linkExpiresAt: string;
	  } & EnterpriseActivationSnapshot)
	| ({ kind: "activation_started_notice"; audience: "admin_contact"; planEndsAt: string } & EnterpriseActivationSnapshot)
	| ({ kind: "pro_handover_notice"; audience: "sales_inbox"; handover: EnterpriseProHandover } & EnterpriseActivationSnapshot)
	| ({ kind: "pilot_ended_notice"; audience: "admin_contact"; graceEnd: string } & EnterpriseActivationSnapshot)
	| ({ kind: "pilot_returned_notice"; audience: "admin_contact"; restored: EnterprisePreviousPlan["plan"] } & EnterpriseActivationSnapshot)
	| ({ kind: "contract_ending_notice"; audience: "admin_contact"; ccSalesOwner: true; leadDays: 60 | 30 | 7; graceEnd: string } & EnterpriseActivationSnapshot)
	| ({ kind: "contract_ended_notice"; audience: "admin_contact"; ccSalesOwner: true; graceEnd: string } & EnterpriseActivationSnapshot)
	| ({ kind: "contract_lapsed_notice"; audience: "admin_contact"; ccSalesOwner: true; graceEnd: string } & EnterpriseActivationSnapshot)
	| { kind: "contract_lapsed"; droppedToHobby: boolean }
	| {
			kind: "pro_handover_ended";
			provider: "stripe" | "paddle";
			subscriptionId: string;
			credit: EnterpriseProHandover["credit"];
	  }
	| { kind: "pro_handover_failed"; provider: "stripe" | "paddle"; subscriptionId: string; attempt: number; error: string }
	| ({
			kind: "activation_welcome_notice";
			audience: "org_owners";
			planEndsAt: string;
	  } & EnterpriseActivationSnapshot);

// ── The git wave (spec git-app-pr-loop.md §4.8, seam GIT-S1) ───────────────────────────────────

/**
 * design_proposals.sources — one repository a proposal was read from. `sha` is the commit the scan
 * read, null while it has not run; `installation_repo_id` is the git_installation_repos row the
 * repository was reached through, null for a repository reached without the App.
 */
export interface DesignProposalSource {
	repo_url: string;
	/** The branch, tag or SHA asked for; null for the default branch. */
	ref: string | null;
	sha: string | null;
	/** The subtree read; "" is the root. */
	scan_path: string;
	installation_repo_id: string | null;
	scan_job_id: string | null;
}

/**
 * design_proposals.inferred_stacks — the cloud-indifferent half of a proposal for one scanned
 * repository subtree: the model's structured read of it and the services detected in it.
 */
export interface DesignProposalInference {
	repo_url: string;
	scan_path: string;
	stack: InferredStack;
	services: DetectedService[];
}

/** One permission level GitHub grants an App installation. */
export type GitPermissionLevel = "read" | "write" | "admin";

/**
 * git_installations.permissions — what GitHub granted the installation, keyed by GitHub's permission
 * name (`contents`, `pull_requests`, …), as of the last install or update event. The key set is
 * GitHub's and open; what the App REQUESTS is `GITHUB_APP_PERMISSIONS` in
 * lib/git/github-app/manifest.ts, so a requested permission missing here is one the installer has not
 * approved.
 */
export type GitInstallationPermissions = Partial<Record<string, GitPermissionLevel>>;

// ── Audit streaming (EDN-E8; spec editions-identity-schema.md §4) ──────────────────────────────

/** The Datadog sites a destination may send to. */
export type AuditStreamDatadogSite =
	| "datadoghq.com"
	| "us3.datadoghq.com"
	| "us5.datadoghq.com"
	| "datadoghq.eu"
	| "ap1.datadoghq.com";

/**
 * `audit_stream_destination.config` — by the row's `kind` (a CHECK keeps `config.kind = kind`); never
 * a secret. The secret, where the kind has one, is the row's sealed `secret` column.
 */
export type AuditStreamConfig =
	| { kind: "webhook"; url: string; format: "json_array" | "ndjson" }
	| { kind: "splunk_hec"; url: string; index?: string; sourcetype?: string; source?: string }
	| { kind: "datadog"; site: AuditStreamDatadogSite; service?: string; tags?: string[] }
	| {
			kind: "s3";
			bucket: string;
			region: string;
			prefix?: string;
			/** Assumed through Alethia's OIDC issuer (the keyless path the cloud connectors use); no stored key. */
			role_arn: string;
	  };

/** One event on the wire (not stored). `id` is stable, so the receiver can drop duplicates. */
export interface AuditStreamEvent {
	/** `${org_id}:${activity_id}`. */
	id: string;
	org_id: string;
	/** RFC 3339. */
	ts: string;
	actor_id: string;
	action: string;
	resource: { type: string; id: string | null; name: string | null };
	decision: "allow" | "deny";
	reason: string | null;
	schema_version: 1;
}

/**
 * What an environment release (#6927) records beside its Activity row, in
 * `authz_activity_log.details`. The row itself names the actor, the action (`release`) and the
 * environment (`project/environment` as `resource_name`); this carries what was handed over.
 *
 * WORM, like the row: nothing here may be personal data. `reason` is the person's own text, which
 * the release dialog asks them to keep free of it.
 */
export interface ReleaseActivityDetails {
	kind: "release";
	/** Why the environment was released, as the person wrote it. */
	reason: string;
	/** Managed resource instances in the state that was handed over. */
	resources: number;
	/** The cloud account the resources keep running in. */
	cloud_identity_id: string | null;
	/** The sha256 of the handover bundle the person downloaded (lib/deletion/handover.ts). */
	bundle_sha256: string;
	/** The approval an agent's release ran under, or null when a person released it directly. */
	approval_id: string | null;
}

/**
 * The structured detail an Activity row can carry (`authz_activity_log.details`): the event contract's
 * discriminated union (types/jsonb/events.types.ts, #10665), whose first member is the release record.
 */
export type ActivityDetails = EventDetails;

/**
 * One PUBLIC ServiceAccount signing key of a cluster, as its `/openid/v1/jwks` serves it (#9423).
 * Only the public members exist here: the route that stores a key set refuses any JWK carrying a
 * private member (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`), so `gitops_credential_bindings.jwks` can
 * never hold signing material.
 */
export interface GitopsBindingJwk {
	kty: "RSA" | "EC";
	kid?: string;
	alg?: string;
	use?: string;
	/** RSA modulus and exponent. */
	n?: string;
	e?: string;
	/** EC curve and point. */
	crv?: string;
	x?: string;
	y?: string;
}

/** A public ServiceAccount key set, as a cluster or a managed issuer publishes it (#9423). */
export interface GitopsBindingJwks {
	keys: GitopsBindingJwk[];
}

/**
 * What `gitops_credential_bindings.jwks` stores (#9423, #10045): two key sets, kept apart so each is
 * replaced only by its own source. A token verifies against their union.
 */
export interface GitopsBindingKeySet {
	/**
	 * The keys the deploy read from inside the cluster. Only the next deploy replaces them; a re-read of
	 * the issuer never touches them. A row registered before #10045 may hold issuer keys here too, which
	 * then stay until that next deploy.
	 */
	keys: GitopsBindingJwk[];
	/**
	 * The managed issuer's published keys as last read — at registration or by the token route's
	 * re-read. Each read replaces them whole, so a key the issuer stops publishing stops verifying after
	 * the next read. Absent: never read (an unmanaged issuer, or a row from before #10045).
	 */
	issuer_keys?: GitopsBindingJwk[];
}

/**
 * The public ids a connector setup script delivered through auto-pairing
 * (`connector_pairings.result`, lib/connectors/pairing.ts). Exactly what each cloud's connect form
 * collects, and nothing secret: a role ARN, a tenant/client/subscription id, a project id and number.
 * The endpoint validates every field against the form's own shape before it is stored.
 */
export type ConnectorPairingValues =
	| { cloud: "aws"; roleArn: string }
	| { cloud: "azure"; subscriptionId: string; tenantId: string; clientId: string; resourceGroup?: string }
	| { cloud: "gcp"; projectId: string; projectNumber: string }
	| { cloud: "alibaba"; roleArn: string };

/**
 * One arm of an entitlement experiment (`entitlement_experiment.arms`). `weight` is a positive integer
 * share; `treated` says whether the arm receives the experiment's treatment (a control arm does not).
 */
export interface EntitlementExperimentArm {
	name: string;
	weight: number;
	treated: boolean;
}

/** Who an entitlement experiment may assign (`entitlement_experiment.eligibility`). */
export interface EntitlementExperimentEligibility {
	/** The plans an organization must be on (its billing row's plan; Hobby when it has none). */
	plans: BillingPlan[];
}
