// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestCivoIsProvisionable: civo has a provider now, digitalocean is still coming soon.
func TestCivoIsProvisionable(t *testing.T) {
	p, err := NewCloudProvider("civo")
	if err != nil {
		t.Fatalf("NewCloudProvider(civo): %v", err)
	}
	if p.Name() != "civo" {
		t.Fatalf("Name() = %q, want civo", p.Name())
	}
}

// TestCivoProviderTfvars_Defaults: the smallest project gets the EU default region, the default
// node size, two nodes and its own network.
func TestCivoProviderTfvars_Defaults(t *testing.T) {
	tfv := (&civoProvider{}).ProviderTfvars(&types.ProjectConfig{
		ProjectName: "p", EnvironmentStage: "dev", Region: "us-east-1",
	})
	want := map[string]interface{}{
		"region":            CivoDefaultRegion,
		"civo_node_size":    civoDefaultNodeSize,
		"worker_count":      2,
		"provision_network": true,
		"network_cidr":      "10.0.0.0/16",
		"cloud_dns_enabled": false,
	}
	for k, v := range want {
		if tfv[k] != v {
			t.Errorf("%s = %v, want %v", k, tfv[k], v)
		}
	}
	if _, ok := tfv["civo_token"]; ok {
		t.Error("the API key must never be a tfvar")
	}
}

// TestCivoProviderTfvars_CarriesTheProjectsChoices: region code, instance type, node count, an
// existing network and DNS each reach their tfvar.
func TestCivoProviderTfvars_CarriesTheProjectsChoices(t *testing.T) {
	tfv := (&civoProvider{}).ProviderTfvars(&types.ProjectConfig{
		ProjectName: "p", EnvironmentStage: "prod", Region: "lon1",
		Cluster: types.ProjectClusterConfig{
			InstanceTypes:   []string{"g4s.kube.large"},
			NodeDesiredSize: 3,
			ProviderConfig:  map[string]any{"kubernetes_version": "1.30.5-k3s1"},
		},
		Network: types.ProjectNetworkConfig{NetworkID: "net-1"},
		DNS:     types.ProjectDNSConfig{Enabled: true, DomainName: "example.com"},
	})
	want := map[string]interface{}{
		"region":             "LON1",
		"civo_node_size":     "g4s.kube.large",
		"worker_count":       3,
		"provision_network":  false,
		"network_id":         "net-1",
		"cloud_dns_enabled":  true,
		"dns_main_domain":    "example.com",
		"kubernetes_version": "1.30.5-k3s1",
	}
	for k, v := range want {
		if tfv[k] != v {
			t.Errorf("%s = %v, want %v", k, tfv[k], v)
		}
	}
}

// TestCivoValidateConfig: the shared sizing rule and spot are refused; the console's bare-minor
// cluster_version is accepted and never forwarded as a Civo version label.
func TestCivoValidateConfig(t *testing.T) {
	p := &civoProvider{}
	if err := p.ValidateConfig(realisticConfig()); err != nil {
		t.Fatalf("a realistic config was refused: %v", err)
	}
	bad := realisticConfig()
	bad.Cluster.NodeDesiredSize = bad.Cluster.NodeMaxSize + 1
	if p.ValidateConfig(bad) == nil {
		t.Error("desired above max was accepted")
	}
	spot := realisticConfig()
	spot.Cluster.CapacityType = "spot"
	if p.ValidateConfig(spot) == nil {
		t.Error("spot capacity was accepted on a cloud that sells none")
	}
	ver := realisticConfig()
	ver.Cluster.ClusterVersion = "1.35"
	if err := p.ValidateConfig(ver); err != nil {
		t.Errorf("the console's bare-minor cluster_version was refused: %v", err)
	}
	if got := p.ProviderTfvars(ver)["kubernetes_version"]; got != "" {
		t.Errorf("bare-minor cluster_version forwarded: kubernetes_version = %v, want \"\" (Civo's default)", got)
	}
}

