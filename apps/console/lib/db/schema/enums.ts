// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { pgEnum } from "drizzle-orm/pg-core";

// Postgres enums in active use. (Some dropped tables left dead enums in the DB — cluster_status, deployment_*, iac_tool, logs_level
// — which are intentionally omitted.)

export const cloudProvider = pgEnum("cloud_provider", [
	"aws",
	"azure",
	"gcp",
	"alibaba",
	"digitalocean",
	"hetzner",
	"civo",
	"ovh",
]);

export const logStreamType = pgEnum("log_stream_type", [
	"STDOUT",
	"STDERR",
	"SYSTEM",
]);

export const environmentStage = pgEnum("environment_stage", [
	"development",
	"staging",
	"production",
]);

export const projectStatus = pgEnum("project_status", [
	"DRAFT",
	"QUEUED",
	"PROVISIONING",
	"ACTIVE",
	"FAILED",
	"DESTROYING",
	"DESTROYED",
	// Alethia stopped managing the environment and destroyed nothing (#6927): its resources keep
	// running in the customer's cloud, and the person took the handover bundle (state, module
	// source, lock file, README). Terminal — it is in no transition's from-set, so no plan, deploy
	// or destroy can be enqueued on it again. Never written as DESTROYED, because nothing was.
	"RELEASED",
]);

// An environment is either long-lived (`persistent` — dev/staging/prod) or time-bounded
// (`ephemeral` — a disposable, TTL'd environment; the product "Sandbox" surface). Inert for
// now: the column exists so the reaper + UI can build on it, but nothing reads it yet.
export const environmentLifecycle = pgEnum("environment_lifecycle", [
	"persistent",
	"ephemeral",
]);

// How a delivery Environment is PLACED onto its Fabric (the infra unit). The decoupled
// env-model differentiator (spec management/spec/features/environments-fabric-placement.md):
// `namespace` = a namespace on a shared Fabric (cheapest; dev/preview); `vcluster` = a virtual
// cluster on a shared Fabric (own control plane/CRDs/version — the middle tier neither Porter
// nor Qovery offers); `dedicated` = the env owns its Fabric 1:1 (prod/hard-isolation; ≈ the
// legacy env=cluster behaviour, so it is the back-compat default).
// A cluster node pool's purchase option (#5266, #5315). NULL on project_cluster means "unset": the
// template default applies, which is on-demand on every cloud. `spot` maps onto each cloud's own
// interruptible-capacity knob on aws, gcp (not on Autopilot, which has no node pool), azure (a
// separate Spot worker pool) and alibaba;
// ValidateConfig in packages/core/cloud refuses it on hetzner and civo, which sell no spot capacity.
export const nodeCapacityType = pgEnum("node_capacity_type", ["on_demand", "spot"]);

export const placementMode = pgEnum("placement_mode", [
	"namespace",
	"vcluster",
	"dedicated",
]);

export const componentStatus = pgEnum("component_status", [
	"PENDING",
	"CREATING",
	"ACTIVE",
	"UPDATING",
	"FAILED",
	"DESTROYING",
	"DESTROYED",
]);

// How a marketplace add-on is delivered into the cluster: `managed` = Alethia renders +
// applies the ArgoCD Application directly; `gitops` = the manifest is written into the
// customer's apps repo for them to own + edit, and ArgoCD syncs it from there.
export const addonMode = pgEnum("addon_mode", ["managed", "gitops"]);

export const cacheEngine = pgEnum("cache_engine", ["redis", "valkey"]);

// The kind of Kubernetes workload a service compiles to. Matches the service form fragment's
// `type` union (lib/validations/project-form.schema.ts) so the column can't hold a value the
// form rejects — replaces the loose `text` the getProjectAsFormData narrowing helper guarded.
export const serviceWorkloadType = pgEnum("service_workload_type", [
	"deployment",
	"job",
	"cronjob",
	"statefulset",
]);

// W3 service→backing-resource bindings (service.bindings / chart_workload.bindings JSONB, and the
// normalized service_bindings table). `kind` is the bound resource's kind; `facet` is which
// connection facet an env var receives (endpoint/port are non-secret templated values; the rest
// inject keylessly via ESO). SSOT for both the TS interfaces (types/jsonb.types.ts) and the Go
// runner's ServiceBindingTarget.Kind / ServiceBindingInjection.From (enums_gen.go).
// `bucket` (#10683) is stored-but-not-offered until the bindings lane lands: the design contract
// keeps it `offered: false` and the design validator refuses it with its sentence, so a value in
// this enum is not an offer.
export const serviceBindingKind = pgEnum("service_binding_kind", [
	"database",
	"cache",
	"queue",
	"secret",
	"bucket",
]);
export const serviceBindingFacet = pgEnum("service_binding_facet", [
	"endpoint",
	"port",
	"username",
	"password",
	"connection_string",
	// value — the single opaque value of a `secret`-kind binding (a project secret resolved from a
	// pluggable SaaS store — Vault/Doppler/generic — via ESO). Credential (secretKeyRef), not templated.
	"value",
	// database — the NAME of the database a `database`-kind binding should use. Non-secret, templated
	// like endpoint/port. A per-binding MySQL user works in a database of its own, so the chart has to
	// be told its name (docs/adr/byo-binding-db-users.md §3, #6467).
	"database",
]);

