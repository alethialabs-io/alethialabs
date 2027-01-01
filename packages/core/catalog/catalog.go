// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package catalog is the single, cloud-indifferent source of truth that maps an
// abstract service spec (engine family, capability sizing, canonical region) to
// concrete per-provider values. The same JSON document is embedded here for the Go
// resolver and code-generated into TypeScript for the console UI, so the two never
// drift. Resolution (abstract -> concrete) happens at provision time inside each
// provider's ProviderTfvars via these helpers.
package catalog

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"slices"
	"strings"
	"sync"
)

//go:embed catalog.json
var catalogJSON []byte

// Catalog is the parsed catalog document.
type Catalog struct {
	Version   int                         `json:"version"`
	Providers []ProviderMeta              `json:"providers"`
	Regions   []Region                    `json:"regions"`
	Compute   map[string]ComputeProvider  `json:"compute"`
	Database  map[string]DatabaseProvider `json:"database"`
	Cache     map[string]CacheProvider    `json:"cache"`
	// ControlPlane prices each cloud's managed control plane, one entry per catalog provider (#5371).
	ControlPlane map[string]ControlPlanePricing `json:"control_plane"`
	// ServiceRates prices what each cloud's template deploys for a NAT gateway, a database and a
	// cache, one entry per catalog provider.
	ServiceRates map[string]ServiceRates `json:"service_rates"`
	// Live is the console's "live" block. Go reads one thing from it: which clouds can be connected
	// and whether each is offered. Every other key of that block is TypeScript-only and is not parsed.
	Live Live `json:"live"`
}

// Availability says whether the product offers a cloud. It is set per cloud in catalog.json and is
// the one field every offer list derives from.
type Availability string

const (
	// AvailabilityAvailable is a cloud that is offered and accepted everywhere.
	AvailabilityAvailable Availability = "available"
	// AvailabilityHidden is a cloud whose code is kept but which is not offered and not accepted
	// for anything new, unless the operator re-enables it (see HiddenCloudsEnv).
	AvailabilityHidden Availability = "hidden"
)

// HiddenCloudsEnv names the setting that re-enables hidden clouds: a comma-separated list of cloud
// slugs. It can only widen the offered set. A cloud enabled this way is not covered by the
// release's support or proofs. This package is the only Go reader of the variable.
const HiddenCloudsEnv = "ALETHIA_ENABLE_HIDDEN_CLOUDS"

// Live is the part of the catalog's "live" block that Go reads.
type Live struct {
	Providers ConnectableProviders `json:"providers"`
}

// ConnectableProvider is one cloud an account can be connected for, with its availability.
type ConnectableProvider struct {
	Slug         string       `json:"slug"`
	ShortName    string       `json:"shortName"`
	Availability Availability `json:"availability"`
}

// ConnectableProviders is every connectable cloud in the order catalog.json lists them. The source
// is a JSON object keyed by slug; it is decoded into a slice so the order survives, because the
// TypeScript mirror keeps the same order and the two must list clouds identically.
type ConnectableProviders []ConnectableProvider

// UnmarshalJSON decodes the slug-keyed object in document order.
func (p *ConnectableProviders) UnmarshalJSON(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if tok, err := dec.Token(); err != nil {
		return err
	} else if tok != json.Delim('{') {
		return fmt.Errorf("catalog: live.providers must be an object, got %v", tok)
	}
	var out ConnectableProviders
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return err
		}
		key, ok := keyTok.(string)
		if !ok {
			return fmt.Errorf("catalog: live.providers has a non-string key %v", keyTok)
		}
		var entry ConnectableProvider
		if err := dec.Decode(&entry); err != nil {
			return fmt.Errorf("catalog: live.providers.%s: %w", key, err)
		}
		if entry.Slug != key {
			return fmt.Errorf("catalog: live.providers.%s carries slug %q", key, entry.Slug)
		}
		out = append(out, entry)
	}
	*p = out
	return nil
}

// ProviderMeta carries display + service-naming metadata for one cloud.
type ProviderMeta struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
	// Availability is whether the product offers this cloud. Ask Offered rather than comparing
	// this field: Offered also applies the operator override.
	Availability    Availability `json:"availability"`
	ClusterService  string       `json:"cluster_service"`
	NetworkName     string       `json:"network_name"`
	DNSService      string       `json:"dns_service"`
	DatabaseService string       `json:"database_service"`
	CacheService    string       `json:"cache_service"`
	NosqlService    string       `json:"nosql_service"`
	QueueService    string       `json:"queue_service"`
	TopicService    string       `json:"topic_service"`
	StorageService  string       `json:"storage_service"`
	RegistryService string       `json:"registry_service"`
	SecretsService  string       `json:"secrets_service"`
}

