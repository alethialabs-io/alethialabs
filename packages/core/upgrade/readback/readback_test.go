// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/eks"
	ekstypes "github.com/aws/aws-sdk-go-v2/service/eks/types"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

var fixedNow = func() time.Time { return time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC) }

// ── EKS ──────────────────────────────────────────────────────────────────────────────────────────

type fakeEKS struct {
	version, platform string
	support           ekstypes.SupportType
	pools             map[string]string
	describeErr       error
	listErr           error
	versionsErr       error
	stdEnd, extEnd    *time.Time
	listedVersion     string
	versionsCalls     []string
}

func (f *fakeEKS) DescribeCluster(_ context.Context, in *eks.DescribeClusterInput, _ ...func(*eks.Options)) (*eks.DescribeClusterOutput, error) {
	if f.describeErr != nil {
		return nil, f.describeErr
	}
	c := &ekstypes.Cluster{Name: in.Name, Version: aws.String(f.version), PlatformVersion: aws.String(f.platform)}
	if f.support != "" {
		c.UpgradePolicy = &ekstypes.UpgradePolicyResponse{SupportType: f.support}
	}
	return &eks.DescribeClusterOutput{Cluster: c}, nil
}

func (f *fakeEKS) ListNodegroups(context.Context, *eks.ListNodegroupsInput, ...func(*eks.Options)) (*eks.ListNodegroupsOutput, error) {
	if f.listErr != nil {
		return nil, f.listErr
	}
	names := []string{}
	for n := range f.pools {
		names = append(names, n)
	}
	return &eks.ListNodegroupsOutput{Nodegroups: names}, nil
}

func (f *fakeEKS) DescribeNodegroup(_ context.Context, in *eks.DescribeNodegroupInput, _ ...func(*eks.Options)) (*eks.DescribeNodegroupOutput, error) {
	return &eks.DescribeNodegroupOutput{Nodegroup: &ekstypes.Nodegroup{NodegroupName: in.NodegroupName, Version: aws.String(f.pools[*in.NodegroupName])}}, nil
}

func (f *fakeEKS) DescribeClusterVersions(_ context.Context, in *eks.DescribeClusterVersionsInput, _ ...func(*eks.Options)) (*eks.DescribeClusterVersionsOutput, error) {
	f.versionsCalls = append(f.versionsCalls, in.ClusterVersions...)
	if f.versionsErr != nil {
		return nil, f.versionsErr
	}
	listed := f.listedVersion
	if listed == "" {
		listed = in.ClusterVersions[0]
	}
	return &eks.DescribeClusterVersionsOutput{ClusterVersions: []ekstypes.ClusterVersionInformation{{
		ClusterVersion: aws.String(listed), EndOfStandardSupportDate: f.stdEnd, EndOfExtendedSupportDate: f.extEnd,
	}}}, nil
}

func tp(s string) *time.Time {
	t, _ := time.Parse("2006-01-02", s)
	return &t
}

