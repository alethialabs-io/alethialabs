// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package types

// EngineSelection is what the console knows about one environment's OpenTofu engine
// (project_environments.engine_pin and engine_last_applied, docs/design/iac-engine-selection.md §2.1).
type EngineSelection struct {
	// Pin is the owner's explicit OpenTofu version for this environment, or nil for no pin.
	Pin *string `json:"pin"`
	// LastApplied is the newest OpenTofu version that has written this environment's state, or
	// nil when it was never applied.
	LastApplied *string `json:"last_applied"`
}

type ProjectConfig struct {
	ID          string `json:"id"`
	UserID      string `json:"user_id"`
	ProjectName string `json:"project_name"`
	// ResourceName is projects.resource_name: what this project's cloud and cluster objects are named
	// from. The project's slug, frozen at create, for a project created since the column existed;
	// empty before, and then the objects keep being named from ProjectName exactly as they always
	// were. Read it through names.ProjectResourceName, never directly.
	ResourceName     string           `json:"resource_name,omitempty"`
	EnvironmentStage EnvironmentStage `json:"environment_stage"`
	// EnvironmentTier is the environment's tier, the environment_stage ENUM (development, staging,
	// production). EnvironmentStage above carries the environment's NAME on the wire (a frozen key),
	// so it cannot answer "is this production". Empty on a snapshot written before the key existed,
	// which reads as not production (#10725: Hetzner's production control-plane default).
	EnvironmentTier EnvironmentStage `json:"environment_tier,omitempty"`
	Region          string           `json:"region"`
	// IacVersion is the project's stored `iac_version`. The runner does NOT run it: since IAC-P2d
	// the engine is resolved per environment from IacEngine and the module itself
	// (tofu.Resolve, docs/design/iac-engine-selection.md §2.1 and §10 O1). It stays on the wire
	// for compatibility only.
	IacVersion      string        `json:"iac_version"`
	CloudIdentityID string        `json:"cloud_identity_id"`
	Provider        CloudProvider `json:"provider"`

	// IacEngine is the environment's engine selection input (IAC-P2). Nil on a snapshot written
	// before P2, which the resolver treats as "no pin, never applied". The console writes it only
	// for a runner that advertises RunnerCapabilityIacEngineSelect.
	IacEngine *EngineSelection `json:"iac_engine,omitempty"`

	// EnvironmentID is the target environment's stable UUID (distinct from the human
	// EnvironmentStage name). Emitted as the `alethia:environment-id` tag/label so a
	// guarded sweeper can scope destroys to exactly one environment's cloud resources.
	EnvironmentID string `json:"environment_id,omitempty"`

	// Placement (decoupled env-model, #836): where this Environment runs on its Fabric.
	// FabricID = the infra unit (control plane + network + shared add-ons + tofu state) this env
	// is placed onto; PlacementMode ∈ namespace|vcluster|dedicated; Namespace = the ArgoCD
	// destination namespace for namespace/vcluster placements (empty → derived from the env name).
	// The provisioner (#838) keys tofu state per-Fabric and sets the ArgoCD Application
	// destination from these. Empty PlacementMode is treated as `dedicated` (legacy env=cluster).
	FabricID      string        `json:"fabric_id,omitempty"`
	PlacementMode PlacementMode `json:"placement_mode,omitempty"`
	Namespace     string        `json:"namespace,omitempty"`

	// Classification is the frozen per-dimension classification captured onto the job's
	// config_snapshot by the console (B1.1): dimension key → sorted value slugs, with the
	// environment overriding the project per dimension. B1.2 turns it into per-cloud
	// resource tags/labels via cloud/tags.go. Empty for unclassified projects.
	Classification map[string][]string `json:"classification,omitempty"`

	Network       ProjectNetworkConfig       `json:"network"`
	Cluster       ProjectClusterConfig       `json:"cluster"`
	DNS           ProjectDNSConfig           `json:"dns"`
	Observability ProjectObservabilityConfig `json:"observability"`
	Repositories  ProjectRepositoriesConfig  `json:"repositories"`
	SourceRepos   []ProjectSourceRepoConfig  `json:"source_repos,omitempty"`

	Databases           []ProjectDatabaseConfig          `json:"databases"`
	Caches              []ProjectCacheConfig             `json:"caches"`
	Queues              []ProjectQueueConfig             `json:"queues"`
	Topics              []ProjectTopicConfig             `json:"topics"`
	NosqlTables         []ProjectNosqlConfig             `json:"nosql_tables"`
	Secrets             []ProjectSecretConfig            `json:"secrets"`
	ContainerRegistries []ProjectContainerRegistryConfig `json:"container_registries"`
	HelmRegistries      []ProjectHelmRegistryConfig      `json:"helm_registries,omitempty"`
	StorageBuckets      []ProjectStorageBucketConfig     `json:"storage_buckets"`

	// Services are first-class application workloads (the customer's own code) — the W1
	// north-star model. The runner turns each into k8s manifests (build/push in W2).
	Services []ProjectServiceConfig `json:"services"`

	// Marketplace add-ons — free OSS Helm charts (Grafana, Loki, …) resolved by the console
	// into install specs. The runner renders one ArgoCD Application per entry after the
	// cluster + ArgoCD are up. Empty for projects that enabled no add-ons.
	AddOns []AddOnInstall `json:"addons,omitempty"`

	// WebhookCAConsumers names workloads on this project that are NOT marketplace add-ons but
	// whose admission webhook still takes its serving certificate from cert-manager. The case it
	// exists for is KServe (#4990): the AI Workloads starter ships it as its own ArgoCD Application
	// from the customer's apps repo, so no AddOnInstall carries RequiresCertManager for it, yet
	// KServe v0.15.2's chart always renders a cert-manager Certificate and a namespaced
	// SelfSigned Issuer and cannot start without the cert-manager controller and CRDs.
	//
	// The console sets it on the PROJECT (projects.webhook_ca_consumers) when the project is
	// created from a template that needs it, and emits it only when non-empty. The runner reads it
	// into InfraFacts.WebhookCAConsumers alongside the add-on specs, so the platform cert-manager
	// Application installs issuer-free and stays the ONE owner of the cert-manager CRDs (#1722).
	// It never asks for a ClusterIssuer: public certificates remain the managed-certificate
	// switch's job.
	WebhookCAConsumers []string `json:"webhook_ca_consumers,omitempty"`

	// PreviewNamespacePrefix is the project's PR-preview namespace prefix
	// (project_preview_config.namespace_prefix), so the runner can report a BYO chart stored in one of
	// the project's preview namespaces (argocd.ByoPreviewNamespaceConflict, #6494). The console emits
	// it only when the project has a preview configuration; empty means it has none, and so no preview
	// namespaces — it is NOT the preview renderers' "preview" default.
	PreviewNamespacePrefix string `json:"preview_namespace_prefix,omitempty"`

	// PlacementHostNamespaces are the namespaces the HOST environment (the `dedicated` environment
	// that owns this Fabric's cluster) uses for its own bring-your-own charts, computed by the console
	// from the host's rows (#6551). A namespace placement may not deploy into one of them
	// (argocd.PlacementNamespaceReason). The console emits it for a `namespace` placement only, as a
	// list that may be empty. NIL — the key absent — means the console did not compute it, and the
	// runner then REFUSES a namespace deploy rather than assume the host uses nothing. A pointer so
	// that "computed, and empty" and "not computed" stay two different values.
	PlacementHostNamespaces *[]string `json:"placement_host_namespaces,omitempty"`

	// ByoAdmission is what the console knows about this environment's bring-your-own charts that
	// decides their namespaces' admission mode (#6541, argocd.DecideByoAdmission). The console emits
	// it only when the environment has at least one BYO chart, gated on
	// RunnerCapabilityByoAdmission. NIL — the key absent — means the console did not send it (an
	// older console, or a snapshot stored before the key): the setting is then off and the console's
	// record empty, and the runner decides from the cluster alone (its live Application reads).
	ByoAdmission *ByoAdmissionConfig `json:"byo_admission,omitempty"`

	// IacSource, when set, marks this project as BRING-YOUR-OWN IaC: the runner
	// provisions the customer's own OpenTofu root module (cloned at a pinned commit
	// from git) instead of a bundled Alethia template. It is the fail-closed
	// execution path for UNTRUSTED customer OpenTofu — the provisioner re-runs the
	// static iacsafety gate inline before any plan/apply. Nil for template-based
	// (canvas / catalog-composed) projects.
	IacSource *ProjectIacSourceConfig `json:"iac_source,omitempty"`

	GitAccessToken string `json:"git_access_token"`

	// GitProviders maps each repo URL the runner fetched a git token for to the provider the console
	// said minted it ("github", "gitlab", "bitbucket"). Populated at runtime, never from the
	// snapshot. It picks the username sent with that repo's token (git.TokenUsername); a repo with no
	// entry gets the username sent before providers were named.
	GitProviders map[string]string `json:"-"`

	// Populated at runtime from CloudIdentity, not from snapshot
	CloudAccountID string `json:"-"`

	// CloudResourceGroup is the one resource group an Azure connection's role is scoped to, or "" for
	// a subscription-scoped connection. Populated at runtime from CloudIdentity, never from the
	// snapshot, so a design cannot choose it.
	CloudResourceGroup string `json:"-"`

	// Populated at runtime from the claim response (decrypted), not from snapshot.
	// Keyed lookups happen via ConnectorCredentialFor.
	ConnectorCredentials []ConnectorCredential `json:"-"`
}