// Region is a canonical (cloud-indifferent) region with its concrete per-provider code.
type Region struct {
	ID    string            `json:"id"`
	Label string            `json:"label"`
	Group string            `json:"group"`
	Codes map[string]string `json:"codes"`
}

// ComputeProvider is the per-provider compute inventory (cluster node instances).
type ComputeProvider struct {
	DefaultInstance   string     `json:"default_instance"`
	DefaultK8sVersion string     `json:"default_k8s_version"`
	K8sVersions       []string   `json:"k8s_versions"`
	AutoscalerKey     string     `json:"autoscaler_key"`
	Instances         []Instance `json:"instances"`
}

// Instance is one concrete machine type with its capability metadata.
type Instance struct {
	Value    string  `json:"value"`
	Label    string  `json:"label"`
	VCPU     float64 `json:"vcpu"`
	MemoryGB float64 `json:"memory_gb"`
	Family   string  `json:"family"`
	Cost     string  `json:"cost"`
}

// DatabaseProvider is the per-provider managed-database inventory.
type DatabaseProvider struct {
	Capacity Capacity   `json:"capacity"`
	Engines  []DBEngine `json:"engines"`
}

// DBEngine maps an abstract engine family to a concrete provider engine + the versions it offers.
//
// Versions is the OFFLINE baseline the picker falls back to when an account's capabilities haven't
// synced, newest-first, and DefaultVersion is always a member of it. Every entry is substitutable
// for DefaultVersion in the provider's own tofu variable — same value space, same grain — because
// that is where these strings end up (resolveDBEngine → ProviderTfvars → engine_version). The grain
// therefore differs per provider by necessity: AWS/GCP/Azure take a bare major ("16"), Alibaba takes
// "<major>.0", and Azure MySQL takes the azurerm-accepted "8.0.21".
//
// It is GUIDANCE, never a gate: resolveDBEngine does not reject an unlisted version. A customer
// whose account offers something this static list hasn't caught up with must still be able to
// provision it (the #918 fail-open principle) — a stale catalog must never become a hard failure.
type DBEngine struct {
	Family         string   `json:"family"`
	Value          string   `json:"value"`
	Label          string   `json:"label"`
	DefaultVersion string   `json:"default_version"`
	Versions       []string `json:"versions"`
}

// Capacity describes the provider's scaling-unit model.
type Capacity struct {
	Unit       string  `json:"unit"`
	Min        float64 `json:"min"`
	Max        float64 `json:"max"`
	Step       float64 `json:"step"`
	DefaultMin float64 `json:"default_min"`
	DefaultMax float64 `json:"default_max"`
}

// CacheProvider is the per-provider in-memory-cache inventory.
type CacheProvider struct {
	DefaultTier string `json:"default_tier"`
	// Engines this cloud can actually back. The database side has carried a per-provider engine list
	// from the start (`DatabaseProvider.Engines`); the cache side did not — so "which cache engines
	// does this cloud offer" lived hardcoded in two OTHER places instead, the canvas floor and the
	// cross-cloud converter, neither aware of the other. Making it catalog data is what lets both
	// derive it, and what turns "Azure has no Valkey" from a comment into something enforceable.
	Engines []CacheEngineOption `json:"engines"`
	Tiers   []CacheTier         `json:"tiers"`
}

// CacheEngineOption is one cache engine a provider offers.
type CacheEngineOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// CacheTier is one concrete cache SKU with its memory size.
type CacheTier struct {
	Value    string  `json:"value"`
	Label    string  `json:"label"`
	MemoryGB float64 `json:"memory_gb"`
	Cost     string  `json:"cost"`
}

// ControlPlanePricing is what one cloud charges for a cluster's control plane, per tier (#5371).
//
// It is read by the console's cost estimate, not by the resolver: nothing here decides what is
// provisioned. DefaultTier names the tier the provisioning template deploys. A tier whose
// HourlyUSD is nil has no fee, and the estimate shows no line for it rather than a zero.
// SelfHostedServers is the number of ordinary servers that run a single-node control plane on a
// cloud without a managed one (Hetzner/Talos); those are billed as servers, not as a fee. A design
// that runs more control-plane nodes (Hetzner's three-node control plane, #10725) is priced at its
// own count, plus APILoadBalancer when the cloud puts one in front of the API.
type ControlPlanePricing struct {
	DefaultTier       string               `json:"default_tier"`
	SelfHostedServers int                  `json:"self_hosted_servers"`
	APILoadBalancer   *APILoadBalancerRate `json:"api_load_balancer,omitempty"`
	Tiers             []ControlPlaneTier   `json:"tiers"`
}