func TestEKSReadsRunningVersionPoolsAndSupportFromAPI(t *testing.T) {
	f := &fakeEKS{version: "1.33", platform: "eks.9", support: ekstypes.SupportTypeStandard,
		pools: map[string]string{"system": "1.33", "batch": "1.32"}, stdEnd: tp("2026-07-29"), extEnd: tp("2027-07-29")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1", Designed: "1.33"}, Clients{EKS: f, Now: fixedNow})
	if r.State != StateRead || r.ControlPlane.Version != "1.33" || r.ControlPlane.PlatformVersion != "eks.9" {
		t.Fatalf("control plane: %+v", r)
	}
	if r.NodePoolsRead != 2 || len(r.NodePools) != 1 || r.NodePools[0].Name != "batch" {
		t.Fatalf("pools: %+v", r.NodePools)
	}
	if r.Drift.Status != DriftNone {
		t.Fatalf("drift: %+v", r.Drift)
	}
	if r.Support == nil || r.Support.End != "2026-07-29" || r.Support.Plan != "standard" || r.Support.Source != SupportFromProviderAPI || r.Support.ExtendedEnd != "2027-07-29" {
		t.Fatalf("support: %+v", r.Support)
	}
	if len(f.versionsCalls) != 1 || f.versionsCalls[0] != "1.33" {
		t.Fatalf("asked for %v", f.versionsCalls)
	}
	if r.ReadAt != "2026-12-31T12:00:00Z" || r.Method != "eks-api" {
		t.Fatalf("meta: %+v", r)
	}
}

func TestEKSUpgradedByAWSShowsAsDriftAhead(t *testing.T) {
	// A STANDARD cluster is upgraded by AWS at the end of standard support: applied 1.32, runs 1.33.
	f := &fakeEKS{version: "1.33", stdEnd: tp("2026-07-29")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1", Designed: "1.32"}, Clients{EKS: f, Now: fixedNow})
	if r.Drift.Status != DriftAhead || r.Drift.Level != "minor" {
		t.Fatalf("want ahead/minor, got %+v", r.Drift)
	}
}

func TestEKSExtendedPlanUsesExtendedEnd(t *testing.T) {
	f := &fakeEKS{version: "1.30", support: ekstypes.SupportTypeExtended, stdEnd: tp("2025-07-23"), extEnd: tp("2026-07-23")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1"}, Clients{EKS: f, Now: fixedNow})
	if r.Support == nil || r.Support.Plan != "extended" || r.Support.End != "2026-07-23" {
		t.Fatalf("support: %+v", r.Support)
	}
	if r.Drift.Status != DriftUnpinned {
		t.Fatalf("drift: %+v", r.Drift)
	}
}

func TestEKSUnknownSupportIsAbsentNotInvented(t *testing.T) {
	f := &fakeEKS{version: "1.33", versionsErr: errors.New("AccessDenied")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1"}, Clients{EKS: f, Now: fixedNow})
	if r.State != StateRead || r.Support != nil || !strings.Contains(r.SupportUnknown, "AccessDenied") {
		t.Fatalf("got %+v", r)
	}
	f2 := &fakeEKS{version: "1.33", listedVersion: "1.34"}
	r2 := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1"}, Clients{EKS: f2, Now: fixedNow})
	if r2.Support != nil || !strings.Contains(r2.SupportUnknown, "did not list") {
		t.Fatalf("got %+v", r2)
	}
}

func TestEKSUnreachableIsNotRead(t *testing.T) {
	f := &fakeEKS{describeErr: errors.New("ResourceNotFoundException: No cluster found for name: c1")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1", Designed: "1.33"}, Clients{EKS: f, Now: fixedNow})
	if r.State != StateNotRead || r.ControlPlane != nil || r.Drift.Status != DriftUnknown || r.Error == "" {
		t.Fatalf("got %+v", r)
	}
	if r.ReadAt == "" {
		t.Fatal("a not_read result still says when it was attempted")
	}
}

func TestEKSPoolListFailureIsStated(t *testing.T) {
	f := &fakeEKS{version: "1.33", listErr: errors.New("throttled"), stdEnd: tp("2026-07-29")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1"}, Clients{EKS: f, Now: fixedNow})
	if r.State != StateRead || r.NodePoolsRead != 0 || !strings.Contains(r.NodePoolsUnread, "throttled") {
		t.Fatalf("got %+v", r)
	}
}

// ── REST fakes (AKS, GKE) ────────────────────────────────────────────────────────────────────────

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// restClient answers each request whose URL contains a key with that key's status and body, and
// records the requests it saw.
func restClient(t *testing.T, routes map[string]struct {
	status int
	body   string
}, seen *[]*http.Request) *http.Client {
	t.Helper()
	return &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		*seen = append(*seen, r)
		// Longest match first, so ":fetchClusterUpgradeInfo" wins over the cluster path.
		best := ""
		for k := range routes {
			if strings.Contains(r.URL.String(), k) && len(k) > len(best) {
				best = k
			}
		}
		if best == "" {
			return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("{}"))}, nil
		}
		rt := routes[best]
		return &http.Response{StatusCode: rt.status, Body: io.NopCloser(strings.NewReader(rt.body))}, nil
	})}
}

func staticToken(tok string) TokenSource {
	return func(context.Context) (string, error) { return tok, nil }
}

type route = struct {
	status int
	body   string
}

// ── AKS ──────────────────────────────────────────────────────────────────────────────────────────

func aksBody(asked, current, plan string, pools ...[2]string) string {
	type pool struct {
		Name                       string `json:"name"`
		CurrentOrchestratorVersion string `json:"currentOrchestratorVersion"`
	}
	ps := []pool{}
	for _, p := range pools {
		ps = append(ps, pool{p[0], p[1]})
	}
	b, _ := json.Marshal(map[string]any{"properties": map[string]any{
		"kubernetesVersion": asked, "currentKubernetesVersion": current, "supportPlan": plan, "agentPoolProfiles": ps,
	}})
	return string(b)
}

func TestAKSReadsCurrentVersionNotAskedVersion(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{
		"/managedClusters/aks1": {200, aksBody("1.34", "1.34.3", "KubernetesOfficial", [2]string{"system", "1.34.3"}, [2]string{"user", "1.33.6"})},
	}, &seen)
	r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "sub", ResourceGroup: "rg", Designed: "1.34"},
		Clients{HTTP: c, ARMToken: staticToken("arm-tok"), Now: fixedNow})
	if r.State != StateRead || r.ControlPlane.Version != "1.34.3" || r.Drift.Status != DriftNone {
		t.Fatalf("got %+v", r)
	}
	if len(r.NodePools) != 1 || r.NodePools[0].Name != "user" {
		t.Fatalf("pools: %+v", r.NodePools)
	}
	if r.Support == nil || r.Support.End != "2026-11-30" || r.Support.Source != SupportFromDatedTable || r.Support.AsOf != aksSupportAsOf || r.Support.SourceURL != aksSupportSource {
		t.Fatalf("support: %+v", r.Support)
	}
	if len(seen) != 1 || seen[0].Method != http.MethodGet || seen[0].Header.Get("Authorization") != "Bearer arm-tok" {
		t.Fatalf("requests: only one read-only GET, bearer token; got %d", len(seen))
	}
	if !strings.Contains(seen[0].URL.String(), "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/aks1?api-version=") {
		t.Fatalf("url %s", seen[0].URL)
	}
}