// TestCivoUnionCoversEveryKeyItWrites: every root tfvar civo_provider.go writes is reserved, and
// nothing reserved is unwritten, so no component's provider_config can decide a root variable.
func TestCivoUnionCoversEveryKeyItWrites(t *testing.T) {
	written := rootTfvarKeys(t, "civo_provider.go")
	if len(written) == 0 {
		t.Fatal("found no root tfvars keys in civo_provider.go — the walk is broken")
	}
	in := map[string]bool{}
	for _, k := range civoRootReserved {
		in[k] = true
		if !written[k] {
			t.Errorf("civo reserves %q but writes it nowhere", k)
		}
	}
	for k := range written {
		if !in[k] {
			t.Errorf("civo writes %q but does not reserve it", k)
		}
	}
	cfg := &types.ProjectConfig{
		ProjectName: "p",
		Cluster:     types.ProjectClusterConfig{ProviderConfig: map[string]any{"region": "LON1", "worker_count": 9}},
	}
	tfv := (&civoProvider{}).ProviderTfvars(cfg)
	if tfv["region"] == "LON1" || tfv["worker_count"] == 9 {
		t.Error("a provider_config overrode a reserved root variable")
	}
}

// TestCivoEveryRequiredTemplateVarIsEmitted: a from-zero apply never dies on an unset variable.
func TestCivoEveryRequiredTemplateVarIsEmitted(t *testing.T) {
	root := templateRepoRoot(t)
	emitted := (&civoProvider{}).ProviderTfvars(&types.ProjectConfig{ProjectName: "min"})
	required := requiredTemplateVars(t, filepath.Join(root, "infra", "templates", "project", "civo"))
	if len(required) == 0 {
		t.Fatal("parsed 0 required variables for civo — the reader is broken")
	}
	for _, v := range required {
		if _, ok := emitted[v]; !ok {
			t.Errorf("template variable %q has no default and is not emitted", v)
		}
	}
}

// TestCivoConfigureKubeconfig_ReadsTheAPI: the kubeconfig comes from the cluster API, with the token
// only in the Authorization header, and lands at the per-worker path.
func TestCivoConfigureKubeconfig_ReadsTheAPI(t *testing.T) {
	const kc = "apiVersion: v1\nkind: Config\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/kubernetes/clusters/abc" || r.URL.Query().Get("region") != "FRA1" {
			http.Error(w, "wrong path "+r.URL.String(), http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer tok" {
			http.Error(w, "no auth", http.StatusForbidden)
			return
		}
		_, _ = io.WriteString(w, `{"id":"abc","kubeconfig":"apiVersion: v1\nkind: Config\n"}`)
	}))
	defer srv.Close()
	prev := civoAPIBase
	civoAPIBase = srv.URL
	defer func() { civoAPIBase = prev }()

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CIVO_TOKEN", "tok")
	t.Setenv("KUBECONFIG", "")

	outputs := map[string]interface{}{
		"civo_cluster_id":   map[string]interface{}{"value": "abc"},
		"civo_cluster_name": "p-dev",
		"civo_region":       "FRA1",
	}
	if err := (&civoProvider{}).ConfigureKubeconfig(context.Background(), nil, outputs, io.Discard); err != nil {
		t.Fatalf("ConfigureKubeconfig: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(home, ".alethia", "kubeconfig"))
	if err != nil {
		t.Fatalf("kubeconfig not written: %v", err)
	}
	if string(got) != kc {
		t.Errorf("kubeconfig = %q, want %q", got, kc)
	}
}

// TestCivoConfigureKubeconfig_Refusals: no cluster id, no token, and an API error each fail with an
// error that does not carry the token.
func TestCivoConfigureKubeconfig_Refusals(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	p := &civoProvider{}

	t.Setenv("CIVO_TOKEN", "secret-token")
	if err := p.ConfigureKubeconfig(context.Background(), nil, map[string]interface{}{}, io.Discard); err == nil {
		t.Error("missing civo_cluster_id was accepted")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "denied", http.StatusForbidden)
	}))
	defer srv.Close()
	prev := civoAPIBase
	civoAPIBase = srv.URL
	defer func() { civoAPIBase = prev }()
	err := p.ConfigureKubeconfig(context.Background(), nil, map[string]interface{}{"civo_cluster_id": "abc", "civo_region": "LON1"}, io.Discard)
	if err == nil || strings.Contains(err.Error(), "secret-token") {
		t.Errorf("an API refusal must fail without echoing the token, got %v", err)
	}

	t.Setenv("CIVO_TOKEN", "")
	if err := p.ConfigureKubeconfig(context.Background(), nil, map[string]interface{}{"civo_cluster_id": "abc"}, io.Discard); err == nil {
		t.Error("a missing CIVO_TOKEN was accepted")
	}
}