// APILoadBalancerRate is the monthly price of the load balancer a multi-node self-hosted control
// plane puts in front of the Kubernetes API, with the page it was read from and the date.
type APILoadBalancerRate struct {
	Label      string  `json:"label"`
	MonthlyUSD float64 `json:"monthly_usd"`
	Note       string  `json:"note,omitempty"`
	Source     string  `json:"source"`
	AsOf       string  `json:"as_of"`
}

// ServiceRates is what one cloud charges for the managed parts the console's estimate prices
// besides the cluster. Region is the provider's default region, where the rates were read. Like
// ControlPlanePricing it is read by the estimate only: nothing here decides what is provisioned.
type ServiceRates struct {
	Region   string      `json:"region"`
	NAT      ServiceRate `json:"nat"`
	Database ServiceRate `json:"database"`
	Cache    ServiceRate `json:"cache"`
	// LoadBalancer is the one balancer in front of every public service of an environment (#10685):
	// AWS's shared Application Load Balancer, or the LoadBalancer Service the platform Traefik asks
	// for on Azure without an Application Gateway and on Hetzner.
	LoadBalancer ServiceRate `json:"load_balancer"`
	// ApplicationGateway is Azure's Application Gateway v2, billed for as long as it exists whether
	// or not any service is public; RateNone on every other cloud.
	ApplicationGateway ServiceRate `json:"application_gateway"`
}

// The models a ServiceRate can have. Each one names which of the rate's fields apply.
const (
	// RateGateway is a NAT gateway: a gateway, an address and a per-node hourly fee.
	RateGateway = "gateway"
	// RateNone is a part the template does not create, so it has no line.
	RateNone = "none"
	// RateCapacity is billed per capacity unit and hour (Aurora Serverless v2).
	RateCapacity = "capacity"
	// RateInstance is billed per instance SKU and hour, plus provisioned storage.
	RateInstance = "instance"
	// RateMemory is billed per GiB and hour, at a rate that depends on the size.
	RateMemory = "memory"
	// RateVolume runs on the cluster's own servers, so only its volume is billed.
	RateVolume = "volume"
	// RateLoadBalancer is a load balancer: an hourly fee, the capacity units billed at least, and
	// the public addresses it holds.
	RateLoadBalancer = "load_balancer"
	// RateNotEstimated is a part whose price could not be read from the provider's public pages.
	// The estimate says so and gives no figure.
	RateNotEstimated = "not_estimated"
)

// ServiceRate is one rate with the page it was read from and the date it was read. Model decides
// which fields are set; gen-catalog.mjs emits one TypeScript type per model.
type ServiceRate struct {
	Model string `json:"model"`
	Label string `json:"label"`
	// Engines the rate covers; empty covers every engine.
	Engines []string `json:"engines,omitempty"`

	// gateway
	Count               string  `json:"count,omitempty"`
	AddressHourlyUSD    float64 `json:"address_hourly_usd,omitempty"`
	NodeHourlyUSD       float64 `json:"node_hourly_usd,omitempty"`
	NodeFeeMaxHourlyUSD float64 `json:"node_fee_max_hourly_usd,omitempty"`
	// gateway, capacity, load_balancer
	HourlyUSD float64 `json:"hourly_usd,omitempty"`
	// capacity: the instance class the rate covers.
	InstanceClass string `json:"instance_class,omitempty"`

	// instance
	DefaultSKU        string    `json:"default_sku,omitempty"`
	SKUs              []SKURate `json:"skus,omitempty"`
	Nodes             int       `json:"nodes,omitempty"`
	SingleNodeOnly    bool      `json:"single_node_only,omitempty"`
	StorageGB         float64   `json:"storage_gb,omitempty"`
	StorageGBMonthUSD float64   `json:"storage_gb_month_usd,omitempty"`

	// load_balancer: the capacity units billed at least, the public addresses billed beside the
	// balancer (AddressHourlyUSD each), and the monthly cap of the hourly fee where one exists.
	CapacityUnits         float64 `json:"capacity_units,omitempty"`
	CapacityUnitHourlyUSD float64 `json:"capacity_unit_hourly_usd,omitempty"`
	Addresses             int     `json:"addresses,omitempty"`
	MonthlyCapUSD         float64 `json:"monthly_cap_usd,omitempty"`

	// memory, volume
	DefaultGB  float64      `json:"default_gb,omitempty"`
	Tiers      []MemoryTier `json:"tiers,omitempty"`
	MinGB      float64      `json:"min_gb,omitempty"`
	GBMonthUSD float64      `json:"gb_month_usd,omitempty"`

	Note   string `json:"note,omitempty"`
	Source string `json:"source"`
	AsOf   string `json:"as_of"`
}

