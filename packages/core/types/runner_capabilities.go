// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package types

// RunnerCapabilitiesHeader is the request header on which a runner tells the console which
// config_snapshot shapes it can decode: a comma-separated list of the capability names below. A
// runner that predates it sends no header at all, and is served exactly the snapshot it always was.
//
// WHY A RUNNER MUST SAY SO. The runner decodes config_snapshot STRICTLY (assertNoUnknownSnapshotKeys,
// #1973) — down into addons[] — so a key it has no field for fails the job outright. The console
// therefore emits a new snapshot key only to a runner that advertises the capability naming it, and
// strips it from the snapshot it serves to any other (apps/console/lib/runners/snapshot-capabilities.ts,
// applied at claim time — the stored snapshot, and its signature, are unchanged).
const RunnerCapabilitiesHeader = "X-Runner-Capabilities"

// RunnerCapabilityAddonByoMarker: the runner reads AddOnInstall.Byo (`addons[].byo`, #6445). Without
// it the console serves no `byo` key, and an OCI BYO chart is handled as it was before the marker.
const RunnerCapabilityAddonByoMarker = "addon-byo-marker"

// RunnerCapabilityPreviewNamespacePrefix: the runner reads ProjectConfig.PreviewNamespacePrefix (the
// top-level `preview_namespace_prefix`, #6494). Without it the console serves no such key. Stripping
// is safe because the key only feeds a Deploy-tab warning about a BYO chart in a preview namespace
// (provisioner.byoPreviewOverlap): an older runner deploys exactly as it did, minus that warning.
const RunnerCapabilityPreviewNamespacePrefix = "preview-namespace-prefix"

// RunnerCapabilityPlacementHostNamespaces: the runner reads ProjectConfig.PlacementHostNamespaces (the
// top-level `placement_host_namespaces`, #6551). Without it the console serves no such key. A runner
// that reads it REFUSES a namespace deploy whose snapshot lacks it; an older runner never checked a
// placement namespace against the host, so stripping leaves it deploying exactly as it did.
const RunnerCapabilityPlacementHostNamespaces = "placement-host-namespaces"

// RunnerCapabilityByoAdmission: the runner reads ProjectConfig.ByoAdmission (the top-level
// `byo_admission`, #6541). Without it the console serves no such key. Stripping is safe: an older
// runner decides a BYO namespace's admission mode from whether the namespace exists, as it always
// did, and does not apply the environment's enforce setting. The setting's dialog says so, and the
// Deploy tab shows the mode each namespace actually got, so the difference is visible.
const RunnerCapabilityByoAdmission = "byo-admission"

// RunnerCapabilityIacEngineSelect: the runner reads ProjectConfig.IacEngine (the top-level
// `iac_engine`, IAC-P2d) and resolves the OpenTofu engine per environment. Unlike the keys above it is
// NOT safe to strip: a runner without it runs its own baked engine, which can be older than the one
// that last applied the environment, and that is the downgrade the engine ratchet forbids. So a job
// whose snapshot carries `iac_engine` requires this capability, and fails with "update the runner"
// when no runner that has it is live (docs/design/iac-engine-selection.md §2.1).
const RunnerCapabilityIacEngineSelect = "iac-engine-select"

// RunnerCapabilityProjectResourceName: the runner reads ProjectConfig.ResourceName (the top-level
// `resource_name`, projects.resource_name) and names the project's cloud and cluster objects from it
// (names.ProjectResourceName). NOT safe to strip, like RunnerCapabilityIacEngineSelect: a runner
// without it would name a new project's objects from the display name, and an upgraded runner would
// then rename them. The console sends the key only for a project created since the column existed,
// and a job carrying it requires this capability.
const RunnerCapabilityProjectResourceName = "project-resource-name"

// RunnerCapabilityServiceExposure: the runner reads ProjectServiceConfig.Public and .Hostname
// (`services[].public` / `services[].hostname`, #10685) and renders an Ingress only for a public
// service, at its own hostname. NOT safe to strip: the console writes either key only where it
// differs from what an older runner does anyway (every service public once the environment has a
// domain), so stripping `public: false` would publish a private service. A job whose snapshot
// carries either key requires this capability.
const RunnerCapabilityServiceExposure = "service-exposure"

// RunnerCapabilityEnvironmentTier: the runner reads ProjectConfig.EnvironmentTier (the top-level
// `environment_tier`, #10725), and a Hetzner production environment then gets three control-plane
// nodes behind an API load balancer. NOT safe to strip: served without it, a runner would build a NEW
// production cluster with one node, which stays at one for good (an existing cluster keeps its size).
// The console sends the key only for a Hetzner production environment that has never been deployed,
// refuses the plan or deploy before it is queued when the job's live runners all lack this
// capability, and a job carrying it requires the capability at claim.
const RunnerCapabilityEnvironmentTier = "environment-tier"

// RunnerCapabilitySecretEnv: the runner builds secret environment variables (#10684) — it writes the
// `secret_env_bindings` tfvar the AWS and Azure templates grant each service's own identity from, and
// renders the service's own SecretStore and ExternalSecret (manifests/secret_env.go). It reads the
// existing `services[].secret_env` key, so nothing is stripped; the console uses this capability to
// REFUSE setting a secret value, and a plan or deploy carrying one, when the environment's live runners
// all lack it, because an older runner would carry the reference and mount nothing.
const RunnerCapabilitySecretEnv = "secret-env"

// RunnerSnapshotCapabilities is every capability this build advertises.
var RunnerSnapshotCapabilities = []string{RunnerCapabilityAddonByoMarker, RunnerCapabilityPreviewNamespacePrefix, RunnerCapabilityPlacementHostNamespaces, RunnerCapabilityByoAdmission, RunnerCapabilityIacEngineSelect, RunnerCapabilityProjectResourceName, RunnerCapabilityEnvironmentTier, RunnerCapabilityServiceExposure, RunnerCapabilitySecretEnv}