// ByoAdmissionConfig is the snapshot's `byo_admission` (#6541): the environment's setting, and each
// BYO chart's history in this environment. Neither field is omitempty — once the key is sent, false
// and an empty list are statements, not omissions.
type ByoAdmissionConfig struct {
	// Enforce is project_environments.byo_admission_enforce: put every BYO namespace of this
	// environment in "enforce". Off by default, and off for every environment that existed before it.
	Enforce bool `json:"enforce"`
	// DeployedCharts are the ids of the environment's BYO charts whose ArgoCD Application a console
	// read-back has EVER seen in a running state (project_addons.first_observed_running_at: set once,
	// on the first Healthy, Progressing, Degraded or Suspended read, and never cleared). Sorted. It is
	// the console's memory for a cluster that can no longer say — a re-provisioned one has no
	// Applications — and it only ever chooses "warn" over "enforce": the runner's live Application
	// read alone lets a chart into a namespace that is not this environment's
	// (argocd.ByoAdmissionInput.RunsHere).
	DeployedCharts []string `json:"deployed_charts"`
}

// ProjectIacSourceConfig pins the customer's own OpenTofu root module for a
// bring-your-own IaC deploy. The console emits it on the config snapshot (C1); the
// runner clones RepoURL at the EXACT CommitSHA (not just Ref — a ref can move after
// the safety scan, TOCTOU), resolves Path inside the clone (traversal-guarded), and
// provisions that directory. VarValues are the customer's own tfvars, constrained to
// scalar string/number/bool at the write step (no nested objects/injection).
type ProjectIacSourceConfig struct {
	// RepoURL is the git repository holding the module (https or ssh form).
	RepoURL string `json:"repo_url"`
	// Ref is the branch or tag the customer selected (used for the clone; the
	// CommitSHA below is what is actually checked out).
	Ref string `json:"ref"`
	// Path is the module directory relative to the repo root ("" / "." = root).
	Path string `json:"path"`
	// CommitSHA is the pinned full commit that was scanned and approved. The deploy
	// MUST check this out (never the moving Ref) so plan/apply run the exact bytes
	// the safety gate vetted.
	CommitSHA string `json:"commit_sha"`
	// VarValues are the customer-supplied tofu variable values. Genuinely arbitrary
	// customer JSON, so map[string]any is acceptable here — but each value is coerced
	// to string/number/bool at the tfvar-write step; anything else is rejected.
	VarValues map[string]any `json:"var_values"`
}

// ConnectorCredential carries a decrypted api_key credential for a pluggable
// connector, attached to the job at claim time (never stored in config_snapshot).
type ConnectorCredential struct {
	Category    string            `json:"category"`
	Slug        string            `json:"slug"`
	Credentials map[string]string `json:"credentials"`
}

// ConnectorCredentialFor returns the decrypted credential fields for a given
// (category, slug), or nil if none was attached.
func (c *ProjectConfig) ConnectorCredentialFor(category, slug string) map[string]string {
	for _, cc := range c.ConnectorCredentials {
		if cc.Category == category && cc.Slug == slug {
			return cc.Credentials
		}
	}
	return nil
}

