// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package readback reads the Kubernetes version a cluster RUNS back from the cloud that runs it
// (#10669, DD-U7). The console used to show the version the design asked for; on GKE (release
// channel, auto-upgrade), AKS (patch channel) and EKS (a STANDARD-support cluster is upgraded by AWS
// at the end of standard support) the cloud moves the version itself, so the asked-for version and
// the running one part. This package answers, per cloud:
//
//   - the running control-plane version,
//   - the node pools whose version differs from it,
//   - the end of support for that version on that cloud, with where that date came from,
//   - and the drift between the version that was applied and the one running.
//
// WHERE EACH ANSWER COMES FROM — read-only calls only, through the job's existing keyless credentials:
//
//	aws      eks:DescribeCluster, eks:ListNodegroups, eks:DescribeNodegroup, eks:DescribeClusterVersions
//	         (support end: DescribeClusterVersions' endOfStandardSupportDate / endOfExtendedSupportDate)
//	azure    ARM GET Microsoft.ContainerService/managedClusters/{name} (managedClusters/read)
//	         (support end: AKS exposes no date in any API — a dated table, aksSupportTable)
//	gcp      GKE projects.locations.clusters.get and clusters:fetchClusterUpgradeInfo (container.clusters.get)
//	         (support end: fetchClusterUpgradeInfo's endOfStandardSupportTimestamp / endOfExtendedSupportTimestamp)
//	hetzner  the cluster's own Kubernetes API through the Talos-minted kubeconfig: GET /version and
//	         list nodes (kubelet version, and the Talos version from the node's osImage)
//	         (support end: nobody sells support for a self-run cluster — the upstream Kubernetes
//	         end-of-life date, a dated table, upstreamSupportTable)
//
// HONEST UNKNOWN. Read never returns an error and never guesses: a cluster it could not read is a
// Result with State "not_read" and the reason. A support date it does not know is absent with a
// reason, never invented. The caller must not fall back to the designed version — that fallback is
// exactly the defect this package exists to remove.
//
// NO SECRETS. Tokens are passed in by the caller (the runner mints them keylessly), sent only as a
// bearer header, and never appear in a Result or an error. A Result is safe to store and to show.
package readback

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/eks"
)

// State says whether the version was read.
type State string

const (
	// StateRead means the cloud (or the cluster's own API) answered and ControlPlane is what runs.
	StateRead State = "read"
	// StateNotRead means it could not be read this time; Error says why. Never shown as a version.
	StateNotRead State = "not_read"
)

// DriftStatus compares the version that was applied with the version that runs.
type DriftStatus string

const (
	// DriftNone: the running version is the applied one (at the precision both carry).
	DriftNone DriftStatus = "none"
	// DriftAhead: the cluster runs a NEWER version than was applied — the cloud moved it itself.
	DriftAhead DriftStatus = "ahead"
	// DriftBehind: the cluster runs an OLDER version than was applied.
	DriftBehind DriftStatus = "behind"
	// DriftUnpinned: nothing was applied to compare with (no designed version and no catalog default).
	DriftUnpinned DriftStatus = "unpinned"
	// DriftUnknown: a version could not be parsed, so no comparison is claimed.
	DriftUnknown DriftStatus = "unknown"
)

// SupportSource says where a support end date came from.
type SupportSource string

const (
	// SupportFromProviderAPI: the cloud's own API returned the date at read time.
	SupportFromProviderAPI SupportSource = "provider_api"
	// SupportFromDatedTable: no API exists; the date is from a table in this package, copied from
	// SourceURL on AsOf. A reader must surface AsOf.
	SupportFromDatedTable SupportSource = "dated_table"
)

// ControlPlane is the running control-plane version.
type ControlPlane struct {
	// Version as the cloud reports it, normalised without a leading "v" (EKS: "1.31"; GKE:
	// "1.30.5-gke.1014001"; AKS: "1.30.5"; Talos: "1.35.6").
	Version string `json:"version"`
	// PlatformVersion is the cloud's own revision of the control plane when it has one (EKS
	// "eks.12") or the Talos version on hetzner ("v1.13.6"). Empty otherwise.
	PlatformVersion string `json:"platformVersion,omitempty"`
}