// SKURate is the hourly rate of one instance SKU.
type SKURate struct {
	SKU       string  `json:"sku"`
	HourlyUSD float64 `json:"hourly_usd"`
}

// MemoryTier is the rate per GiB and hour up to MaxGB (nil: no upper bound), without and with a
// replica.
type MemoryTier struct {
	MaxGB       *float64 `json:"max_gb"`
	HourlyUSD   float64  `json:"hourly_usd"`
	HAHourlyUSD float64  `json:"ha_hourly_usd"`
}

// ControlPlaneTier is one control-plane tier with its hourly fee, the page it was read from and
// the date it was read.
type ControlPlaneTier struct {
	Tier      string   `json:"tier"`
	Label     string   `json:"label"`
	HourlyUSD *float64 `json:"hourly_usd"`
	Note      string   `json:"note,omitempty"`
	Source    string   `json:"source"`
	AsOf      string   `json:"as_of"`
}

var (
	loaded  *Catalog
	loadErr error
	once    sync.Once
)

// Load parses and memoizes the embedded catalog.
func Load() (*Catalog, error) {
	once.Do(func() {
		var c Catalog
		if err := json.Unmarshal(catalogJSON, &c); err != nil {
			loadErr = fmt.Errorf("catalog: parse embedded catalog.json: %w", err)
			return
		}
		loaded = &c
	})
	return loaded, loadErr
}

// MustLoad returns the catalog or panics — the JSON is embedded and validated by a
// test, so a parse failure is a build-time defect, not a runtime condition.
func MustLoad() *Catalog {
	c, err := Load()
	if err != nil {
		panic(err)
	}
	return c
}

// Provider returns the metadata for a provider slug.
func (c *Catalog) Provider(slug string) (ProviderMeta, bool) {
	for _, p := range c.Providers {
		if p.Slug == slug {
			return p, true
		}
	}
	return ProviderMeta{}, false
}

// Availability returns the catalog's availability for a connectable cloud, before any override.
// The second result is false for a slug the catalog does not list.
func (c *Catalog) Availability(slug string) (Availability, bool) {
	for _, p := range c.Live.Providers {
		if p.Slug == slug {
			return p.Availability, true
		}
	}
	return "", false
}

// Offered reports whether a cloud is offered: the catalog marks it available, or it is hidden and
// the operator re-enabled it through HiddenCloudsEnv. A slug the catalog does not list, and a
// cloud whose availability is missing or unrecognised, is not offered.
func (c *Catalog) Offered(slug string) bool {
	availability, ok := c.Availability(slug)
	if !ok {
		return false
	}
	switch availability {
	case AvailabilityAvailable:
		return true
	case AvailabilityHidden:
		enabled, _ := c.parseHiddenCloudOverride(os.Getenv(HiddenCloudsEnv))
		return slices.Contains(enabled, slug)
	default:
		return false
	}
}

// OfferedProviders returns the slug of every offered cloud, in catalog order. It includes clouds
// that can be connected but not provisioned; intersect with Providers for the provisionable ones.
func (c *Catalog) OfferedProviders() []string {
	var out []string
	for _, p := range c.Live.Providers {
		if c.Offered(p.Slug) {
			out = append(out, p.Slug)
		}
	}
	return out
}

// HiddenCloudOverride returns the clouds named by HiddenCloudsEnv, and an error when the setting
// names a slug the catalog does not list. Offered never fails on a bad setting, since an unknown
// slug cannot enable anything; a process that wants a bad setting to stop it at startup calls this
// and exits on the error.
func (c *Catalog) HiddenCloudOverride() ([]string, error) {
	return c.parseHiddenCloudOverride(os.Getenv(HiddenCloudsEnv))
}

// parseHiddenCloudOverride splits a comma-separated override into the catalog clouds it names.
// Blank items are skipped and repeats collapse. The known clouds are returned even when the error
// is non-nil; the error lists every item that is not a catalog cloud.
func (c *Catalog) parseHiddenCloudOverride(raw string) ([]string, error) {
	var known, unknown []string
	for _, item := range strings.Split(raw, ",") {
		slug := strings.TrimSpace(item)
		if slug == "" {
			continue
		}
		if _, ok := c.Availability(slug); !ok {
			if !slices.Contains(unknown, slug) {
				unknown = append(unknown, slug)
			}
			continue
		}
		if !slices.Contains(known, slug) {
			known = append(known, slug)
		}
	}
	if len(unknown) > 0 {
		return known, fmt.Errorf("catalog: %s names %s, which the catalog does not list", HiddenCloudsEnv, strings.Join(unknown, ", "))
	}
	return known, nil
}