// Placement is the resolved cloud placement of a single resource ("versatile
// model"). It is embedded in every component config so each resource can name its
// own cloud independently of the project's primary one. Empty fields mean "inherit the
// project's primary placement" — buildConfigSnapshot resolves them to concrete values
// before they reach the runner. CloudProvider is intentionally NOT named "provider":
// several components already carry a pluggable connector slug under json:"provider"
// (cloudflare/vault/…), which is an orthogonal concern from the cloud account.
type Placement struct {
	CloudProvider   CloudProvider `json:"cloud_provider"`
	CloudIdentityID string        `json:"cloud_identity_id"`
	Region          string        `json:"region"`
}

type ProjectNetworkConfig struct {
	Placement
	ProvisionNetwork bool   `json:"provision_network"`
	CIDRBlock        string `json:"cidr_block"`
	NetworkID        string `json:"network_id"`
	SingleNatGateway bool   `json:"single_nat_gateway"`
	// SubnetIDs is the user's explicit brownfield subnet selection (native subnet ids
	// from cloud inventory). Empty means auto-discover the VPC's subnets — today's
	// behaviour — so it is backward compatible. Emitted onto the config snapshot only
	// when non-empty; consumed per-cloud in ProviderTfvars (gcp/azure/alibaba) and in
	// deploy.go's AWS brownfield subnet classification (#1352).
	SubnetIDs []string `json:"subnet_ids,omitempty"`
	// AllowedCidrBlocks are EXTRA source ranges permitted to reach resources in this
	// network, on top of whatever the template already allows. The canvas and the CLI
	// have collected it since the network inspector shipped; nothing modelled it, so
	// `json.Unmarshal` dropped it here and a user could type an allow-list, save it, and
	// be shown a setting that changed nothing (#1987).
	//
	// ADDITIVE by definition — "extra networks permitted", never "only these". Empty (the
	// default) therefore means no extra rules and is bit-for-bit behaviour-preserving,
	// which is also what keeps it from locking the external runner out of a cluster it
	// still has to provision.
	AllowedCidrBlocks []string `json:"allowed_cidr_blocks,omitempty"`
	// ProviderConfig carries per-cloud NETWORK knobs the typed fields above do not model, merged
	// into tfvars by name (mergeProviderConfig), the same shape #4259 landed for the seven leaf
	// kinds. Its absence is what #4319 found: the template-knob manifest measures which
	// `(cloud, component)` cells a `provider_config` can reach, and `network` reached NOTHING on
	// every cloud — each one declares network variables and no field existed to carry a value to
	// them. That is a gap and not a ceiling: the resource exists and the knobs are declared.
	//
	// Reserved keys are the per-cloud root lists (`awsRootReserved` and friends), consulted at every
	// root-level merge rather than only at this one — a key a typed field above already owns must not
	// arrive again under its own name as an undeclared duplicate.
	ProviderConfig map[string]any `json:"provider_config"`
}

// NodeSize is a cloud-indifferent node capability; the catalog resolver maps it to the
// nearest concrete per-provider instance type at provision time.
type NodeSize struct {
	VCPU     float64 `json:"vcpu"`
	MemoryGB float64 `json:"memory_gb"`
}

type ProjectClusterConfig struct {
	Placement
	ClusterVersion string `json:"cluster_version"`
	// Provisioned cluster name (populated on the snapshot after the first deploy). Lets a
	// day-2 job (drift inspection) acquire kubeconfig standalone via ConfigureKubeconfig.
	ClusterName string `json:"cluster_name"`
	// Concrete provider SKUs (legacy / explicit override). When empty, NodeSize resolves.
	InstanceTypes []string `json:"instance_types"`
	// Cloud-indifferent node capability (preferred); resolved to InstanceTypes per provider.
	NodeSize        *NodeSize `json:"node_size"`
	NodeMinSize     int       `json:"node_min_size"`
	NodeMaxSize     int       `json:"node_max_size"`
	NodeDesiredSize int       `json:"node_desired_size"`
	NodeDiskSizeGB  *int      `json:"node_disk_size_gb"`
	// CapacityType is the node pool's purchase option: "on_demand", "spot", or "" (unset = the
	// template default, on-demand on every cloud). Each provider maps it onto its template's own
	// knob (#5315): aws eks_ng_capacity_type, gcp gke_spot, azure aks_spot_enabled (a separate Spot
	// worker pool — AKS keeps its system pool on-demand), alibaba ack_node_capacity_type. Hetzner
	// has no interruptible tier, so its ValidateConfig refuses "spot".
	// omitempty: absent when unset, so snapshots that never set it stay byte-identical.
	CapacityType   NodeCapacityType `json:"capacity_type,omitempty"`
	ClusterAdmins  []any            `json:"cluster_admins"`
	ProviderConfig map[string]any   `json:"provider_config"`

	// ControlPlaneNodes is how many Kubernetes control-plane nodes the cluster runs: 1, or 3 behind a
	// load balancer for the API. 2 is refused (ControlPlaneQuorumReason): etcd needs a majority, so a
	// second node adds a failure point and no tolerance. Only a cluster Alethia runs itself can honour
	// it (Hetzner); the managed clouds run their own control plane (DesignContractFields). Nil means
	// the stage default, DefaultControlPlaneNodes (read from EnvironmentTier). The Hetzner provider
	// reads it (#10725); a cluster that already runs keeps the size it was built with
	// (infra/templates/project/hetzner/api_lb.tf).
	ControlPlaneNodes *int `json:"control_plane_nodes,omitempty" contract:"design"`
}

type ProjectDNSConfig struct {
	Placement
	Enabled bool `json:"enabled"`
	// Pluggable provider slug (connectors.slug); "" / "native" = cloud-native DNS.
	Provider   string `json:"provider"`
	ZoneID     string `json:"zone_id"`
	DomainName string `json:"domain_name"`
	// ManagedCertificate / WafEnabled are the canvas's own two DNS switches. Each cloud
	// fronts them with a differently-named tfvar (acm_certificate_enable, cloud_armor_enabled,
	// azure_waf_enabled, …), so the per-cloud provider ORs the typed field into the local it
	// already derives from ProviderConfig — the JSONB key stays the per-cloud override and the
	// typed field is the product's answer. Both are `omitempty`: absent-when-false keeps the
	// byte-locked config-snapshot fixtures green.
	//
	// WafEnabled is spelled Waf, not WAF, on purpose: check-offer-parity's carrier trace derives
	// the field name from the offer key (`waf_enabled` → `WafEnabled`), and a Go-idiomatic
	// WAFEnabled would make the trace find nothing and silently report the switch as dropped.
	ManagedCertificate bool           `json:"managed_certificate,omitempty"`
	WafEnabled         bool           `json:"waf_enabled,omitempty"`
	ProviderConfig     map[string]any `json:"provider_config"`
}