// NodePool is a node pool (or, on hetzner, a node) whose version differs from the control plane.
type NodePool struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// Drift is the applied-vs-running comparison.
type Drift struct {
	Status DriftStatus `json:"status"`
	// Level is "minor" or "patch" when Status is ahead/behind: which part of the version moved.
	Level string `json:"level,omitempty"`
}

// Support is the end of support for the running minor version on this cloud.
type Support struct {
	// Plan is the support plan the cluster is on: "standard", "extended" (EKS extended support, GKE
	// Extended channel, AKS long-term support) or "upstream" (self-run, upstream end of life).
	Plan string `json:"plan"`
	// StandardEnd / ExtendedEnd are dates (YYYY-MM-DD, UTC). ExtendedEnd is empty when the cloud
	// offers none or did not say.
	StandardEnd string `json:"standardEnd,omitempty"`
	ExtendedEnd string `json:"extendedEnd,omitempty"`
	// End is the date that applies to THIS cluster's plan.
	End    string        `json:"end"`
	Source SupportSource `json:"source"`
	// SourceURL names the published source (the API reference, or the page the table was copied from).
	SourceURL string `json:"sourceUrl"`
	// AsOf is the date a dated table was copied (YYYY-MM-DD). Empty for provider_api.
	AsOf string `json:"asOf,omitempty"`
}

// Result is one read-back. It carries no secret and is safe to store and to show.
type Result struct {
	State    State  `json:"state"`
	Provider string `json:"provider"`
	// ReadAt is when this read was attempted (RFC 3339, UTC) — for a not_read result too.
	ReadAt string `json:"readAt"`
	// Method names the API that answered (eks-api, aks-arm, gke-api, talos-kube-api).
	Method       string        `json:"method"`
	ControlPlane *ControlPlane `json:"controlPlane,omitempty"`
	// NodePools lists only the pools whose version differs from the control plane.
	NodePools []NodePool `json:"nodePools"`
	// NodePoolsRead counts the pools (hetzner: nodes) that were read, so "no differing pools" and
	// "no pools read" are told apart.
	NodePoolsRead int `json:"nodePoolsRead"`
	// NodePoolsUnread says why the pools could not be listed, when they could not.
	NodePoolsUnread string `json:"nodePoolsUnread,omitempty"`
	// Designed is the version that was applied (the snapshot's, resolved like the template does).
	Designed string   `json:"designed,omitempty"`
	Drift    Drift    `json:"drift"`
	Support  *Support `json:"support,omitempty"`
	// SupportUnknown says why Support is absent on a read result.
	SupportUnknown string `json:"supportUnknown,omitempty"`
	// Error says why the version was not read (not_read only). A message, never a secret.
	Error string `json:"error,omitempty"`
}

// Target names the cluster to read.
type Target struct {
	// Provider is the cloud slug: aws, azure, gcp, hetzner.
	Provider    string
	ClusterName string
	Region      string
	// AccountID is the GCP project or the Azure subscription.
	AccountID string
	// ResourceGroup is the Azure resource group holding the AKS cluster.
	ResourceGroup string
	// Designed is the version that was applied; "" when nothing was pinned.
	Designed string
}

// TokenSource returns a short-lived keyless bearer token. The runner supplies it.
type TokenSource func(ctx context.Context) (string, error)

// KubectlFunc runs `kubectl <args>` against the cluster's kubeconfig and returns stdout. The runner
// supplies the bounded runner the probe already uses.
type KubectlFunc func(ctx context.Context, args ...string) (string, error)

// EKSAPI is the slice of the EKS client the read uses — every method is a read. *eks.Client satisfies it.
type EKSAPI interface {
	DescribeCluster(context.Context, *eks.DescribeClusterInput, ...func(*eks.Options)) (*eks.DescribeClusterOutput, error)
	ListNodegroups(context.Context, *eks.ListNodegroupsInput, ...func(*eks.Options)) (*eks.ListNodegroupsOutput, error)
	DescribeNodegroup(context.Context, *eks.DescribeNodegroupInput, ...func(*eks.Options)) (*eks.DescribeNodegroupOutput, error)
	DescribeClusterVersions(context.Context, *eks.DescribeClusterVersionsInput, ...func(*eks.Options)) (*eks.DescribeClusterVersionsOutput, error)
}