func TestAKSPatchChannelMoveShowsAsPatchDrift(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{"/managedClusters/aks1": {200, aksBody("1.34.1", "1.34.3", "KubernetesOfficial")}}, &seen)
	r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "s", ResourceGroup: "rg", Designed: "1.34.1"},
		Clients{HTTP: c, ARMToken: staticToken("t"), Now: fixedNow})
	if r.Drift.Status != DriftAhead || r.Drift.Level != "patch" {
		t.Fatalf("drift %+v", r.Drift)
	}
}

func TestAKSLongTermSupportUsesLTSEnd(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{"/managedClusters/aks1": {200, aksBody("1.31", "1.31.9", "AKSLongTermSupport")}}, &seen)
	r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "s", ResourceGroup: "rg"},
		Clients{HTTP: c, ARMToken: staticToken("t"), Now: fixedNow})
	if r.Support == nil || r.Support.Plan != "extended" || r.Support.End != "2026-11-30" || r.Support.StandardEnd != "2025-11-01" {
		t.Fatalf("support %+v", r.Support)
	}
}

func TestAKSVersionMissingFromTableHasNoDate(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{"/managedClusters/aks1": {200, aksBody("1.38", "1.38.0", "KubernetesOfficial")}}, &seen)
	r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "s", ResourceGroup: "rg"},
		Clients{HTTP: c, ARMToken: staticToken("t"), Now: fixedNow})
	if r.State != StateRead || r.Support != nil || !strings.Contains(r.SupportUnknown, aksSupportAsOf) {
		t.Fatalf("got %+v", r)
	}
}

func TestAKSErrorNeverCarriesTheToken(t *testing.T) {
	var seen []*http.Request
	tok := "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig"
	c := restClient(t, map[string]route{"/managedClusters/aks1": {403, `{"error":{"code":"AuthorizationFailed","message":"Bearer ` + tok + `"}}`}}, &seen)
	r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "s", ResourceGroup: "rg"},
		Clients{HTTP: c, ARMToken: staticToken(tok), Now: fixedNow})
	if r.State != StateNotRead || strings.Contains(r.Error, tok) || !strings.Contains(r.Error, "403") {
		t.Fatalf("got %+v", r)
	}
	b, _ := json.Marshal(r)
	if strings.Contains(string(b), tok) {
		t.Fatal("token reached the stored result")
	}
}