// ProjectObservabilityConfig — pluggable-only component (no cloud-native default).
type ProjectObservabilityConfig struct {
	Placement
	Enabled        bool           `json:"enabled"`
	Provider       string         `json:"provider"`
	ProviderConfig map[string]any `json:"provider_config"`
}

type ProjectRepositoriesConfig struct {
	AppsDestinationRepo string `json:"apps_destination_repo"`
	// AppsPath is the subpath within AppsDestinationRepo that a PLACED environment's ArgoCD
	// Application syncs — the per-tier Kustomize overlay ("overlays/dev") that makes a placed
	// environment deliver its own tier instead of the whole repository.
	//
	// EMPTY MEANS THE REPOSITORY ROOT: unset renders `path: '.'`, byte-identical to every deploy
	// that predates this field, so no existing tenant's Application moves.
	//
	// IT APPLIES ON ALL THREE PLACEMENT MODES, `dedicated` included. This comment used to say the
	// dedicated path ignored it, and that was true of the defect rather than of the field: the
	// value was read only by the namespace and vcluster paths, so a dedicated environment
	// delivered the repo root no matter what it declared. infra/templates/argocd/user-apps.yaml
	// renders `path` from this value with no placement branch.
	//
	// Naming a path also turns overlay DISCOVERY off — user-apps-overlays.yaml renders only when
	// this is empty, because a glob anchored at the repo root would adopt the very overlays the
	// named path is placing, and both Applications would claim the same Deployments with
	// selfHeal: true. So the two are alternatives, not layers: an explicit path, or discovery.
	AppsPath string `json:"apps_path,omitempty"`
}

// ProjectSourceRepoConfig is a scanned source repo (1:N) + its detected services,
// carried in the config snapshot so the runner can generate app manifests at deploy
// time (the "generate" apps path).
type ProjectSourceRepoConfig struct {
	RepoURL  string            `json:"repo_url"`
	Ref      string            `json:"ref,omitempty"`
	ScanPath string            `json:"scan_path,omitempty"`
	Services []DetectedService `json:"services,omitempty"`
}

type ProjectDatabaseConfig struct {
	Placement
	Name string `json:"name"`
	// Concrete provider engine (legacy / explicit). When empty, EngineFamily resolves it.
	Engine string `json:"engine"`
	// Cloud-indifferent engine family ("postgres" | "mysql"); resolved per provider.
	EngineFamily        string   `json:"engine_family"`
	EngineVersion       string   `json:"engine_version"`
	InstanceClass       string   `json:"instance_class"`
	MinCapacity         *float64 `json:"min_capacity"`
	MaxCapacity         *float64 `json:"max_capacity"`
	Port                *int     `json:"port"`
	BackupRetentionDays *int     `json:"backup_retention_days"`
	IamAuth             *bool    `json:"iam_auth"`
	// ProviderConfig carries per-cloud database knobs the typed fields above do not model,
	// merged into tfvars by name (mergeProviderConfig). Each provider RESERVES its own
	// IAM-auth flag, so keyless can never be switched on from here for a cloud × engine cell
	// the canvas did not offer — that would walk around both the offer-parity guard (#1508)
	// and the visibleWhen gate (#1510).
	ProviderConfig map[string]any `json:"provider_config"`
}

type ProjectCacheConfig struct {
	Placement
	Name          string      `json:"name"`
	Engine        CacheEngine `json:"engine"`
	EngineVersion string      `json:"engine_version"`
	// Concrete provider SKU (legacy / explicit). When empty, MemoryGB resolves it.
	NodeType string `json:"node_type"`
	// Cloud-indifferent size (preferred); resolved to the nearest provider SKU.
	MemoryGB      float64 `json:"memory_gb"`
	NumCacheNodes *int    `json:"num_cache_nodes"`
	MultiAz       *bool   `json:"multi_az"`
	// Extra networks permitted to reach the cache (the cluster always can).
	// Collected by the inspector's cache-network section and the CLI; without
	// this field json.Unmarshal dropped the value on every cloud and the cache
	// was provisioned with the template's default access rules only (#1981).
	AllowedCidrBlocks []string `json:"allowed_cidr_blocks"`
	// ProviderConfig carries per-cloud cache knobs the typed fields above do not model
	// (redis_*/valkey_*, memorystore_*, azure_cache_*, kvstore_*), merged into tfvars by
	// name by each provider's passthrough. Same contract as the database's.
	ProviderConfig map[string]any `json:"provider_config"`
}

type ProjectQueueConfig struct {
	Placement
	Name              string         `json:"name"`
	Ordered           *bool          `json:"ordered"`
	VisibilityTimeout *int           `json:"visibility_timeout"`
	MessageRetention  *int           `json:"message_retention"`
	ProviderConfig    map[string]any `json:"provider_config"`
}

type ProjectTopicConfig struct {
	Placement
	Name          string              `json:"name"`
	Subscriptions []TopicSubscription `json:"subscriptions"`
	// ProviderConfig carries per-cloud topic knobs (SNS / Pub/Sub / Service Bus / MNS)
	// the typed fields do not model, merged into the topic's tfvars item by name.
	ProviderConfig map[string]any `json:"provider_config"`
}

type TopicSubscription struct {
	Protocol TopicSubscriptionProtocol `json:"protocol"`
	Endpoint string                    `json:"endpoint"`
}

type ProjectNosqlConfig struct {
	Placement
	Name                string            `json:"name"`
	PartitionKey        string            `json:"partition_key"`
	PartitionKeyType    NosqlKeyType      `json:"partition_key_type"`
	SortKey             string            `json:"sort_key"`
	SortKeyType         NosqlKeyType      `json:"sort_key_type"`
	TableType           NosqlTableType    `json:"table_type"`
	CapacityMode        NosqlCapacityMode `json:"capacity_mode"`
	PointInTimeRecovery bool              `json:"point_in_time_recovery"`
	// Replica regions for a global table. Collected by the inspector's
	// nosql-replication section and the CLI; without this field json.Unmarshal
	// dropped the value and a global table got the template's default replica
	// set, not the regions the user chose (#1982).
	GlobalReplicas []string `json:"global_replicas"`
	// ProviderConfig carries per-cloud table knobs (DynamoDB / Firestore / Cosmos / OTS).
	// The column has existed on project_nosql_tables since the connectors phase; without
	// this field json.Unmarshal dropped it, so a value the console stored never reached
	// the runner.
	ProviderConfig map[string]any `json:"provider_config"`
}