// Clients carries the per-cloud access the caller has already set up. Only the one for the target's
// provider is needed; a missing one makes the result not_read with the reason.
type Clients struct {
	EKS EKSAPI
	// HTTP is used for ARM and GKE REST; nil means a 20s-timeout client.
	HTTP *http.Client
	// ARMToken mints an Azure Resource Manager token (workload identity).
	ARMToken TokenSource
	// GCPToken mints a GCP OAuth token (workload identity federation).
	GCPToken TokenSource
	// Kubectl reads the cluster's own API (hetzner).
	Kubectl KubectlFunc
	// Now is the clock; nil means time.Now.
	Now func() time.Time
}

// defaultTimeout bounds one whole read, so a hung API cannot hold the job.
const defaultTimeout = 45 * time.Second

// maxNodePools caps the per-pool describes on EKS (a bounded read, STD-04 D8).
const maxNodePools = 50

// Read reads the running version of the target cluster. It never returns an error: a failure is a
// not_read Result carrying the reason.
func Read(ctx context.Context, t Target, c Clients) Result {
	now := time.Now
	if c.Now != nil {
		now = c.Now
	}
	ctx, cancel := context.WithTimeout(ctx, defaultTimeout)
	defer cancel()
	if c.HTTP == nil {
		c.HTTP = &http.Client{Timeout: 20 * time.Second}
	}

	base := Result{Provider: t.Provider, ReadAt: now().UTC().Format(time.RFC3339), Designed: t.Designed, NodePools: []NodePool{}}
	if strings.TrimSpace(t.ClusterName) == "" && t.Provider != "hetzner" {
		return notRead(base, "no cluster name on the environment: nothing to read")
	}

	var obs observed
	var err error
	switch t.Provider {
	case "aws":
		base.Method = "eks-api"
		if c.EKS == nil {
			return notRead(base, "no EKS client: the job's AWS credentials were not set up")
		}
		obs, err = readEKS(ctx, c.EKS, t.ClusterName)
	case "azure":
		base.Method = "aks-arm"
		if c.ARMToken == nil {
			return notRead(base, "no Azure token source: the job's Azure credentials were not set up")
		}
		obs, err = readAKS(ctx, c.HTTP, c.ARMToken, t)
	case "gcp":
		base.Method = "gke-api"
		if c.GCPToken == nil {
			return notRead(base, "no GCP token source: the job's GCP credentials were not set up")
		}
		obs, err = readGKE(ctx, c.HTTP, c.GCPToken, t)
	case "hetzner":
		base.Method = "talos-kube-api"
		if c.Kubectl == nil {
			return notRead(base, "no cluster API access: the Talos kubeconfig was not minted")
		}
		obs, err = readTalos(ctx, c.Kubectl)
	default:
		return notRead(base, fmt.Sprintf("version read-back is not built for provider %q", t.Provider))
	}
	if err != nil {
		return notRead(base, sanitize(err.Error()))
	}
	return assemble(base, obs)
}

// observed is what a per-cloud reader saw, before comparison.
type observed struct {
	controlPlane ControlPlane
	pools        []NodePool // every pool read, differing or not
	poolsWhy     string     // why the pools could not be listed
	support      *Support
	supportWhy   string
}

// assemble turns an observation into a read Result: differing pools, drift, support.
func assemble(base Result, o observed) Result {
	r := base
	r.State = StateRead
	cp := o.controlPlane
	r.ControlPlane = &cp
	r.NodePoolsRead = len(o.pools)
	r.NodePoolsUnread = o.poolsWhy
	for _, p := range o.pools {
		if !sameVersion(p.Version, cp.Version) {
			r.NodePools = append(r.NodePools, p)
		}
	}
	r.Drift = Compare(base.Designed, cp.Version)
	r.Support = o.support
	if o.support == nil {
		r.SupportUnknown = o.supportWhy
		if r.SupportUnknown == "" {
			r.SupportUnknown = "the cloud returned no support date for this version"
		}
	}
	return r
}

