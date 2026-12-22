// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// hetznerState is a state with a Talos endpoint in an output and a server address in a resource.
const hetznerState = `{"version":4,"outputs":{"talos_cluster_endpoint":{"value":"https://5.6.7.8:6443","type":"string"}},
"resources":[{"type":"hcloud_server","instances":[{"attributes":{"ipv4_address":"5.6.7.9","private":"10.0.0.2"}}]}]}`

// TestBuildEgressPolicy_Domains pins what every policy holds: the registries, the job's cloud, the
// console's host and the job's repositories, and not another cloud's.
func TestBuildEgressPolicy_Domains(t *testing.T) {
	vc := &types.ProjectConfig{IacSource: &types.ProjectIacSourceConfig{RepoURL: "https://git.acme.dev/infra/mod.git"}}
	vc.Repositories.AppsDestinationRepo = "git@gitlab.com:acme/apps.git"
	vc.AddOns = []types.AddOnInstall{{ID: "redis", ChartRepo: "oci://registry-1.docker.io/bitnamicharts"}, {ID: "x", ChartRepo: "https://charts.acme.dev"}}
	p := buildEgressPolicy(context.Background(), "https://alethialabs.io", egressInput{Provider: "hetzner", Config: vc}, nil)
	for _, want := range []string{"registry.opentofu.org", "api.hetzner.cloud", "alethialabs.io", "git.acme.dev", "gitlab.com", "registry-1.docker.io", "charts.acme.dev"} {
		if !slices.Contains(p.Domains, want) {
			t.Errorf("policy domains %v lack %s", p.Domains, want)
		}
	}
	if slices.Contains(p.Domains, ".amazonaws.com") {
		t.Error("a hetzner job's policy must not hold another cloud's domains")
	}
	if p.Admit != nil || len(p.Endpoints) != 0 {
		t.Error("without a state reader there are no address endpoints")
	}
}

// TestBuildEgressPolicy_EndpointsOnlyForTrustedStagesFromTheirOwnState pins bare-IP admission:
// a trusted stage gets every public-or-not address in its environment's state (outputs and resource
// attributes) on the endpoint ports — the proxy still refuses the private ones — and Admit answers
// from a fresh read; an untrusted stage gets neither, whatever its state says.
func TestBuildEgressPolicy_EndpointsOnlyForTrustedStagesFromTheirOwnState(t *testing.T) {
	state := hetznerState
	reads := 0
	read := func(context.Context) ([]byte, error) { reads++; return []byte(state), nil }

	p := buildEgressPolicy(context.Background(), "", egressInput{Provider: "hetzner", Trusted: true}, read)
	for _, want := range []string{"5.6.7.8:6443", "5.6.7.8:50000", "5.6.7.9:6443", "10.0.0.2:6443"} {
		if !slices.Contains(p.Endpoints, netip.MustParseAddrPort(want)) {
			t.Errorf("endpoints %v lack %s", p.Endpoints, want)
		}
	}
	if slices.Contains(p.Endpoints, netip.MustParseAddrPort("5.6.7.8:22")) {
		t.Error("only the Kubernetes and Talos ports are endpoint ports")
	}

	// A node the stage creates later appears in the state; Admit reads it again.
	state = `{"version":4,"outputs":{"n":{"value":"5.6.7.10"}}}`
	if !p.Admit(context.Background(), netip.MustParseAddrPort("5.6.7.10:50000")) {
		t.Error("Admit must accept an endpoint the job's own state now holds")
	}
	if p.Admit(context.Background(), netip.MustParseAddrPort("5.6.7.10:22")) {
		t.Error("Admit must refuse a port outside the endpoint ports")
	}
	if p.Admit(context.Background(), netip.MustParseAddrPort("9.9.9.9:6443")) {
		t.Error("Admit must refuse an address the state does not hold")
	}
	if reads < 3 {
		t.Errorf("Admit must read the state each time it is asked, read %d times", reads)
	}

	untrusted := buildEgressPolicy(context.Background(), "", egressInput{Provider: "hetzner", Trusted: false}, read)
	if untrusted.Admit != nil || len(untrusted.Endpoints) != 0 {
		t.Error("an untrusted stage writes its own state: it gets no address endpoints from it")
	}
}