type ProjectSecretConfig struct {
	Placement
	Name         string `json:"name"`
	Generate     bool   `json:"generate"`
	Length       int    `json:"length"`
	SpecialChars bool   `json:"special_chars"`
	// Pluggable provider slug (connectors.slug); "" / "native" = cloud-native store.
	Provider       string         `json:"provider"`
	ProviderConfig map[string]any `json:"provider_config"`
}

type ProjectContainerRegistryConfig struct {
	Placement
	Name string `json:"name"`
	// Pluggable provider slug (connectors.slug); "" / "native" = cloud-native registry.
	Provider string `json:"provider"`
	// Cross-cloud registry switches — typed fields rather than ProviderConfig keys since #1811.
	// They are shown on all four managed clouds, so they were cross-cloud settings misfiled as
	// provider knobs; and the offer-parity carrier probe can only follow a TYPED field, so a value
	// read out of ProviderConfig is indistinguishable from a value nobody reads at all.
	//
	// POINTERS, deliberately. Every template already defaults to the SAFE setting (ECR:
	// IMMUTABLE + scan-on-push), so "absent" has to mean "leave the template default alone"
	// rather than "false" — decoding a missing field as false would downgrade every repository a
	// live project already has. The console column defaults to true, so a real row always carries
	// a value and only a hand-written snapshot can be silent.
	ImmutableTags         *bool `json:"immutable_tags"`
	VulnerabilityScanning *bool `json:"vulnerability_scanning"`

	ProviderConfig map[string]any `json:"provider_config"`
}

// There is deliberately NO `func (r ProjectContainerRegistryConfig) Immutable() bool` wrapper here,
// tempting as it is: every provider spells `r.ImmutableTags == nil || *r.ImmutableTags` out. The
// offer-parity carrier probe decides that a switch is carried by finding a literal `.ImmutableTags`
// in a function inside packages/core/cloud that is reachable from that cloud's ProviderTfvars. A
// wrapper here moves the only read into packages/core/types, which the probe does not index — so
// every cloud using it would score "carries nothing" while working perfectly, the baseline entry
// could never be deleted, and the build would stay green either way. A wrapper in the cloud package
// is no better: it makes the emit a scalar aggregator, which the probe reads as a ROOT tfvar named
// after the attribute. Four lines of repetition buy a measurement that means something.

// ProjectHelmRegistryConfig selects a connected private Helm/OCI chart-repo connector
// (connectors.slug in the helm_registry category) for a project. Unlike a container registry (a
// dockerconfigjson imagePullSecret for image pulls), its downstream artifact is an ArgoCD
// repository-credential Secret ArgoCD matches to an add-on/BYO Application by chart-repo URL, so a
// private OCI/HTTPS chart pull authenticates. ProviderConfig carries the non-secret repo URL/host;
// the credential fields arrive out-of-band via ConnectorCredentialFor("helm_registry", Provider).
type ProjectHelmRegistryConfig struct {
	Placement
	Name string `json:"name"`
	// Pluggable provider slug (connectors.slug); the helm_registry category has no cloud-native form.
	Provider       string         `json:"provider"`
	ProviderConfig map[string]any `json:"provider_config"`
}

type ProjectStorageBucketConfig struct {
	Placement
	Name              string         `json:"name"`
	Versioning        bool           `json:"versioning"`
	EncryptionEnabled bool           `json:"encryption_enabled"`
	PublicAccess      bool           `json:"public_access"`
	CorsOrigins       []string       `json:"cors_origins"`
	ProviderConfig    map[string]any `json:"provider_config"`
}