// Delivery protocol of a topic subscription (topic.subscriptions JSONB / topic_subscriptions table).
// The finite set the inspector offers + the templates provision (SNS-style fan-out).
export const topicSubscriptionProtocol = pgEnum("topic_subscription_protocol", [
	"https",
	"sqs",
	"email",
	"lambda",
]);

// The kind of Kubernetes workload DESCRIBED from a BYO Helm chart's rendered manifests (W5 Path A —
// project_chart_workloads). Superset of serviceWorkloadType (adds `daemonset`, which a chart can
// render but Alethia never authors as a first-class service). Normalized to lowercase from the
// rendered manifest's PascalCase `kind`.
export const chartWorkloadKind = pgEnum("chart_workload_kind", [
	"deployment",
	"statefulset",
	"daemonset",
	"cronjob",
	"job",
]);

export const nosqlTableType = pgEnum("nosql_table_type", ["standard", "global"]);
export const nosqlKeyType = pgEnum("nosql_key_type", ["S", "N", "B"]);
// Cloud-neutral capacity mode; mappers translate to the provider value
// (AWS DynamoDB PAY_PER_REQUEST/PROVISIONED, etc.) at provision time.
export const nosqlCapacityMode = pgEnum("nosql_capacity_mode", [
	"on_demand",
	"provisioned",
]);

export const gitCredentialPurpose = pgEnum("git_credential_purpose", [
	"argocd",
	"applications",
	"infrastructure",
]);
export const gitCredentialMethod = pgEnum("git_credential_method", [
	"oauth",
	"pat",
	"deploy_key",
]);
export const gitProvider = pgEnum("git_provider", [
	"github",
	"bitbucket",
	"gitlab",
]);

/** How a customer-controlled receipt-signing key is held (#884). Mirrors verify.SigningBackend. */
export const signingBackend = pgEnum("signing_backend", ["kms", "secret"]);

/** Lifecycle of a registered org signing key (#884): shape-validated → proof-of-possession → active. */
export const signingKeyStatus = pgEnum("signing_key_status", [
	"pending_verification",
	"active",
	"invalid",
]);

export const auditAction = pgEnum("audit_action", [
	"CREATED",
	"UPDATED",
	"DELETED",
	"PROVISIONED",
	"DESTROYED",
	"COMPONENT_ADDED",
	"COMPONENT_UPDATED",
	"COMPONENT_REMOVED",
	"STATUS_CHANGED",
]);

/** Op of a staged project change (project_changes), diffed against the live config. */
export const changeOp = pgEnum("change_op", ["CREATE", "UPDATE", "DELETE"]);

