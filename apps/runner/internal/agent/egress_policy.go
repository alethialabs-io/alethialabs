// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"net/url"
	"os"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox/egress"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The per-job egress policy (docs/design/hosted-runner-egress.md, step 2): what one job container
// may reach through the runner's proxy when the container backend runs in per-job egress mode
// (ALETHIA_SANDBOX_EGRESS=per-job). The runner computes it from the job before the stage starts.

// egressBaseDomains are reached by every stage: OpenTofu's registries and release hosts, Git hosts
// and GitHub-hosted Helm repositories, and the container and chart registries the bundled
// templates pull from. They mirror the managed fleet's list (apps/console/lib/fleet/hcloud.ts).
var egressBaseDomains = []string{
	"registry.opentofu.org",
	"registry.terraform.io",
	"releases.hashicorp.com",
	"get.opentofu.org",
	"github.com",
	".githubusercontent.com",
	".github.io",
	"ghcr.io",
	"pkg-containers.githubusercontent.com",
	"charts.jetstack.io",
	"charts.external-secrets.io",
	// GitHub's API: release lookups by the tools a stage runs.
	"api.github.com",
	// Infracost: a plan's cost estimate runs inside the deploy and plan stages.
	"pricing.api.infracost.io",
	"dashboard.api.infracost.io",
}

// egressProviderDomains are a cloud's API domains, reached by a stage that provisions on it.
var egressProviderDomains = map[string][]string{
	"aws": {".amazonaws.com", ".aws"},
	"gcp": {".googleapis.com", ".pkg.dev", ".gcr.io"},
	// Azure, from Microsoft's documented endpoints: Resource Manager (management.azure.com), Entra ID
	// sign-in (login.microsoftonline.com), Microsoft Graph for the azuread provider
	// (graph.microsoft.com), Key Vault's data plane only (<vault>.vault.azure.net, not all of
	// .azure.net — azurerm waits on it
	// after creating a vault and writes keys through it), Storage (<account>.*.core.windows.net), the
	// AKS API server (<cluster>.hcp.<region>.azmk8s.io), container registries (<name>.azurecr.io) and
	// the Microsoft Container Registry (mcr.microsoft.com, its data endpoints *.data.mcr.microsoft.com).
	"azure": {".azure.com", ".microsoftonline.com", "graph.microsoft.com", ".vault.azure.net", ".azmk8s.io", ".azurecr.io",
		".windows.net", "mcr.microsoft.com", ".data.mcr.microsoft.com"},
	"alibaba": {".aliyuncs.com"},
	"hetzner": {"api.hetzner.cloud", "api.hetznercloud.com"},
}

// egressEndpointPorts are the ports a cluster endpoint given as an address may be reached on: the
// Kubernetes API (443, 6443) and Talos (50000 apid, 50001 trustd).
var egressEndpointPorts = []uint16{443, 6443, 50000, 50001}

// egressExtraDomainsEnv lets an operator add domains to every job's policy (comma-separated).
const egressExtraDomainsEnv = "ALETHIA_SANDBOX_EGRESS_EXTRA_DOMAINS"

// perJobEgress reports whether this runner's sandbox serves a per-job egress proxy, in which case
// every sandboxed stage needs a policy.
func (w *Runner) perJobEgress() bool {
	c, ok := w.sandbox.(sandbox.Container)
	return ok && c.EgressPerJob
}

// egressInput is what a job's policy is computed from.
type egressInput struct {
	// Provider is the cloud the stage provisions on ("" for a stage that reaches no cloud).
	Provider string
	// Config is the job's project config, when it has one: its repositories are reachable.
	Config *types.ProjectConfig
	// RepoURLs are further repositories the stage clones.
	RepoURLs []string
	// Trusted is the stage's Spec.Trusted. Only a trusted stage gets address endpoints from the
	// environment's state: a bring-your-own module writes its own state, so an address in it says
	// nothing about whether it is the tenant's infrastructure.
	Trusted bool
	// State is the job's state backend, when the stage works on an environment's state.
	State *cloud.HTTPBackendConfig
}

// jobEgressPolicy computes a job's egress policy, or nil when this runner does not run per-job
// egress (the backend then ignores Spec.Egress).
func (w *Runner) jobEgressPolicy(ctx context.Context, in egressInput) *egress.Policy {
	if !w.perJobEgress() {
		return nil
	}
	var readState func(context.Context) ([]byte, error)
	if in.State != nil {
		readState = in.State.ReadState
	}
	return buildEgressPolicy(ctx, w.config.AlethiaURL, in, readState)
}