// ProjectServiceConfig is a first-class application workload (W1) — the customer's own code,
// run as a Deployment/Job/CronJob/StatefulSet. The runner renders it to k8s manifests; image
// build/push (from Source when Kind=="repo") is W2, infra-binding is W3.
type ProjectServiceConfig struct {
	Placement
	Name   string               `json:"name"`
	Type   ServiceWorkloadType  `json:"type"` // deployment | job | cronjob | statefulset
	Source ProjectServiceSource `json:"source"`
	Build  *ProjectServiceBuild `json:"build,omitempty"`
	Env    []ServiceEnvVar      `json:"env"`
	// Bindings are the W3 edges to backing resources (service→database/cache/queue/secret) and
	// the env each injects. The runner resolves each to the provisioned resource's endpoint
	// (tofu output) / credentials (ExternalSecret → k8s Secret) at deploy time.
	Bindings []ServiceBinding `json:"bindings"`
	// Ports are every container port the workload exposes; all are rendered (#10681). The first is the
	// one the Service answers on port 80; every other answers on its own number.
	Ports     []ServicePort     `json:"ports" contract:"design"`
	Replicas  int               `json:"replicas"`
	Resources *ServiceResources `json:"resources,omitempty"`
	// Probe is the single health probe every service has carried so far, rendered as both readiness
	// and liveness. ReadinessProbe and LivenessProbe below split it; each one that is nil falls back
	// to Probe, so a design written before the split keeps its behaviour.
	Probe *ServiceProbe `json:"probe,omitempty"`

	// ── Design contract, wave 1 (#10680) ─────────────────────────────────────────────────────────
	// Every field below is DECLARED here, in apps/console/lib/validations/design-contract.ts and in
	// DesignContractFields. Each stays gated (Offered: false) until the lane named as its Owner renders
	// it AND the console can store it. Schedule, Retries, the split probes, DisruptionBudget and
	// Autoscale are rendered by manifests (#10681) and checked by cloud.ValidateConfig, but have no
	// project_services column yet, so they stay un-offered until the column lane lands. All are
	// omitempty, so a snapshot that does not set them is byte-identical to one written before they
	// existed.

	// Schedule is a cron job's schedule: five cron fields or one of @hourly/@daily/@weekly/@monthly/
	// @yearly. Required when Type is cronjob and refused on every other type.
	Schedule string `json:"schedule,omitempty" contract:"design"`
	// Retries is a job's or cron job's backoff limit. Nil means DefaultServiceRetries (Kubernetes'
	// own default). Refused on a deployment.
	Retries *int `json:"retries,omitempty" contract:"design"`
	// ReadinessProbe decides when a pod receives traffic ("Ready when"). Nil falls back to Probe.
	ReadinessProbe *ServiceProbe `json:"readiness_probe,omitempty" contract:"design"`
	// LivenessProbe decides when a pod is restarted ("Restart when"). Nil falls back to Probe.
	LivenessProbe *ServiceProbe `json:"liveness_probe,omitempty" contract:"design"`
	// DisruptionBudget is the deployment's PodDisruptionBudget. Nil means
	// DefaultServiceDisruptionBudget. Refused on a job or cron job.
	DisruptionBudget *ServiceDisruptionBudget `json:"disruption_budget,omitempty" contract:"design"`
	// Autoscale is the deployment's HorizontalPodAutoscaler. Nil means off: Replicas pods, fixed.
	Autoscale *ServiceAutoscale `json:"autoscale,omitempty" contract:"design"`
	// Public says whether the service answers on the internet at its own HTTPS hostname
	// (DECISIONS SL-D19: private by default, public is a switch per service).
	//
	// THE MIGRATION RULE, stated once for the lane that adds the column (#10685):
	//   - a NEW service is created with public = false;
	//   - an EXISTING service in a project that has a domain today is backfilled public = true, so no
	//     hostname that answers today is taken away by the upgrade;
	//   - an existing service in a project with no domain is backfilled false (it has no hostname).
	//
	// A POINTER, so that "the console did not say" stays distinct from false: nil is a snapshot
	// written before the column existed, and the renderer keeps today's behaviour for it (an
	// Ingress for every service when the project has a domain). The console writes it only where it
	// differs from that rule, so an unchanged design freezes the same snapshot bytes; a snapshot that
	// carries it needs a runner with RunnerCapabilityServiceExposure.
	Public *bool `json:"public,omitempty" contract:"design"`
	// Hostname is the DNS label the service answers on under the project's domain
	// (<hostname>.<domain>). Only meaningful when Public is true and refused otherwise
	// (HostnameRequiresPublicReason). Empty means the service's name.
	Hostname string `json:"hostname,omitempty" contract:"design"`
	// SecretEnv are environment variables whose VALUE lives in the cloud's secret store (Secrets
	// Manager, Key Vault, Vault in the cluster) and reaches the pod through External Secrets. The
	// design holds the reference only — there is no value field, by construction.
	SecretEnv []ServiceSecretEnvVar `json:"secret_env,omitempty" contract:"design"`

	// ResolvedImage is the W2 build's write-back slot — the pushed image digest URI
	// (e.g. "<acct>.dkr.ecr.<region>.amazonaws.com/<repo>@sha256:…") persisted from a BUILD
	// job's result. Distinct from Source (the user's input); empty until a build has run.
	// The manifest renderer substitutes it for the workload image (retiring ":latest").
	ResolvedImage string `json:"resolved_image,omitempty"`
}

// ProjectServiceSource is the flattened form of the TS discriminated union
// ({kind:"repo",repo_url,path} | {kind:"image",image}) — Kind selects which fields apply.
type ProjectServiceSource struct {
	Kind    string `json:"kind"` // "repo" | "image"
	RepoURL string `json:"repo_url,omitempty"`
	Path    string `json:"path,omitempty"`
	Image   string `json:"image,omitempty"`
}

// ProjectServiceBuild is the build config when Source.Kind == "repo".
type ProjectServiceBuild struct {
	Dockerfile string `json:"dockerfile,omitempty"`
	Context    string `json:"context,omitempty"`
}

// ServiceEnvVar is a plain environment variable (secret env-from is W4).
type ServiceEnvVar struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ServiceBinding is a service's declared edge to a backing resource (referenced by {Kind, Name} —
// the config join key) plus the env its connection facets inject. Non-secret facets
// (endpoint/port) resolve to templated values from the resource's tofu outputs; credential facets
// resolve keylessly via an ExternalSecret (ESO ClusterSecretStore) → k8s Secret → secretKeyRef.
type ServiceBinding struct {
	Target ServiceBindingTarget      `json:"target"`
	Inject []ServiceBindingInjection `json:"inject"`
}

// ServiceBindingTarget references the backing resource by kind + name.
//
// A FIRST-CLASS target (an Alethia-provisioned database/cache/queue) has Address == "" and
// nil OutputKeys: its facets resolve from the platform template's known output keys
// (manifests.endpointOutputKey). A BYO-IaC target — a resource in a customer-authored tofu
// module — sets Address (its Terraform address, the universal join key) and OutputKeys,
// because the module's outputs follow the CUSTOMER's naming, which no platform key map can
// know (#687). Address != "" is the discriminator.
type ServiceBindingTarget struct {
	Kind ServiceBindingKind `json:"kind"`
	Name string             `json:"name"`
	// Address is the bound resource's Terraform address (e.g.
	// "module.db.aws_db_instance.main"). Set only for a BYO-IaC target; "" for first-class.
	Address string `json:"address,omitempty"`
	// OutputKeys maps a facet to the customer module's tofu OUTPUT NAME that carries it
	// (chosen at bind time from IacScanReport.outputs). Set only for a BYO-IaC target; nil for
	// first-class. An absent/empty key for a facet means "no declared output" — the facet is
	// resolved fail-closed (reported unsatisfiable, never guessed). See manifests.resolveBindings.
	OutputKeys *ServiceBindingOutputKeys `json:"output_keys,omitempty"`
}

// ServiceBindingOutputKeys names the customer module's tofu outputs a BYO-IaC binding
// resolves its facets against. Every field optional — an absent key makes that facet
// unsatisfiable (fail-closed), never guessed.
type ServiceBindingOutputKeys struct {
	// Endpoint is the output holding the resource's connection endpoint/host.
	Endpoint string `json:"endpoint,omitempty"`
	// Port is the output holding the resource's port; when empty the kind's conventional
	// defaultPort is used (matching the first-class path).
	Port string `json:"port,omitempty"`
	// CredentialSecret is the output holding the name/ARN of the cloud secret-store secret
	// that carries the resource's master credentials — the ExternalSecret RemoteKey. Empty
	// means no keyless credential path (the module exported no such secret): credential
	// facets are then unsatisfiable, and no secretKeyRef is emitted.
	CredentialSecret string `json:"credential_secret,omitempty"`
}

// ServiceBindingInjection maps one workload env var to one facet of the bound resource.
type ServiceBindingInjection struct {
	Env  string              `json:"env"`
	From ServiceBindingFacet `json:"from"`
}