export const provisionJobStatus = pgEnum("provision_job_status", [
	"QUEUED",
	"CLAIMED",
	"PROCESSING",
	"SUCCESS",
	"FAILED",
	"CANCELLED",
]);
export const provisionJobType = pgEnum("provision_job_type", [
	"DESTROY_RUNNER",
	"DEPLOY",
	"DESTROY",
	"PLAN",
	"DEPLOY_RUNNER",
	"UPDATE_RUNNER",
	"ANALYZE_REPO",
	"DETECT_DRIFT",
	"AUDIT",
	// Bring-your-own Helm chart safety scan: clone → helm template → verify.EvaluateManifests.
	"CHART_SCAN",
	// Bring-your-own IaC (E3) module scan: clone → pin commit → inventory providers/modules →
	// tofu validate. Its result gates the env's PLAN/DEPLOY/DESTROY (finalizeIacScan pins commit_sha).
	"IAC_SCAN",
	// Break-glass privileged state surgery: an operator-initiated, two-person-approved,
	// fully-audited repair of a corrupt/stranded tofu state, queued as a NORMAL job so it flows
	// through claim_next_job → the tofu-state lock/backend (fencing intact) instead of a raw UPDATE.
	// The runner-side executor ships INERT (fail-closed): it refuses unless the runner opts in via
	// ALETHIA_BREAKGLASS_STATE_SURGERY_ENABLED, so no state is ever mutated through an unproven path.
	"STATE_SURGERY",
	// Live cluster-alive signal (BYOC B2): reads the env's tofu state outputs in-process (kubeconfig
	// via the state-proxy path; outputs are NEVER persisted), dials the cluster API server, and writes
	// one honest environment_probes row. Unreachable is a SUCCESSFUL probe with reachable=false — the
	// job only FAILS when the probe itself couldn't run, not when the cluster is down.
	"PROBE_CLUSTER",
	// W2 image build & push: for each service where source.kind=="repo", schedule an in-cluster
	// kaniko Job (git context + Dockerfile → push to the provisioned registry via build-SA IRSA),
	// watch it, and report a per-service digest map { service_name → image_digest_uri } in
	// execution_metadata.build_result. Digests are non-secret; registry credentials must never
	// enter execution_metadata. Runs AFTER infra-up (the cluster hosts the build), BEFORE the
	// app-workload manifest commit (which substitutes resolved_image).
	"BUILD",
	// Short-lived kubeconfig mint (#5250 decisions 7–8, seams #5280). The runner, in-network, mints a
	// credential for ONE project_cluster at ONE tier (read-only = a bound ServiceAccount
	// TokenRequest; admin = the cloud-native credential) and SEALS it with HPKE to the client's
	// ephemeral public key (packages/core/kubeaccess/seal.go). The plaintext exists only on the
	// runner and the client: it never enters execution_metadata, job_logs, or Postgres at rest —
	// only the ciphertext transits the console, into kubeconfig_mint_requests.sealed_result.
	//
	// Declared ahead of its executor. Until the runner unit lands, the dispatcher REFUSES it by
	// name (apps/runner/internal/agent/runner.go), and nothing enqueues it.
	"MINT_KUBECONFIG",
	// The design file job (git wave, spec git-app-pr-loop.md §4.4, seam GIT-S1): one runner job in three
	// modes — `render` (write `alethia.yaml` from the saved design), `plan` (compare a file at a commit
	// with the design) and `sync` (the one writer of a git-managed project's component tables). It
	// runs packages/core/designfile, the implementation the CLI runs, so there is one export
	// allow-list and it is what keeps the committed file secret-free.
	//
	// Declared ahead of its executor (GIT-G4). Until that lands the runner REFUSES it by name
	// (apps/runner/internal/agent/runner.go), its claim grants nothing, and nothing enqueues it.
	"DESIGN_FILE",
]);

/**
 * Which in-cluster privilege a minted kubeconfig carries (#5250 §2, decision 7).
 *
 * `readonly` binds a ServiceAccount to the `alethia:view` ClusterRole and mints it with
 * TokenRequest, on every cloud; gated by `cluster:access_readonly`. `admin` is the cloud-native
 * credential; gated by the stricter `cluster:access_admin`. No cloud may silently upgrade a
 * `readonly` request to `admin` — a minter that cannot honour the tier FAILS the request.
 */
export const kubeconfigMintTier = pgEnum("kubeconfig_mint_tier", [
	"readonly",
	"admin",
]);

/**
 * The shape of the minted kubeconfig (#5250 decision 4). `exec` runs `alethia cluster token <id>`
 * on every kubectl call (AWS/GCP/Azure CLI default); `static` embeds a TTL-capped credential in the
 * file (Hetzner and Alibaba always, and the console's 1h download).
 */
export const kubeconfigMintShape = pgEnum("kubeconfig_mint_shape", [
	"exec",
	"static",
]);

/**
 * Lifecycle of one kubeconfig mint request row. `pending` until the runner posts; `ready` once it
 * posted the SEALED result (the only state in which `sealed_result` may be non-null); `failed` with
 * a non-secret reason; `expired` once the sweep passes `expires_at` without a read. A `ready` row is
 * DELETED on its first successful read, so there is no "consumed" state to hold a used ciphertext.
 */
export const kubeconfigMintStatus = pgEnum("kubeconfig_mint_status", [
	"pending",
	"ready",
	"failed",
	"expired",
]);

// Who/what enqueued a job (and, for consistency, a metered AI action). `user` = a person's
// interactive action through an authorized server action / CLI route; `system` = a background
// sweep with no interactive actor (reconcile / drift / probe / ephemeral-reaper / auto-heal /
// build-chain); `operator` = a break-glass privileged action. The free-tier daily job quota
// counts ONLY `user` rows, so system enqueues (auto-reconcile et al.) are never throttled. The
// column DEFAULTS to `system` on purpose: a forgotten stamp under-counts (fail-open, never
// wrongly blocks) rather than letting an un-stamped background insert consume a free org's quota.
export const jobInitiator = pgEnum("job_initiator", [
	"user",
	"system",
	"operator",
]);

// Break-glass (privileged incident recovery) action catalog + per-action blast-radius label.
// The catalog metadata (which actions require two-person approval, which are inert) lives in
// lib/breakglass/catalog.ts; these enums are the durable, immutable audit lexicon so a
// breakglass_audit row's `action`/`blast_radius` are constrained at the DB, not free text.
export const breakglassAction = pgEnum("breakglass_action", [
	"open_session",
	"inspect_job",
	"retry_job",
	"cancel_job",
	"unstick_env",
	"drain_runner",
	"restart_runner",
	"replay_webhook",
	"force_release_state_lock",
	"state_surgery",
	"orphan_detect",
	"orphan_clean",
]);
export const breakglassBlastRadius = pgEnum("breakglass_blast_radius", [
	"none",
	"low",
	"medium",
	"high",
]);