// Region resolves a canonical region id to a provider-specific region code.
func (c *Catalog) Region(canonicalID, provider string) (string, bool) {
	for _, r := range c.Regions {
		if r.ID == canonicalID {
			code, ok := r.Codes[provider]
			return code, ok
		}
	}
	return "", false
}

// DefaultK8sVersion returns the catalog's default Kubernetes minor for a provider's
// managed cluster (e.g. "1.35"). Returns false only for a provider the catalog has no default
// for — an unknown/unlisted provider — in which case the caller falls back to its own passthrough.
// All five managed clouds, including Hetzner, currently pin a default in catalog.json.
func (c *Catalog) DefaultK8sVersion(provider string) (string, bool) {
	if cp, ok := c.Compute[provider]; ok && cp.DefaultK8sVersion != "" {
		return cp.DefaultK8sVersion, true
	}
	return "", false
}

// InstanceOwners returns the providers whose compute inventory lists the machine type `value`,
// in catalog order. Empty means the catalog has never heard of it — which is NOT the same as
// "invalid": the inventory is a short curated list, and real projects pin types outside it
// (the live capability sync offers every type the account can launch). Callers use a non-empty
// answer that excludes their own provider as proof the SKU belongs to a different cloud.
func (c *Catalog) InstanceOwners(value string) []string {
	var owners []string
	for _, p := range c.Providers {
		for _, in := range c.Compute[p.Slug].Instances {
			if in.Value == value {
				owners = append(owners, p.Slug)
				break
			}
		}
	}
	return owners
}

// NearestInstance picks the provider machine type closest to the requested
// capability. It prefers the requested family (general/compute/memory/gpu) when that
// family has any members, then minimizes capability distance (memory weighted with
// vCPU). Returns false only when the provider has no compute inventory at all.
func (c *Catalog) NearestInstance(provider string, vcpu, memoryGB float64, family string) (Instance, bool) {
	cp, ok := c.Compute[provider]
	if !ok || len(cp.Instances) == 0 {
		return Instance{}, false
	}
	candidates := cp.Instances
	if family != "" {
		var sameFamily []Instance
		for _, in := range cp.Instances {
			if in.Family == family {
				sameFamily = append(sameFamily, in)
			}
		}
		if len(sameFamily) > 0 {
			candidates = sameFamily
		}
	}
	best := candidates[0]
	bestDist := capabilityDistance(best, vcpu, memoryGB)
	for _, in := range candidates[1:] {
		if d := capabilityDistance(in, vcpu, memoryGB); d < bestDist {
			best, bestDist = in, d
		}
	}
	return best, true
}

// capabilityDistance is a simple weighted L2 over (vCPU, memoryGB). Memory and vCPU
// are weighted comparably; ties resolve to the first (cheapest, since lists are
// authored cheapest-first).
func capabilityDistance(in Instance, vcpu, memoryGB float64) float64 {
	dv := in.VCPU - vcpu
	dm := in.MemoryGB - memoryGB
	return math.Sqrt(dv*dv + dm*dm)
}

// DBEngine resolves an abstract engine family (postgres/mysql) to the provider engine.
func (c *Catalog) DBEngine(provider, family string) (DBEngine, bool) {
	dp, ok := c.Database[provider]
	if !ok {
		return DBEngine{}, false
	}
	for _, e := range dp.Engines {
		if e.Family == family {
			return e, true
		}
	}
	return DBEngine{}, false
}

// NearestCacheTier picks the provider cache SKU whose memory is closest to (and, when
// possible, at least) the requested size. It prefers the SMALLEST tier that meets or exceeds
// memoryGB (never silently under-provisioning), and only when no tier is large enough falls back
// to the largest available. Returns false when the provider has no cache inventory.
func (c *Catalog) NearestCacheTier(provider string, memoryGB float64) (CacheTier, bool) {
	cp, ok := c.Cache[provider]
	if !ok || len(cp.Tiers) == 0 {
		return CacheTier{}, false
	}
	var atLeast, largest *CacheTier
	for i := range cp.Tiers {
		t := &cp.Tiers[i]
		if largest == nil || t.MemoryGB > largest.MemoryGB {
			largest = t
		}
		if t.MemoryGB >= memoryGB && (atLeast == nil || t.MemoryGB < atLeast.MemoryGB) {
			atLeast = t
		}
	}
	if atLeast != nil {
		return *atLeast, true
	}
	return *largest, true
}