func TestAKSMissingResourceGroupIsNotRead(t *testing.T) {
	r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "s"},
		Clients{ARMToken: staticToken("t"), Now: fixedNow})
	if r.State != StateNotRead || !strings.Contains(r.Error, "resource group") {
		t.Fatalf("got %+v", r)
	}
}

// ── GKE ──────────────────────────────────────────────────────────────────────────────────────────

const gkeClusterPath = "/v1/projects/p1/locations/europe-west1/clusters/gke1"

func TestGKEReadsVersionAndSupportFromAPI(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{
		gkeClusterPath: {200, `{"currentMasterVersion":"1.33.5-gke.1080000","releaseChannel":{"channel":"REGULAR"},"nodePools":[{"name":"default","version":"1.33.5-gke.1080000"},{"name":"old","version":"1.32.9-gke.100"}]}`},
		gkeClusterPath + ":fetchClusterUpgradeInfo": {200, `{"endOfStandardSupportTimestamp":"2026-08-03","endOfExtendedSupportTimestamp":"2027-06-30T00:00:00Z"}`},
	}, &seen)
	r := Read(context.Background(), Target{Provider: "gcp", ClusterName: "gke1", AccountID: "p1", Region: "europe-west1", Designed: "1.33"},
		Clients{HTTP: c, GCPToken: staticToken("g"), Now: fixedNow})
	if r.State != StateRead || r.ControlPlane.Version != "1.33.5-gke.1080000" || r.Drift.Status != DriftNone {
		t.Fatalf("got %+v", r)
	}
	if len(r.NodePools) != 1 || r.NodePools[0].Name != "old" {
		t.Fatalf("pools %+v", r.NodePools)
	}
	if r.Support == nil || r.Support.End != "2026-08-03" || r.Support.ExtendedEnd != "2027-06-30" || r.Support.Source != SupportFromProviderAPI {
		t.Fatalf("support %+v", r.Support)
	}
	for _, q := range seen {
		if q.Method != http.MethodGet {
			t.Fatalf("non-GET %s", q.Method)
		}
	}
}

func TestGKEAutoUpgradeShowsAsDriftAhead(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{
		gkeClusterPath: {200, `{"currentMasterVersion":"1.34.1-gke.200","releaseChannel":{"channel":"REGULAR"}}`},
		gkeClusterPath + ":fetchClusterUpgradeInfo": {200, `{"endOfStandardSupportTimestamp":"2026-12-01"}`},
	}, &seen)
	r := Read(context.Background(), Target{Provider: "gcp", ClusterName: "gke1", AccountID: "p1", Region: "europe-west1", Designed: "1.33"},
		Clients{HTTP: c, GCPToken: staticToken("g"), Now: fixedNow})
	if r.Drift.Status != DriftAhead || r.Drift.Level != "minor" {
		t.Fatalf("drift %+v", r.Drift)
	}
}

func TestGKEUpgradeInfoFailureLeavesSupportUnknown(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{
		gkeClusterPath: {200, `{"currentMasterVersion":"1.33.5-gke.1"}`},
		gkeClusterPath + ":fetchClusterUpgradeInfo": {403, `{"error":"denied"}`},
	}, &seen)
	r := Read(context.Background(), Target{Provider: "gcp", ClusterName: "gke1", AccountID: "p1", Region: "europe-west1"},
		Clients{HTTP: c, GCPToken: staticToken("g"), Now: fixedNow})
	if r.State != StateRead || r.Support != nil || !strings.Contains(r.SupportUnknown, "403") {
		t.Fatalf("got %+v", r)
	}
}

func TestGKEOddDateFormatIsUnknownNotWrong(t *testing.T) {
	var seen []*http.Request
	c := restClient(t, map[string]route{
		gkeClusterPath: {200, `{"currentMasterVersion":"1.33.5-gke.1"}`},
		gkeClusterPath + ":fetchClusterUpgradeInfo": {200, `{"endOfStandardSupportTimestamp":"next summer"}`},
	}, &seen)
	r := Read(context.Background(), Target{Provider: "gcp", ClusterName: "gke1", AccountID: "p1", Region: "europe-west1"},
		Clients{HTTP: c, GCPToken: staticToken("g"), Now: fixedNow})
	if r.Support != nil || r.SupportUnknown == "" {
		t.Fatalf("got %+v", r)
	}
}