export const runnerMode = pgEnum("runner_mode", ["self-hosted", "cloud-hosted"]);
// Who operates & bills a runner. `managed` = Alethia runs it in our account and
// bills it by provisioned hours (platform-owned, no user); `self` = the customer
// runs it. Replaces the location-flavoured `runner_mode`.
export const runnerOperator = pgEnum("runner_operator", ["managed", "self"]);
// How a self-operated runner came to exist. `deployed` = provisioned into the
// customer's cloud by an existing runner running Terraform (the "Deploy" flow);
// `registered` = the customer brought their own (own Terraform or
// `alethia runner start`) and registered it. Null for `managed` runners.
export const runnerProvisioning = pgEnum("runner_provisioning", [
	"deployed",
	"registered",
]);
export const runnerStatus = pgEnum("runner_status", [
	"ONLINE",
	"OFFLINE",
	"DRAINING",
]);

// One managed-fleet controller action, recorded to the fleet_actions ledger so there's a
// durable record of WHY the scaler created/drained/destroyed a VM. `noop` is reserved for a
// "considered, held" tick and is not emitted on every idle reconcile (that would be noise).
export const fleetActionType = pgEnum("fleet_action_type", [
	"create",
	"drain",
	"destroy",
	"noop",
]);

export const connectorCategory = pgEnum("connector_category", [
	"git",
	"cloud",
	"observability",
	"registry",
	"helm_registry",
	"dns",
	"secrets",
]);
export const connectorAuthMethod = pgEnum("connector_auth_method", [
	"oauth",
	"iam_role",
	"service_account",
	"service_principal",
	"ram_role",
	"api_key",
]);
export const connectorStatus = pgEnum("connector_status", [
	"active",
	"coming_soon",
]);

// Visibility/ownership of a stored credential (cloud_identities / connector_credentials).
// `personal` = author-only (the creating user); `org` = shared with the whole org, access
// governed by the PDP connector/cloud_identity grants + roles. See dataroom/spec/mvp/08 + 07.
export const credentialScope = pgEnum("credential_scope", ["personal", "org"]);

// Lifecycle of a cloud_identity's connection: just created (no creds yet), a
// CONNECTION_TEST is in flight, the test passed (connected), or it failed. Drives
// the connectors page health treatment + the verification finalize.
export const cloudIdentityStatus = pgEnum("cloud_identity_status", [
	"pending",
	"testing",
	"connected",
	// Authenticated but missing some provisioning permissions (server-side health probe).
	"degraded",
	// Was connected, but access has since been lost (revoked role / broken trust).
	"disconnected",
	"failed",
]);

// Per-tenant cloud capabilities catalog (epic #928 / wave:capabilities). Whether THIS account can
// actually launch an enumerated offering. Tri-state, mirroring packages/core/verify's honest
// `not_evaluable`: quota is not uniformly knowable read-only (Hetzner has no queryable project quota;
// AWS is only knowable at family-class vCPU grain). `not_evaluable` = availability known, quota unknown
// — NEVER imply green. Availability is design-time GUIDANCE, never a hard gate (the #918 fail-open rule).
export const capabilityLaunchable = pgEnum("capability_launchable", [
	"launchable",
	"not_launchable",
	"not_evaluable",
]);
// Normalized reason behind a `launchable` verdict — a finite, provider-neutral lexicon (per the
// finite-known-values-are-enums rule) so the one provider-echoed field the pickers render is a bounded
// enum, never attacker-influenceable free text. Providers map their native signals onto these:
// Azure restrictions[] reasonCode (NotAvailableForSubscription/QuotaId), Alibaba StatusCategory
// (SoldOut/Closed*), AWS family-class ListServiceQuotas, Hetzner /server_types locations[].available.
export const capabilityLaunchableReason = pgEnum("capability_launchable_reason", [
	"available", // offered and (where knowable) has quota headroom
	"region_not_offered", // the type/service is not offered in this region
	"quota_zero", // the account's quota for this (family-class) is 0
	"sku_restricted", // Azure QuotaId / offer restriction on this SKU
	"not_available_for_subscription", // Azure NotAvailableForSubscription
	"sold_out", // Alibaba SoldOut / capacity closed
	"capacity_blocked", // Hetzner supported-but-not-available (capacity)
	"quota_unknown", // availability known, quota not queryable read-only (Hetzner; AWS per-type grain)
]);
// The change-detection axis a `cloud_capability_sync_state` row hashes (epic #928 / #938). The Tier-1
// refresh sweep re-runs a lane, and the lane short-circuits the expensive per-region enumeration when the
// axis's cheap source signature is unchanged: `instance_types` = the offered-type set (near-static, 24h
// backstop); `quota` = the account's launch quota (a limit-increase ticket flips a verdict, so a shorter
// sub-TTL). A finite, provider-neutral set (per the finite-known-values-are-enums rule).
export const capabilitySyncAxis = pgEnum("capability_sync_axis", [
	"instance_types",
	"quota",
]);