// notRead builds a not_read Result with a reason.
func notRead(base Result, reason string) Result {
	r := base
	r.State = StateNotRead
	r.Drift = Drift{Status: DriftUnknown}
	r.Error = reason
	return r
}

// version is a parsed Kubernetes version. patch is -1 when the source carried only major.minor.
type version struct {
	major, minor, patch int
}

var versionRe = regexp.MustCompile(`^v?(\d+)\.(\d+)(?:\.(\d+))?`)

// parseVersion reads major.minor[.patch] from the front of a cloud's version string, ignoring any
// suffix ("-gke.1014001", "-eks-abc"). ok is false when there is no version at the front.
func parseVersion(s string) (version, bool) {
	m := versionRe.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return version{}, false
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	patch := -1
	if m[3] != "" {
		patch, _ = strconv.Atoi(m[3])
	}
	return version{maj, min, patch}, true
}

// minorKey is "major.minor" — the key every support table and API is indexed by.
func (v version) minorKey() string { return fmt.Sprintf("%d.%d", v.major, v.minor) }

// Compare compares the applied version with the running one at the precision both carry: a
// designed "1.31" matches any 1.31.x; a designed "1.31.4" against EKS's minor-only "1.31" compares
// the minor only.
func Compare(designed, running string) Drift {
	if strings.TrimSpace(designed) == "" {
		return Drift{Status: DriftUnpinned}
	}
	d, okD := parseVersion(designed)
	r, okR := parseVersion(running)
	if !okD || !okR {
		return Drift{Status: DriftUnknown}
	}
	if c := cmpInt(r.major*1000+r.minor, d.major*1000+d.minor); c != 0 {
		return Drift{Status: aheadOrBehind(c), Level: "minor"}
	}
	if d.patch >= 0 && r.patch >= 0 && d.patch != r.patch {
		return Drift{Status: aheadOrBehind(cmpInt(r.patch, d.patch)), Level: "patch"}
	}
	return Drift{Status: DriftNone}
}

// sameVersion reports whether two versions agree at the precision both carry. Unparseable versions
// are compared as text, so an odd string is shown as differing rather than hidden.
func sameVersion(a, b string) bool {
	va, okA := parseVersion(a)
	vb, okB := parseVersion(b)
	if !okA || !okB {
		return strings.TrimSpace(a) == strings.TrimSpace(b)
	}
	if va.major != vb.major || va.minor != vb.minor {
		return false
	}
	return va.patch < 0 || vb.patch < 0 || va.patch == vb.patch
}

// cmpInt returns -1, 0 or 1.
func cmpInt(a, b int) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// aheadOrBehind maps a comparison sign to a drift status.
func aheadOrBehind(c int) DriftStatus {
	if c > 0 {
		return DriftAhead
	}
	return DriftBehind
}

// tokenLike matches bearer-ish material that must never reach a stored message.
var tokenLike = regexp.MustCompile(`(?i)(bearer\s+)\S+|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-.]+`)

// sanitize bounds an error message and scrubs anything token-shaped. The readers never put a token
// in an error; this is defence in depth for messages that echo a response body.
func sanitize(s string) string {
	s = tokenLike.ReplaceAllString(s, "${1}[redacted]")
	s = strings.Join(strings.Fields(s), " ")
	const max = 300
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}

// dateOnly formats a time as a UTC calendar date.
func dateOnly(t time.Time) string { return t.UTC().Format("2006-01-02") }

// parseDate reads a date the clouds send as either RFC 3339 or a bare YYYY-MM-DD. ok is false for
// anything else, so an unexpected format is "unknown", never a wrong date.
func parseDate(s string) (string, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return dateOnly(t), true
	}
	if t, err := time.Parse("2006-01-02", s); err == nil {
		return dateOnly(t), true
	}
	return "", false
}