// TestJobEgressPolicy_OnlyUnderPerJobEgress: a runner not in per-job mode computes nothing (and
// reads no state).
func TestJobEgressPolicy_OnlyUnderPerJobEgress(t *testing.T) {
	w := &Runner{sandbox: sandbox.Passthrough{Operator: "self"}}
	if w.jobEgressPolicy(context.Background(), egressInput{Provider: "aws"}) != nil {
		t.Error("a runner without per-job egress must not compute a policy")
	}
	w = &Runner{sandbox: sandbox.Container{EgressPerJob: true}, config: Config{AlethiaURL: "https://alethialabs.io"}}
	if p := w.jobEgressPolicy(context.Background(), egressInput{Provider: "aws"}); p == nil || !slices.Contains(p.Domains, ".amazonaws.com") {
		t.Errorf("a per-job-egress runner must compute the job's policy, got %+v", p)
	}
}

// TestAddrIn pins the address forms read out of a state's strings.
func TestAddrIn(t *testing.T) {
	for s, want := range map[string]string{
		"1.2.3.4": "1.2.3.4", "1.2.3.4:6443": "1.2.3.4", "https://1.2.3.4:6443/x": "1.2.3.4",
		"[2001:db8::1]:6443": "2001:db8::1", "::ffff:1.2.3.4": "1.2.3.4",
		"eks.example.com": "", "https://api.example.com:443": "", "": "",
	} {
		a, ok := addrIn(s)
		if want == "" {
			if ok {
				t.Errorf("%q: read %v, want nothing", s, a)
			}
			continue
		}
		if !ok || a.String() != want {
			t.Errorf("%q: got %v %v, want %s", s, a, ok, want)
		}
	}
}

// TestConsoleLoopback: only a console on a loopback host gets the console forward.
func TestConsoleLoopback(t *testing.T) {
	for u, want := range map[string]string{
		"http://127.0.0.1:41234": "127.0.0.1:41234", "http://localhost": "localhost:80",
		"https://[::1]:8443": "[::1]:8443", "https://alethialabs.io": "", "http://app:3000": "", "": "",
	} {
		if got := consoleLoopback(u); got != want {
			t.Errorf("consoleLoopback(%q) = %q, want %q", u, got, want)
		}
	}
}

// egressHostAllowed is the proxy's domain rule (sandbox/egress Server.domainAllowed): ".x" admits x and
// every name under it, "x" admits x only.
func egressHostAllowed(domains []string, h string) bool {
	for _, d := range domains {
		if strings.HasPrefix(d, ".") {
			if h == d[1:] || strings.HasSuffix(h, d) {
				return true
			}
		} else if h == d {
			return true
		}
	}
	return false
}

// TestBuildEgressPolicy_AzureEndpoints pins the Azure hosts an azure job reaches: every one the
// azurerm, azuread and Kubernetes providers call during a deploy. A Key Vault's data plane was
// missing, and the apply stopped waiting for the vault (run 51115700211).
func TestBuildEgressPolicy_AzureEndpoints(t *testing.T) {
	p := buildEgressPolicy(context.Background(), "https://alethialabs.io", egressInput{Provider: "azure", Config: &types.ProjectConfig{}}, nil)
	for _, h := range []string{
		"management.azure.com",
		"login.microsoftonline.com",
		"graph.microsoft.com",
		"alethia-nl-51115-61e6481.vault.azure.net",
		"acct.blob.core.windows.net",
		"aks-1a2b3c.hcp.swedencentral.azmk8s.io",
		"registry.azurecr.io",
		"mcr.microsoft.com",
		"westeurope.data.mcr.microsoft.com",
	} {
		if !egressHostAllowed(p.Domains, h) {
			t.Errorf("an azure job's policy refuses %s", h)
		}
	}
	for _, h := range []string{"microsoft.com", "evil.microsoft.com", "vault.azure.net.evil.io", "example.azure.net"} {
		if egressHostAllowed(p.Domains, h) {
			t.Errorf("an azure job's policy admits %s", h)
		}
	}
}