// Alerting (dataroom/spec/mvp/25-alerting-notifications.md). Delivery channels, event
// sources, severity, and the deliveries-ledger lifecycle.
//
// `slack`, `rocketchat` and `discord` are RETIRED: no destination of those types can be created or
// re-enabled (lib/alerts/destination-types.ts decides that for every write path), and the rows that
// existed were disabled and kept (alert_channels.retired_reason). The values stay in the type because
// Postgres cannot drop a value from an enum in place — it would need a new type, a rewrite of every
// row and column that uses it, and a swap — and the kept rows still carry them.
export const alertChannelType = pgEnum("alert_channel_type", [
	"webhook",
	"email",
	"slack",
	"rocketchat",
	"discord",
	"teams",
	"mattermost",
	"googlechat",
	"pagerduty",
	// incident.io's HTTP alert source (0225): firing and resolved events, deduplicated by alert id.
	"incident_io",
]);
// Event keys are TEXT, not a DB enum — the catalog is code-derived from the PDP
// registry (lib/alerts/catalog.ts) so a new alertable action/event is code-only.
export const alertSeverity = pgEnum("alert_severity", [
	"info",
	"warning",
	"critical",
]);
// The lifecycle of one alert (alerts.status): a condition opens it, repeats bump it, a person
// acknowledges or snoozes it, and the condition ending (or a person, or a rule change) resolves it.
// A snoozed alert whose time is up returns to `open` (lib/alerts/lifecycle.ts).
export const alertStatus = pgEnum("alert_status", [
	"open",
	"acknowledged",
	"snoozed",
	"resolved",
]);
export const alertDeliveryStatus = pgEnum("alert_delivery_status", [
	"pending",
	"sent",
	"failed",
	"dead",
]);

// Durable connector-credential health (dataroom/spec/mvp/25 Phase 3): which credential family,
// and its last point-of-use outcome. Drives the `system.connector.token_failed` alert.
export const connectorHealthKind = pgEnum("connector_health_kind", [
	"git",
	"api_key",
]);
export const connectorHealthStatus = pgEnum("connector_health_status", [
	"healthy",
	"failed",
]);

// Billing plan an organization is subscribed to. Drives entitlements via the
// granular ladder in lib/billing/plan.ts (community → all off; pro → orgs/teams;
// enterprise → + custom roles + activity export + SSO). `community` is also the
// implicit plan for any org with no billing row.
export const billingPlan = pgEnum("billing_plan", [
	"community",
	"pro",
	"enterprise",
]);
// Subscription lifecycle state (mirrors Stripe). Only `trialing`/`active` grant the
// plan's paid entitlements; anything else falls back to the community baseline.
export const billingStatus = pgEnum("billing_status", [
	"none",
	"trialing",
	"active",
	"past_due",
	"canceled",
]);
// Status of a locally-mirrored invoice. We only ever record invoices once money has
// moved, so there is no `draft`/`open` here: `paid` is the norm, `refunded` when a
// charge is reversed, and `void` if a finalized+paid invoice is later voided.
export const invoiceStatus = pgEnum("invoice_status", [
	"paid",
	"refunded",
	"void",
]);

// Environment promotion (Phase 2). A promotion writes a source env's structural changes onto a
// target env, runs a PLAN to produce verify + cost, evaluates the target's protection gates, then
// DEPLOYs (or waits for approval). No new provision_job_type — a promotion reuses PLAN then DEPLOY.
export const promotionStatus = pgEnum("promotion_status", [
	"PENDING_PLAN", // candidate written; PLAN job queued to produce verify + cost
	"PENDING_APPROVAL", // gates need a human (manual approval or cost over threshold)
	"APPROVED", // approvals satisfied; deploy about to enqueue
	"DEPLOYING", // deploy job queued/running
	"SUCCEEDED",
	"FAILED", // plan or deploy failed
	"BLOCKED", // a hard gate failed (predecessor unhealthy / verify hard-fail)
	"CANCELLED",
]);
// A single required-approval decision on a promotion.
export const approvalStatus = pgEnum("approval_status", [
	"pending",
	"approved",
	"rejected",
]);

// Structured resource classification (Workstream B). The kind of resource an assignment
// pins a classification value to. Each value maps to a table whose PK is a uuid, so a
// single `resource_id uuid` addresses every kind. Adding a new classifiable surface is a
// one-line edit here (+ a migration) — the assignment row is otherwise kind-agnostic.
export const resourceKind = pgEnum("resource_kind", [
	"cloud_identity",
	"connector_credential",
	"alert_rule",
	"alert_channel",
	"alert_delivery",
	"member",
	"project",
	"project_environment",
	"project_cluster",
	"cloud_kubernetes_cluster",
	"role",
	"runner",
	"runner_usage_session",
	"support_case",
]);