func TestGKETokenFailureIsNotRead(t *testing.T) {
	failing := func(context.Context) (string, error) { return "", errors.New("wif exchange failed") }
	r := Read(context.Background(), Target{Provider: "gcp", ClusterName: "gke1", AccountID: "p1", Region: "europe-west1"},
		Clients{GCPToken: failing, Now: fixedNow})
	if r.State != StateNotRead || !strings.Contains(r.Error, "wif exchange failed") {
		t.Fatalf("got %+v", r)
	}
}

// ── Hetzner (Talos) ──────────────────────────────────────────────────────────────────────────────

func fakeKubectl(version, nodes string, verr, nerr error) KubectlFunc {
	return func(_ context.Context, args ...string) (string, error) {
		if args[0] == "version" {
			return version, verr
		}
		return nodes, nerr
	}
}

const talosNodes = `{"items":[
 {"metadata":{"name":"cp-1","labels":{"node-role.kubernetes.io/control-plane":""}},"status":{"nodeInfo":{"kubeletVersion":"v1.35.6","osImage":"Talos (v1.13.6)"}}},
 {"metadata":{"name":"w-1","labels":{}},"status":{"nodeInfo":{"kubeletVersion":"v1.35.6","osImage":"Talos (v1.13.6)"}}},
 {"metadata":{"name":"w-2","labels":{}},"status":{"nodeInfo":{"kubeletVersion":"v1.34.9","osImage":"Talos (v1.12.4)"}}}]}`

func TestTalosReadsFromClusterAPI(t *testing.T) {
	k := fakeKubectl(`{"serverVersion":{"gitVersion":"v1.35.6"}}`, talosNodes, nil, nil)
	r := Read(context.Background(), Target{Provider: "hetzner", Designed: "1.35.6"}, Clients{Kubectl: k, Now: fixedNow})
	if r.State != StateRead || r.ControlPlane.Version != "1.35.6" || r.ControlPlane.PlatformVersion != "v1.13.6" || r.Method != "talos-kube-api" {
		t.Fatalf("got %+v", r)
	}
	if r.NodePoolsRead != 3 || len(r.NodePools) != 1 || r.NodePools[0].Name != "w-2" || r.NodePools[0].Version != "1.34.9" {
		t.Fatalf("pools %+v", r.NodePools)
	}
	if r.Support == nil || r.Support.Plan != "upstream" || r.Support.End != "2027-02-28" || r.Support.AsOf != upstreamSupportAsOf {
		t.Fatalf("support %+v", r.Support)
	}
	if r.Drift.Status != DriftNone {
		t.Fatalf("drift %+v", r.Drift)
	}
}

func TestTalosVersionMovedOutsideTheDesignShowsAsDrift(t *testing.T) {
	// Someone ran `talosctl upgrade-k8s` by hand: applied 1.35.6, runs 1.36.2.
	k := fakeKubectl(`{"serverVersion":{"gitVersion":"v1.36.2"}}`, `{"items":[]}`, nil, nil)
	r := Read(context.Background(), Target{Provider: "hetzner", Designed: "1.35.6"}, Clients{Kubectl: k, Now: fixedNow})
	if r.Drift.Status != DriftAhead || r.Drift.Level != "minor" {
		t.Fatalf("drift %+v", r.Drift)
	}
}

func TestTalosUnreachableIsNotRead(t *testing.T) {
	k := fakeKubectl("", "", errors.New("dial tcp: i/o timeout"), nil)
	r := Read(context.Background(), Target{Provider: "hetzner", Designed: "1.35.6"}, Clients{Kubectl: k, Now: fixedNow})
	if r.State != StateNotRead || r.ControlPlane != nil || !strings.Contains(r.Error, "timeout") {
		t.Fatalf("got %+v", r)
	}
}

func TestTalosNodeListFailureIsStated(t *testing.T) {
	k := fakeKubectl(`{"serverVersion":{"gitVersion":"v1.35.6"}}`, "", nil, errors.New("forbidden"))
	r := Read(context.Background(), Target{Provider: "hetzner"}, Clients{Kubectl: k, Now: fixedNow})
	if r.State != StateRead || !strings.Contains(r.NodePoolsUnread, "forbidden") {
		t.Fatalf("got %+v", r)
	}
	k2 := fakeKubectl(`{"serverVersion":{"gitVersion":"v1.35.6"}}`, "not json", nil, nil)
	r2 := Read(context.Background(), Target{Provider: "hetzner"}, Clients{Kubectl: k2, Now: fixedNow})
	if r2.NodePoolsUnread == "" {
		t.Fatalf("got %+v", r2)
	}
}

