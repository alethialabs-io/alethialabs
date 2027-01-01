// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/upgrade/readback"
)

// swapReadVersion replaces the read-back for one test.
func swapReadVersion(t *testing.T, f func(context.Context, readback.Target, readback.Clients) readback.Result) {
	t.Helper()
	prev := readVersion
	readVersion = f
	t.Cleanup(func() { readVersion = prev })
}

// shortReadbackBound shortens the probe's read-back bound for one test.
func shortReadbackBound(t *testing.T, d time.Duration) {
	t.Helper()
	prev := versionReadbackTimeout
	versionReadbackTimeout = d
	t.Cleanup(func() { versionReadbackTimeout = prev })
}

// awsProbeParams is a probe of an EKS cluster named in the design, version pinned to 1.33.
func awsProbeParams() ProbeParams {
	vc := &types.ProjectConfig{ProjectName: "shop", EnvironmentStage: "prod", Region: "eu-west-1"}
	vc.Cluster.ClusterName = "shop-prod"
	vc.Cluster.ClusterVersion = "1.33"
	return ProbeParams{ProjectConfig: vc, Provider: "aws"}
}

// A read that answers becomes the probe detail's versionReadback, built from the probe's own target.
func TestVersionReadbackIsAttachedWithTheProbeTarget(t *testing.T) {
	var got readback.Target
	swapReadVersion(t, func(_ context.Context, tg readback.Target, _ readback.Clients) readback.Result {
		got = tg
		return readback.Result{State: readback.StateRead, Provider: tg.Provider, ControlPlane: &readback.ControlPlane{Version: "1.34.2"}, Drift: readback.Drift{Status: readback.DriftAhead, Level: "minor"}}
	})
	rb := startVersionReadback(context.Background(), awsProbeParams(), map[string]interface{}{"eks_cluster_name": "shop-prod-abc"}, true, time.Second)()
	if rb == nil || rb.State != readback.StateRead || rb.ControlPlane.Version != "1.34.2" {
		t.Fatalf("read-back = %+v", rb)
	}
	if got.ClusterName != "shop-prod-abc" || got.Region != "eu-west-1" || got.Designed != "1.33" {
		t.Errorf("target = %+v: want the output's cluster name, the design's region and the applied version", got)
	}
}

// A read that does not finish in time is cut at the bound and recorded as not_read; the probe
// does not wait for it.
func TestVersionReadbackThatHangsIsCutAtTheBound(t *testing.T) {
	shortReadbackBound(t, 50*time.Millisecond)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	swapReadVersion(t, func(context.Context, readback.Target, readback.Clients) readback.Result {
		<-release // ignores its context on purpose: the bound must hold even so
		return readback.Result{State: readback.StateRead}
	})
	start := time.Now()
	rb := startVersionReadback(context.Background(), awsProbeParams(), map[string]interface{}{}, true, time.Second)()
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the probe waited %s for a hung read-back", took)
	}
	if rb.State != readback.StateNotRead || rb.Drift.Status != readback.DriftUnknown {
		t.Fatalf("a hung read-back must be not_read with unknown drift, got %+v", rb)
	}
	if !strings.Contains(rb.Error, "did not finish within") {
		t.Errorf("reason = %q", rb.Error)
	}
	if rb.Designed != "1.33" || rb.Provider != "aws" || rb.ReadAt == "" {
		t.Errorf("a not_read result still names the provider, the designed version and the attempt time: %+v", rb)
	}
}

// A read that panics must not take the probe (or the runner) down with it.
func TestVersionReadbackThatPanicsIsNotRead(t *testing.T) {
	swapReadVersion(t, func(context.Context, readback.Target, readback.Clients) readback.Result {
		panic("boom")
	})
	rb := startVersionReadback(context.Background(), awsProbeParams(), map[string]interface{}{}, true, time.Second)()
	if rb.State != readback.StateNotRead || rb.Error == "" {
		t.Fatalf("read-back = %+v", rb)
	}
}

// kubectl is handed to the read only when the probe configured a kubeconfig, and the probe's own
// bounded kubectl is used when the runner supplied none.
func TestVersionReadbackKubectlOnlyWithAKubeconfig(t *testing.T) {
	var seen readback.Clients
	swapReadVersion(t, func(_ context.Context, _ readback.Target, c readback.Clients) readback.Result {
		seen = c
		return readback.Result{State: readback.StateNotRead}
	})
	p := awsProbeParams()
	p.Provider = "hetzner"
	startVersionReadback(context.Background(), p, map[string]interface{}{}, true, time.Second)()
	if seen.Kubectl == nil {
		t.Error("with a kubeconfig configured, the read got no kubectl")
	}
	p.VersionReadback.Kubectl = func(context.Context, ...string) (string, error) { return "", nil }
	startVersionReadback(context.Background(), p, map[string]interface{}{}, false, time.Second)()
	if seen.Kubectl != nil {
		t.Error("without a kubeconfig the read must not be given kubectl")
	}
}

// With no cloud client wired (a runner that did not set one up), the real read answers not_read
// with the reason — the probe result carries that state, never an omitted field.
func TestVersionReadbackWithoutAClientIsNotReadWithReason(t *testing.T) {
	rb := startVersionReadback(context.Background(), awsProbeParams(), map[string]interface{}{}, false, time.Second)()
	if rb.State != readback.StateNotRead || !strings.Contains(rb.Error, "EKS client") {
		t.Fatalf("read-back = %+v", rb)
	}
}

// The probe detail carries the read-back under versionReadback, on the reachable path and on the
// kubeconfig-unavailable path alike.
func TestProbeDetailCarriesVersionReadback(t *testing.T) {
	swapReadVersion(t, func(_ context.Context, tg readback.Target, _ readback.Clients) readback.Result {
		return readback.Result{State: readback.StateRead, Provider: tg.Provider, ControlPlane: &readback.ControlPlane{Version: "1.34.2"}, Drift: readback.Drift{Status: readback.DriftNone}}
	})
	isolateKubeconfig(t)
	st := newExpiredHetznerState(t)
	stubFakeAPIServer(t, st.expiredCert)
	res := probeFromOutputs(context.Background(), ProbeParams{
		ProjectConfig: hetznerTestConfig(), Provider: "hetzner", TalosMint: st.minter(t),
	}, hetznerTestProvider(t), st.outputs, 10*time.Second, io.Discard, io.Discard)
	if res.Detail.VersionReadback == nil || res.Detail.VersionReadback.ControlPlane.Version != "1.34.2" {
		t.Fatalf("reachable probe detail = %+v", res.Detail)
	}
	raw, _ := json.Marshal(res.Detail)
	if !strings.Contains(string(raw), `"versionReadback":{"state":"read"`) {
		t.Errorf("wire shape = %s", raw)
	}

	// Without a minter the kubeconfig is unavailable (not gone): the read is still attempted.
	res = probeFromOutputs(context.Background(), ProbeParams{
		ProjectConfig: hetznerTestConfig(), Provider: "hetzner",
	}, hetznerTestProvider(t), st.outputs, 10*time.Second, io.Discard, io.Discard)
	if res.Reachable || res.Detail.VersionReadback == nil {
		t.Fatalf("unreachable probe detail = %+v", res.Detail)
	}
}