// Support-case enums moved to @repo/support (shared with the admin app); re-export
// so `@/lib/db/schema/enums` keeps surfacing them (supportCaseType/Status/Severity/… + their
// TS unions).
export * from "@repo/support/enums";

// TS unions derived from the pg enums — the Drizzle-native replacement for the
// supazod-generated `Public*` enum types. Use these everywhere app code needs the
// string-literal union of an enum's values.
export type CloudProvider = (typeof cloudProvider.enumValues)[number];
export type GitProvider = (typeof gitProvider.enumValues)[number];
export type ProvisionJobType = (typeof provisionJobType.enumValues)[number];
export type KubeconfigMintTier = (typeof kubeconfigMintTier.enumValues)[number];
export type KubeconfigMintShape = (typeof kubeconfigMintShape.enumValues)[number];
export type KubeconfigMintStatus = (typeof kubeconfigMintStatus.enumValues)[number];
export type ProvisionJobStatus = (typeof provisionJobStatus.enumValues)[number];
export type JobInitiator = (typeof jobInitiator.enumValues)[number];
export type RunnerMode = (typeof runnerMode.enumValues)[number];
export type RunnerOperator = (typeof runnerOperator.enumValues)[number];
export type RunnerProvisioning = (typeof runnerProvisioning.enumValues)[number];
export type RunnerStatus = (typeof runnerStatus.enumValues)[number];
export type FleetActionType = (typeof fleetActionType.enumValues)[number];
export type ProjectStatus = (typeof projectStatus.enumValues)[number];
export type ComponentStatus = (typeof componentStatus.enumValues)[number];
export type AddonMode = (typeof addonMode.enumValues)[number];
export type EnvironmentStage = (typeof environmentStage.enumValues)[number];
export type PlacementMode = (typeof placementMode.enumValues)[number];
export type NodeCapacityType = (typeof nodeCapacityType.enumValues)[number];
export type EnvironmentLifecycle =
	(typeof environmentLifecycle.enumValues)[number];
export type PromotionStatus = (typeof promotionStatus.enumValues)[number];
export type ApprovalStatus = (typeof approvalStatus.enumValues)[number];
export type CacheEngine = (typeof cacheEngine.enumValues)[number];
export type ServiceBindingKind =
	(typeof serviceBindingKind.enumValues)[number];
export type ServiceBindingFacet =
	(typeof serviceBindingFacet.enumValues)[number];
export type TopicSubscriptionProtocol =
	(typeof topicSubscriptionProtocol.enumValues)[number];
export type ChartWorkloadKind = (typeof chartWorkloadKind.enumValues)[number];
export type LogStreamType = (typeof logStreamType.enumValues)[number];
// ── Privacy operations (#2373) ──────────────────────────────────────────────

/** The data-subject right being exercised. A closed set — each carries a different duty and a
 *  different deadline, and a free-text "kind" would let a request be mis-handled silently. */
export const privacyCaseKind = pgEnum("privacy_case_kind", [
	"access",
	"export",
	"rectification",
	"erasure",
	"restriction",
	"objection",
	"portability",
]);

/** Where a case is. `refused` is a real outcome with its own duties (reasons, and the right to
 *  complain), which is why it is a state and not an absence of one. */
export const privacyCaseState = pgEnum("privacy_case_state", [
	"received",
	"identity_pending",
	"in_review",
	"fulfilled",
	"refused",
	"withdrawn",
]);

/** What happened on a case. Append-only: the ledger records events, it never edits them. */
export const privacyCaseEventKind = pgEnum("privacy_case_event_kind", [
	"received",
	"identity_verified",
	"identity_rejected",
	"review_started",
	"legal_hold_applied",
	"legal_hold_cleared",
	"export_generated",
	"export_downloaded",
	"erasure_performed",
	"pseudonymized",
	"vendor_notified",
	"fulfilled",
	"refused",
	"withdrawn",
	"note",
]);

// ── Commerce & contract formation (#2372) ───────────────────────────────────

/** WHO is paying, which decides WHICH law applies. Captured, never inferred — guessing would
 *  decide the applicable legal regime on a text field. Mirrors @repo/legal's PayerCapacity. */
export const payerCapacity = pgEnum("payer_capacity", [
	"consumer",
	"organization",
]);

/** Whether a consumer asked for the service to start inside the 14-day withdrawal period. */
export const performanceStart = pgEnum("performance_start", [
	"deferred",
	"immediate",
]);

/** Why a legal document was accepted — a signup gate, or a specific paid order. */
export const legalAcceptanceContext = pgEnum("legal_acceptance_context", [
	"signup",
	"paid_conversion",
	"reacceptance",
]);

/** Lifecycle of one paid order. `withdrawn` is the STATUTORY right (proportional accounting);
 *  `cancelled` is ordinary cancellation (access to period end, no refund). They are different
 *  facts with different money attached, so they are different states. */