// buildEgressPolicy is jobEgressPolicy with the console URL and the state reader passed in.
func buildEgressPolicy(ctx context.Context, consoleURL string, in egressInput, readState func(context.Context) ([]byte, error)) *egress.Policy {
	domains := map[string]bool{}
	add := func(d string) {
		if d = strings.ToLower(strings.TrimSpace(d)); d != "" {
			domains[d] = true
		}
	}
	for _, d := range egressBaseDomains {
		add(d)
	}
	for _, d := range egressProviderDomains[in.Provider] {
		add(d)
	}
	for _, d := range strings.Split(os.Getenv(egressExtraDomainsEnv), ",") {
		add(d)
	}
	add(urlHost(consoleURL))
	repos := append([]string(nil), in.RepoURLs...)
	if vc := in.Config; vc != nil {
		if vc.IacSource != nil {
			repos = append(repos, vc.IacSource.RepoURL)
		}
		repos = append(repos, vc.Repositories.AppsDestinationRepo)
		// Each add-on's chart source: a Helm or OCI registry, a git repository, or a pinned
		// manifest URL — all hosts the stage pulls from.
		for _, a := range vc.AddOns {
			repos = append(repos, a.ChartRepo)
		}
	}
	for _, r := range repos {
		add(urlHost(r))
	}

	p := &egress.Policy{ConsoleLoopback: consoleLoopback(consoleURL)}
	for d := range domains {
		p.Domains = append(p.Domains, d)
	}
	sort.Strings(p.Domains)

	if !in.Trusted || readState == nil {
		return p
	}
	// The environment's own endpoints, when they are addresses (Hetzner Talos, GKE): those in its
	// state now, and — for a first deploy that creates them — any the stage asks for that the state
	// holds by then (OpenTofu persists state as resources complete).
	if body, err := readState(ctx); err == nil {
		p.Endpoints = endpointsFromState(body)
	}
	p.Admit = func(ctx context.Context, ap netip.AddrPort) bool {
		if !portIn(ap.Port(), egressEndpointPorts) {
			return false
		}
		body, err := readState(ctx)
		if err != nil {
			return false
		}
		for _, e := range endpointsFromState(body) {
			if e == ap {
				return true
			}
		}
		return false
	}
	return p
}

// endpointsFromState returns every address in a state document's string values (outputs and
// resource attributes alike) — a bare address, an address:port, or a URL whose host is an
// address — paired with each endpoint port.
func endpointsFromState(body []byte) []netip.AddrPort {
	var doc any
	if len(body) == 0 || json.Unmarshal(body, &doc) != nil {
		return nil
	}
	return endpointsIn(doc)
}

// endpointsIn walks v and returns every address found in its strings, paired with each endpoint
// port, sorted.
func endpointsIn(v any) []netip.AddrPort {
	seen := map[netip.Addr]bool{}
	var walk func(v any)
	walk = func(v any) {
		switch x := v.(type) {
		case string:
			if a, ok := addrIn(x); ok {
				seen[a] = true
			}
		case []any:
			for _, e := range x {
				walk(e)
			}
		case map[string]any:
			for _, e := range x {
				walk(e)
			}
		}
	}
	walk(v)
	var out []netip.AddrPort
	for a := range seen {
		for _, p := range egressEndpointPorts {
			out = append(out, netip.AddrPortFrom(a, p))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].String() < out[j].String() })
	return out
}

// addrIn reads an address out of s: "1.2.3.4", "1.2.3.4:6443", "https://1.2.3.4:6443/x" or
// "[2001:db8::1]:6443".
func addrIn(s string) (netip.Addr, bool) {
	s = strings.TrimSpace(s)
	if a, err := netip.ParseAddr(s); err == nil {
		return a.Unmap(), true
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().Unmap(), true
	}
	if u, err := url.Parse(s); err == nil && u.Host != "" {
		if a, err := netip.ParseAddr(u.Hostname()); err == nil {
			return a.Unmap(), true
		}
	}
	return netip.Addr{}, false
}

// urlHost returns the host of a repository or console URL (https or scp-style), lower-cased.
func urlHost(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if u, err := url.Parse(raw); err == nil && u.Hostname() != "" {
		return strings.ToLower(u.Hostname())
	}
	// git@host:path
	if i := strings.Index(raw, "@"); i >= 0 {
		rest := raw[i+1:]
		if j := strings.Index(rest, ":"); j > 0 {
			return strings.ToLower(rest[:j])
		}
	}
	return ""
}

// portIn reports whether p is in ports.
func portIn(p uint16, ports []uint16) bool {
	for _, x := range ports {
		if x == p {
			return true
		}
	}
	return false
}

// consoleLoopback returns the console's host:port when its URL names a loopback host (a console on
// the runner's own host), else "".
func consoleLoopback(consoleURL string) string {
	u, err := url.Parse(strings.TrimSpace(consoleURL))
	if err != nil || u.Hostname() == "" {
		return ""
	}
	host := u.Hostname()
	a, err := netip.ParseAddr(host)
	loopback := host == "localhost" || (err == nil && a.IsLoopback())
	if !loopback {
		return ""
	}
	port := u.Port()
	if port == "" {
		port = "80"
		if strings.EqualFold(u.Scheme, "https") {
			port = "443"
		}
	}
	return net.JoinHostPort(host, port)
}