// ── shared ───────────────────────────────────────────────────────────────────────────────────────

func TestMissingAccessIsNotReadPerCloud(t *testing.T) {
	for _, p := range []string{"aws", "azure", "gcp", "hetzner", "alibaba"} {
		r := Read(context.Background(), Target{Provider: p, ClusterName: "c"}, Clients{Now: fixedNow})
		if r.State != StateNotRead || r.Error == "" {
			t.Fatalf("%s: %+v", p, r)
		}
	}
	r := Read(context.Background(), Target{Provider: "aws"}, Clients{EKS: &fakeEKS{}, Now: fixedNow})
	if r.State != StateNotRead || !strings.Contains(r.Error, "cluster name") {
		t.Fatalf("got %+v", r)
	}
}

func TestCompare(t *testing.T) {
	cases := []struct {
		designed, running string
		want              DriftStatus
		level             string
	}{
		{"", "1.33", DriftUnpinned, ""},
		{"1.33", "1.33.4-gke.1", DriftNone, ""},
		{"1.33.4", "1.33", DriftNone, ""}, // EKS reports minor only: compared at the minor
		{"1.33.4", "1.33.6", DriftAhead, "patch"},
		{"1.33.4", "1.33.2", DriftBehind, "patch"},
		{"1.33", "1.34.0", DriftAhead, "minor"},
		{"1.34", "v1.33.9", DriftBehind, "minor"},
		{"1.9", "1.10", DriftAhead, "minor"}, // numeric, not lexical
		{"latest", "1.33", DriftUnknown, ""},
		{"1.33", "", DriftUnknown, ""},
	}
	for _, c := range cases {
		got := Compare(c.designed, c.running)
		if got.Status != c.want || got.Level != c.level {
			t.Errorf("Compare(%q,%q) = %+v, want %s/%s", c.designed, c.running, got, c.want, c.level)
		}
	}
}

func TestSupportTablesAreWellFormed(t *testing.T) {
	for k, w := range aksSupportTable {
		if _, ok := parseDate(w.standardEnd); !ok {
			t.Errorf("aks %s standardEnd %q", k, w.standardEnd)
		}
		if _, ok := parseDate(w.ltsEnd); !ok || w.ltsEnd <= w.standardEnd {
			t.Errorf("aks %s ltsEnd %q", k, w.ltsEnd)
		}
	}
	for k, d := range upstreamSupportTable {
		if _, ok := parseDate(d); !ok {
			t.Errorf("upstream %s %q", k, d)
		}
	}
	for _, s := range []string{aksSupportAsOf, upstreamSupportAsOf} {
		if _, ok := parseDate(s); !ok {
			t.Errorf("asOf %q", s)
		}
	}
}

func TestTargetFromConfig(t *testing.T) {
	vc := &types.ProjectConfig{Region: "westeurope", CloudAccountID: "sub", CloudResourceGroup: "scoped-rg"}
	vc.Cluster.ClusterName = "snap-name"
	vc.Cluster.ClusterVersion = "1.34"
	got := TargetFromConfig("azure", vc, map[string]interface{}{"aks_cluster_name": "built-name", "resource_group_name": "built-rg"})
	if got.ClusterName != "built-name" || got.ResourceGroup != "built-rg" || got.AccountID != "sub" || got.Region != "westeurope" || got.Designed != "1.34" {
		t.Fatalf("got %+v", got)
	}
	got2 := TargetFromConfig("azure", vc, map[string]interface{}{})
	if got2.ClusterName != "snap-name" || got2.ResourceGroup != "scoped-rg" {
		t.Fatalf("got %+v", got2)
	}
	if TargetFromConfig("aws", nil, nil).Provider != "aws" {
		t.Fatal("nil config")
	}
}