export const commerceOrderState = pgEnum("commerce_order_state", [
	"placed",
	"active",
	"cancelled",
	"withdrawn",
	"refunded",
]);

export type BillingPlan = (typeof billingPlan.enumValues)[number];
export type BillingStatus = (typeof billingStatus.enumValues)[number];
export type InvoiceStatus = (typeof invoiceStatus.enumValues)[number];
export type AlertChannelType = (typeof alertChannelType.enumValues)[number];
export type AlertSeverity = (typeof alertSeverity.enumValues)[number];
export type AlertStatus = (typeof alertStatus.enumValues)[number];
export type CredentialScope = (typeof credentialScope.enumValues)[number];
export type CloudIdentityStatus =
	(typeof cloudIdentityStatus.enumValues)[number];
export type CapabilityLaunchable =
	(typeof capabilityLaunchable.enumValues)[number];
export type CapabilityLaunchableReason =
	(typeof capabilityLaunchableReason.enumValues)[number];
export type CapabilitySyncAxis = (typeof capabilitySyncAxis.enumValues)[number];
export type ConnectorHealthKind =
	(typeof connectorHealthKind.enumValues)[number];
export type ConnectorHealthStatus =
	(typeof connectorHealthStatus.enumValues)[number];
export type AlertDeliveryStatus =
	(typeof alertDeliveryStatus.enumValues)[number];
export type ResourceKind = (typeof resourceKind.enumValues)[number];
export type BreakglassAction = (typeof breakglassAction.enumValues)[number];
export type BreakglassBlastRadius =
	(typeof breakglassBlastRadius.enumValues)[number];
export type PrivacyCaseKind = (typeof privacyCaseKind.enumValues)[number];
export type PrivacyCaseState = (typeof privacyCaseState.enumValues)[number];
export type PrivacyCaseEventKind =
	(typeof privacyCaseEventKind.enumValues)[number];
export type PayerCapacityValue = (typeof payerCapacity.enumValues)[number];
export type PerformanceStartValue =
	(typeof performanceStart.enumValues)[number];
export type LegalAcceptanceContext =
	(typeof legalAcceptanceContext.enumValues)[number];
export type CommerceOrderState = (typeof commerceOrderState.enumValues)[number];
// SupportCase* / SupportAuthorType / SupportAbuseCategory unions come via the
// `export * from "@repo/support/enums"` re-export above.

// ── Agent surface (beta wave, spec agent-surface.md §4, seam AGT-S2) ─────────────────────────────

/**
 * The five credential kinds an actor can act through (spec §4.1). `session` — a person in a console
 * browser — is the ONLY interactive human kind, and the only one that may decide an approval. The
 * values are `CREDENTIAL_KINDS` in lib/authz/types.ts, held equal by tests/db/agent-surface-enums.test.ts.
 */
export const actorCredential = pgEnum("actor_credential", [
	"session",
	"cli_session",
	"agent_oauth",
	"agent_in_app",
	"service_token",
]);

/**
 * The verbs a non-interactive credential can be scoped to (spec §4.4). `apply` and `destroy` unlock
 * only the REQUEST for an approval, never the job itself. The values are `AGENT_SCOPES` in
 * lib/approvals/types.ts, held equal by tests/db/agent-surface-enums.test.ts.
 */
export const agentScope = pgEnum("agent_scope", [
	"read",
	"design",
	"plan",
	"apply",
	"destroy",
]);

/**
 * What an approval authorizes: a DEPLOY or a DESTROY job (spec §4.3, `APPLY_OPERATIONS`), an agent's
 * environment `release` (#6927, `APPROVAL_OPERATIONS`), or an agent's `delete_project` (#8877). A
 * release runs no job: its approval binds the environment's last state-writing job as `plan_job_id`
 * and the handover bundle's digest as `plan_sha256`, so a run since, or a moved state, supersedes it.
 * A project delete names no environment and no job: it binds the digest of the project's identity and
 * its (empty) blocker list (lib/deletion/project-delete.ts), and `apply_approvals_target_shape` holds
 * that only it may leave `environment_id` and `plan_job_id` null.
 */
export const approvalOperation = pgEnum("approval_operation", [
	"deploy",
	"destroy",
	"release",
	"delete_project",
]);

/**
 * The life of an apply approval (spec §4.3). `expired` counts as rejected; `superseded` is set when
 * a newer plan, a design revision or moved state voids it; `consumed` is the single use.
 * `APPROVAL_STATUSES` in lib/approvals/types.ts.
 */
export const applyApprovalStatus = pgEnum("apply_approval_status", [
	"pending",
	"approved",
	"rejected",
	"expired",
	"superseded",
	"consumed",
]);

/**
 * How one agent tool call ended: it ran (`ok`), it was turned away (`refused`), or it ran and failed
 * (`error`). `TOOL_CALL_OUTCOMES` in lib/approvals/types.ts.
 */