// ServicePort is a container port the workload exposes.
type ServicePort struct {
	Name          string `json:"name,omitempty"`
	ContainerPort int    `json:"container_port"`
	Protocol      string `json:"protocol,omitempty"`
}

// ServiceResourceQuantities are Kubernetes quantity strings (e.g. "100m" / "128Mi").
type ServiceResourceQuantities struct {
	CPU    string `json:"cpu"`
	Memory string `json:"memory"`
}

// ServiceResources holds the workload's compute requests + limits.
type ServiceResources struct {
	Requests ServiceResourceQuantities `json:"requests"`
	Limits   ServiceResourceQuantities `json:"limits"`
}

// ServiceProbe is a readiness/liveness probe.
type ServiceProbe struct {
	Type string `json:"type"` // "http" | "tcp"
	Path string `json:"path,omitempty"`
	Port int    `json:"port"`
	// The timing knobs (#10680) are read only on the split ReadinessProbe/LivenessProbe; nil means the
	// Kubernetes default. The console's single legacy `probe` never carries them.
	InitialDelaySeconds *int `json:"initial_delay_seconds,omitempty"`
	PeriodSeconds       *int `json:"period_seconds,omitempty"`
	FailureThreshold    *int `json:"failure_threshold,omitempty"`
}

// ServiceDisruptionBudget is a deployment's PodDisruptionBudget, as the most pods that may be down
// at once during a voluntary disruption (a node drain, an upgrade). 0 is refused: it blocks every
// drain, so a cluster upgrade would wait for ever.
type ServiceDisruptionBudget struct {
	MaxUnavailable int `json:"max_unavailable"`
}

// ServiceAutoscale is a deployment's HorizontalPodAutoscaler on CPU.
type ServiceAutoscale struct {
	MinReplicas      int `json:"min_replicas"`
	MaxReplicas      int `json:"max_replicas"`
	CPUTargetPercent int `json:"cpu_target_percent"`
}

// ServiceSecretEnvVar is a secret environment variable: its name in the pod, and the reference to
// the value in the cloud's secret store. Ref is written by the console's write-only secret action
// (#10684) when a person or the CLI (from stdin) sets the value; it names where the value is, never
// what it is. There is deliberately no Value field.
type ServiceSecretEnvVar struct {
	Name string `json:"name"`
	Ref  string `json:"ref"`
}

// ── The design contract table (#10680) ───────────────────────────────────────────────────────────
//
// DesignContractFields is the Go half of the wave-1 design contract; the TypeScript half is
// DESIGN_CONTRACT_FIELDS in apps/console/lib/validations/design-contract.ts. Both write the same
// fixture, apps/console/tests/fixtures/design-contract/contract.json: TestDesignContractFixture
// generates it from this table plus the struct fields tagged `contract:"design"`, and the console's
// design-contract test generates it from the TS table plus the zod schema. A field on one side only,
// or a different wire type, nested shape, default, gate or availability, fails one of the two.

// DesignContractClouds are the clouds every contract field states its availability on: the
// provisionable clouds, in the catalog's order (PROVISIONABLE_CLOUDS in @repo/cloud-catalog).
var DesignContractClouds = []CloudProvider{
	CloudProviderAws, CloudProviderGcp, CloudProviderAzure, CloudProviderAlibaba, CloudProviderHetzner,
}

// DesignContractField is one field of the contract.
type DesignContractField struct {
	// Kind is the design kind that carries the field: "service" or "cluster".
	Kind string `json:"kind"`
	// Key is the field's JSON key on the design and on the config snapshot.
	Key string `json:"key"`
	// Label is what a person reads; the gate's refusal names it.
	Label string `json:"label"`
	// Default is the value a NEW design gets when it says nothing (nil: absent, and the field's
	// doc says what absent means).
	Default any `json:"default"`
	// Offered is the gate: false until the lane that renders the field lands. An un-offered field
	// is hidden by the console and a design that sets it is refused.
	Offered bool `json:"offered"`
	// Owner is the issue that builds the field.
	Owner int `json:"owner"`
	// Unavailable maps each cloud that CANNOT honour the field to the sentence the console shows.
	// A cloud absent from the map honours it.
	Unavailable map[CloudProvider]string `json:"unavailable"`
}

// DesignContractBindingTarget is a binding-target kind the contract adds.
type DesignContractBindingTarget struct {
	Kind        ServiceBindingKind       `json:"kind"`
	Facets      []ServiceBindingFacet    `json:"facets"`
	Offered     bool                     `json:"offered"`
	Owner       int                      `json:"owner"`
	Unavailable map[CloudProvider]string `json:"unavailable"`
}

// The reasons both languages show, word for word.
const (
	// ControlPlaneQuorumReason refuses control_plane_nodes = 2.
	ControlPlaneQuorumReason = "Choose 1 or 3 control-plane nodes. etcd needs a majority of nodes to agree, so 2 nodes survive no failure that 1 node does not — and add a second node that can fail."
	// HostnameRequiresPublicReason refuses a hostname on a private service.
	HostnameRequiresPublicReason = "A hostname applies only to a public service. Make the service public, or clear the hostname."
	// DisruptionBudgetZeroReason refuses max_unavailable = 0.
	DisruptionBudgetZeroReason = "Allow at least 1 pod to be unavailable. A budget of 0 blocks every node drain, so a cluster upgrade would never finish."

	// The workload rules (#10681): the console's refineServiceContract and field schemas say these,
	// and cloud.ValidateConfig says them at the deploy.

	// ScheduleRequiredReason refuses a cron job with no schedule.
	ScheduleRequiredReason = "A cron job needs a schedule"
	// ScheduleOnlyCronJobReason refuses a schedule on anything but a cron job.
	ScheduleOnlyCronJobReason = "A schedule applies only to a cron job"
	// ScheduleFormatReason refuses a schedule that is not five cron fields or a macro.
	ScheduleFormatReason = "Use five cron fields (e.g. */5 * * * *) or @hourly, @daily, @weekly, @monthly"
	// RetriesOnlyJobsReason refuses retries on a deployment.
	RetriesOnlyJobsReason = "Retries apply only to a job or a cron job"
	// KeepsRunningOnlyReason refuses a probe, a disruption budget or an autoscaler on a job or cron job.
	KeepsRunningOnlyReason = "This applies only to a service that keeps running, not to a job"
	// AutoscaleRangeReason refuses an autoscaler whose maximum is below its minimum.
	AutoscaleRangeReason = "Maximum pods must be at least minimum pods"
	// ProbeHTTPPathReason refuses an HTTP check without a URL path.
	ProbeHTTPPathReason = "An HTTP check needs a path starting with /"
	// PortDuplicateReason refuses the same port number and protocol twice.
	PortDuplicateReason = "This port is listed twice. List each port and protocol once."
	// PortNameDuplicateReason refuses two ports with one name.
	PortNameDuplicateReason = "Two ports have this name. Give each port its own name."
	// PortEightyFirstReason refuses port 80 anywhere but first.
	PortEightyFirstReason = "Port 80 can only be the first port: the service already answers on port 80 for its first port."
)