func TestResultWireShape(t *testing.T) {
	f := &fakeEKS{version: "1.33", stdEnd: tp("2026-07-29")}
	r := Read(context.Background(), Target{Provider: "aws", ClusterName: "c1", Designed: "1.33"}, Clients{EKS: f, Now: fixedNow})
	b, _ := json.Marshal(r)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	for _, k := range []string{"state", "provider", "readAt", "method", "controlPlane", "nodePools", "nodePoolsRead", "designed", "drift", "support"} {
		if _, ok := m[k]; !ok {
			t.Errorf("missing %s in %s", k, b)
		}
	}
}

// ── cross-language wire fixture ──────────────────────────────────────────────────────────────────

// TestWireFixture freezes one Result per cloud — read with drift, read without support, not read —
// into testdata/results.json. apps/console/tests/lib/clusters/version-readback.test.ts parses the
// same file with the console's zod schema, so a field renamed on one side fails the other.
// Regenerate: UPDATE_FIXTURES=1 go test ./upgrade/readback/ -run TestWireFixture
func TestWireFixture(t *testing.T) {
	ctx := context.Background()
	results := map[string]Result{}

	results["aws_drift_ahead"] = Read(ctx, Target{Provider: "aws", ClusterName: "c1", Designed: "1.32"},
		Clients{EKS: &fakeEKS{version: "1.33", platform: "eks.9", pools: map[string]string{"batch": "1.32"}, stdEnd: tp("2027-02-15"), extEnd: tp("2028-02-15")}, Now: fixedNow})

	var seen []*http.Request
	results["azure_patch_drift_table"] = Read(ctx, Target{Provider: "azure", ClusterName: "aks1", AccountID: "s", ResourceGroup: "rg", Designed: "1.35.1"},
		Clients{HTTP: restClient(t, map[string]route{"/managedClusters/aks1": {200, aksBody("1.35.1", "1.35.4", "KubernetesOfficial")}}, &seen), ARMToken: staticToken("t"), Now: fixedNow})

	results["gcp_support_unknown"] = Read(ctx, Target{Provider: "gcp", ClusterName: "gke1", AccountID: "p1", Region: "europe-west1", Designed: "1.34"},
		Clients{HTTP: restClient(t, map[string]route{
			gkeClusterPath: {200, `{"currentMasterVersion":"1.34.2-gke.1"}`},
			gkeClusterPath + ":fetchClusterUpgradeInfo": {403, `{"error":"denied"}`},
		}, &seen), GCPToken: staticToken("g"), Now: fixedNow})

	results["hetzner_not_read"] = Read(ctx, Target{Provider: "hetzner", Designed: "1.35.6"},
		Clients{Kubectl: fakeKubectl("", "", errors.New("dial tcp 10.0.0.2:6443: i/o timeout"), nil), Now: fixedNow})

	results["hetzner_read"] = Read(ctx, Target{Provider: "hetzner", Designed: "1.35.6"},
		Clients{Kubectl: fakeKubectl(`{"serverVersion":{"gitVersion":"v1.35.6"}}`, talosNodes, nil, nil), Now: fixedNow})

	got, err := json.MarshalIndent(results, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := "testdata/results.json"
	if os.Getenv("UPDATE_FIXTURES") == "1" {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s (regenerate with UPDATE_FIXTURES=1): %v", path, err)
	}
	if string(want) != string(got) {
		t.Fatalf("%s is stale; regenerate with UPDATE_FIXTURES=1 go test ./upgrade/readback/ -run TestWireFixture", path)
	}
}

func TestUnsafeResourceNamesNeverReachAURL(t *testing.T) {
	for _, bad := range []string{"..", ".", "a/b", "x?api-version=1", "", "c d"} {
		var seen []*http.Request
		c := restClient(t, map[string]route{}, &seen)
		r := Read(context.Background(), Target{Provider: "azure", ClusterName: "aks1", AccountID: "s", ResourceGroup: bad},
			Clients{HTTP: c, ARMToken: staticToken("t"), Now: fixedNow})
		if r.State != StateNotRead || len(seen) != 0 {
			t.Fatalf("azure rg %q: state %s, %d requests", bad, r.State, len(seen))
		}
		r = Read(context.Background(), Target{Provider: "gcp", ClusterName: bad + "x/..", AccountID: "p", Region: "r"},
			Clients{HTTP: c, GCPToken: staticToken("t"), Now: fixedNow})
		if r.State != StateNotRead || len(seen) != 0 {
			t.Fatalf("gcp name %q: state %s, %d requests", bad, r.State, len(seen))
		}
	}
}