export const toolCallOutcome = pgEnum("tool_call_outcome", ["ok", "refused", "error"]);


// ── The git wave (spec git-app-pr-loop.md §4.8, seam GIT-S1) ───────────────────────────────────

/**
 * Who writes a project's component tables (spec §4.3). `ui` is today's behaviour: the canvas, the
 * CLI and the agent stage and apply. `git` makes `alethia.yaml` in one installation repository the
 * truth, and the sync that follows a push to the design branch the only writer.
 */
export const projectManagementMode = pgEnum("project_management_mode", ["ui", "git"]);

/**
 * What produced a design proposal. `PROPOSAL_ORIGINS` in lib/proposals/contract.ts, held equal by
 * tests/db/git-app-enums.test.ts.
 */
export const designProposalOrigin = pgEnum("design_proposal_origin", ["scan", "rescan", "agent"]);

/**
 * Where a design proposal is. `scanning`, `failed` and `ready` are the three states a reader is
 * shown (`ProposalView` in lib/proposals/contract.ts). `closed` is a proposal no longer open on its
 * project: set aside, replaced by a later scan, or decided to the end. A closed proposal is kept.
 */
export const designProposalStatus = pgEnum("design_proposal_status", [
	"scanning",
	"failed",
	"ready",
	"closed",
]);

/** The kind of GitHub account an App is installed on, in GitHub's words lower-cased. */
export const gitAccountType = pgEnum("git_account_type", ["user", "organization"]);

/**
 * Whether an installation covers every repository of its account or a chosen list — GitHub's
 * `repository_selection`.
 */
export const gitRepositorySelection = pgEnum("git_repository_selection", ["all", "selected"]);

/**
 * The life of an App installation as the console holds it. `pending_owner` is an install that is
 * only a REQUEST, waiting for an organization owner to approve it on GitHub (spec §4.5).
 * `suspended` and `removed` follow GitHub's `installation` events. The token minter (GIT-G1) is to
 * refuse every status but `active`; nothing in this file enforces that.
 */
export const gitInstallationStatus = pgEnum("git_installation_status", [
	"pending_owner",
	"active",
	"suspended",
	"removed",
]);

/**
 * How a stored GitHub App install REQUEST stopped being pending (`git_install_requests`, #8484). A
 * request still waiting has none.
 *
 *   - `installed`  — this org bound an installation of the App through the install callback.
 *   - `approved`   — an owner installed the App on the requested account (an `installation.created`
 *                    webhook for that account); the binding still goes through the install callback.
 *   - `withdrawn`  — GitHub no longer lists the request as pending: cancelled or denied there.
 *   - `superseded` — a later request from the same org replaced it.
 */
export const gitInstallRequestResolution = pgEnum("git_install_request_resolution", [
	"installed",
	"approved",
	"withdrawn",
	"superseded",
]);

/** A pull request's state on the host. `merged` is a closed pull request whose head was merged. */
export const gitPullRequestState = pgEnum("git_pull_request_state", ["open", "closed", "merged"]);

/**
 * Who opened a pull request the loop follows (spec §4.4). `proposal` adds the first `alethia.yaml`
 * (ui → git); `change` carries a canvas or agent edit (`alethia/change-<id>`); `external` is one a
 * person opened that touches the design file.
 */
export const gitPullRequestKind = pgEnum("git_pull_request_kind", ["proposal", "change", "external"]);

/**
 * One environment's plan of one pull request head. `queued` and `running` are in flight;
 * `succeeded` and `failed` are the plan's answer; `skipped` is a head that is never planned (a fork
 * head, a project no longer managed in git) and concludes the check `neutral`; `superseded` is a
 * plan of a head the pull request has moved past.
 */
export const gitPrPlanStatus = pgEnum("git_pr_plan_status", [
	"queued",
	"running",
	"succeeded",
	"failed",
	"skipped",
	"superseded",
]);

/**
 * What became of one webhook delivery. `received` is claimed and not yet handled; `processed` ran
 * its handler; `ignored` was verified and needed nothing (an event for no bound installation, an
 * action the loop does not follow); `failed` raised in its handler and may be swept again.
 */
export const gitWebhookOutcome = pgEnum("git_webhook_outcome", [
	"received",
	"processed",
	"ignored",
	"failed",
]);

export type ProjectManagementMode = (typeof projectManagementMode.enumValues)[number];
export type DesignProposalStatus = (typeof designProposalStatus.enumValues)[number];
export type GitInstallationStatus = (typeof gitInstallationStatus.enumValues)[number];
export type GitInstallRequestResolution = (typeof gitInstallRequestResolution.enumValues)[number];
export type GitPullRequestKind = (typeof gitPullRequestKind.enumValues)[number];
export type GitPrPlanStatus = (typeof gitPrPlanStatus.enumValues)[number];
export type GitWebhookOutcome = (typeof gitWebhookOutcome.enumValues)[number];