// Defaults a lane applies when the design says nothing.
const (
	// DefaultServiceRetries is Kubernetes' own Job backoffLimit.
	DefaultServiceRetries = 6
	// DefaultServiceMaxUnavailable is the disruption budget a deployment gets when it names none.
	DefaultServiceMaxUnavailable = 1
)

// DefaultControlPlaneNodes is the control-plane size a cluster gets when the design says nothing
// (BETA-SPEC GP-D1-12): 3 for a production environment on Hetzner, 1 for every other Hetzner
// environment, and 0 — not applicable — on a cloud that runs its own control plane.
func DefaultControlPlaneNodes(cloud CloudProvider, stage EnvironmentStage) int {
	if cloud != CloudProviderHetzner {
		return 0
	}
	if stage == EnvironmentStageProduction {
		return 3
	}
	return 1
}

// Unavailability sentences shared by several fields.
const (
	publicHostnameUnbuilt = "Public hostnames are built for AWS, Azure and Hetzner. On this cloud a service stays private."
	secretEnvUnbuilt      = "Secret environment variables need a secret store Alethia writes to, read by each service with its own identity. That is built for AWS Secrets Manager and Azure Key Vault, not for this cloud yet."
	// secretEnvHetzner is why Hetzner is not offered (#10684): the in-cluster Vault is reachable only
	// inside the cluster, keeps no writer after its bootstrap, and lets External Secrets read the whole
	// mount with one token, so it can neither take a value from the console keylessly nor limit a
	// service to its own variables.
	secretEnvHetzner = "Secret environment variables need a secret store each service reads with its own identity. On Hetzner the in-cluster Vault has no per-service access and no keyless way to write a value, so this is not built there yet."
)

// DesignContractFields is the contract's field table, in the order the TS table lists it.
var DesignContractFields = []DesignContractField{
	{Kind: "service", Key: "ports", Label: "Ports", Default: []any{}, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "schedule", Label: "Schedule", Default: nil, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "retries", Label: "Retries", Default: DefaultServiceRetries, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "readiness_probe", Label: "Ready when", Default: nil, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "liveness_probe", Label: "Restart when", Default: nil, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "disruption_budget", Label: "Disruption budget", Default: map[string]any{"max_unavailable": DefaultServiceMaxUnavailable}, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "autoscale", Label: "Autoscaling", Default: nil, Offered: true, Owner: 10681, Unavailable: map[CloudProvider]string{}},
	{Kind: "service", Key: "public", Label: "Reachable from the internet", Default: false, Offered: true, Owner: 10685, Unavailable: map[CloudProvider]string{
		CloudProviderGcp: publicHostnameUnbuilt, CloudProviderAlibaba: publicHostnameUnbuilt,
	}},
	{Kind: "service", Key: "hostname", Label: "Hostname", Default: nil, Offered: true, Owner: 10685, Unavailable: map[CloudProvider]string{
		CloudProviderGcp: publicHostnameUnbuilt, CloudProviderAlibaba: publicHostnameUnbuilt,
	}},
	{Kind: "service", Key: "secret_env", Label: "Secret environment variables", Default: []any{}, Offered: false, Owner: 10684, Unavailable: map[CloudProvider]string{
		CloudProviderGcp: secretEnvUnbuilt, CloudProviderAlibaba: secretEnvUnbuilt, CloudProviderHetzner: secretEnvHetzner,
	}},
	{Kind: "cluster", Key: "control_plane_nodes", Label: "Control-plane nodes", Default: nil, Offered: false, Owner: 10725, Unavailable: map[CloudProvider]string{
		CloudProviderAws:     "EKS runs the Kubernetes control plane for you across three availability zones. There is no node count to choose.",
		CloudProviderAzure:   "AKS runs the Kubernetes control plane for you. Its availability is set by the AKS tier, not by a node count.",
		CloudProviderGcp:     "GKE runs the Kubernetes control plane for you. A regional cluster replicates it; there is no node count to choose.",
		CloudProviderAlibaba: "ACK runs the Kubernetes control plane for you. There is no node count to choose.",
	}},
}

// DesignContractBindingTargets are the binding-target kinds the contract adds to the four the
// service_binding_kind enum holds. "bucket" is a literal, not a generated constant: the enum value
// (and its migration) arrive with the lane that builds it, and gen:go-enums then emits
// ServiceBindingKindBucket with the same value.
var DesignContractBindingTargets = []DesignContractBindingTarget{
	{Kind: ServiceBindingKind("bucket"), Facets: []ServiceBindingFacet{ServiceBindingFacetEndpoint}, Offered: false, Owner: 10683, Unavailable: map[CloudProvider]string{
		CloudProviderGcp:     "Binding a bucket is built for AWS and Azure, not for GCP yet.",
		CloudProviderAlibaba: "Binding a bucket is built for AWS and Azure, not for Alibaba Cloud yet.",
		// The renderer's sentence (manifests.bucketBindingUnavailable), word for word (#10824).
		CloudProviderHetzner: "Binding a bucket on Hetzner needs an Object Storage key limited to that bucket. Hetzner can limit a key to one bucket with a bucket policy, but a key can only be created by hand in the Hetzner Console, so Alethia cannot create one per service. Remove the binding to deploy now; Alethia never hands a service the project's own storage key",
	}},
}

// DesignFieldUnavailableReason says why `cloud` cannot honour the contract field kind/key, or ""
// when it can (or when no such field exists).
func DesignFieldUnavailableReason(kind, key string, cloud CloudProvider) string {
	for _, f := range DesignContractFields {
		if f.Kind == kind && f.Key == key {
			return f.Unavailable[cloud]
		}
	}
	return ""
}
