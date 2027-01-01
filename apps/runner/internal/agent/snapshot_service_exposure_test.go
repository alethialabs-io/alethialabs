// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The runner/console contract for a service's `public` and `hostname` (#10685). The console writes
// either key only where it differs from what an older runner does anyway, and a runner without
// types.RunnerCapabilityServiceExposure is refused such a job, never served it stripped
// (apps/console/lib/runners/snapshot-capabilities.ts refusalForRunner): stripping `public: false`
// would publish a private service. The shared fixtures are one environment's snapshot with and
// without the keys.

// TestServiceExposure_AnUnchangedDesignCarriesNoKey: the snapshot of a design that matches the old
// rule carries neither key, so it decodes here exactly as before and needs no capability.
func TestServiceExposure_AnUnchangedDesignCarriesNoKey(t *testing.T) {
	old := snapshotFixture(t, "without-service-exposure.json")
	if err := assertNoUnknownSnapshotKeys(old); err != nil {
		t.Fatalf("this runner refuses a snapshot without exposure keys: %v", err)
	}
	for _, s := range decodeExposureFixture(t, old).Services {
		if s.Public != nil || s.Hostname != "" {
			t.Fatalf("service %q carries exposure in the fixture without it", s.Name)
		}
	}
}

// TestServiceExposure_ThisRunnerReadsItAndAdvertisesTheCapability: this build decodes both keys,
// keeps `public: false` distinct from absent, and says it reads them.
func TestServiceExposure_ThisRunnerReadsItAndAdvertisesTheCapability(t *testing.T) {
	fresh := snapshotFixture(t, "with-service-exposure.json")
	if err := assertNoUnknownSnapshotKeys(fresh); err != nil {
		t.Fatalf("strict decode of a snapshot carrying exposure keys: %v", err)
	}
	cfg := decodeExposureFixture(t, fresh)
	if len(cfg.Services) != 2 {
		t.Fatalf("services = %d, want 2", len(cfg.Services))
	}
	web, admin := cfg.Services[0], cfg.Services[1]
	if web.Hostname != "shop" || web.Public != nil {
		t.Fatalf("web = public %v hostname %q, want public absent and hostname shop", web.Public, web.Hostname)
	}
	if admin.Public == nil || *admin.Public {
		t.Fatalf("admin public = %v, want an explicit false", admin.Public)
	}
	if !slices.Contains(types.RunnerSnapshotCapabilities, types.RunnerCapabilityServiceExposure) ||
		types.RunnerCapabilityServiceExposure != "service-exposure" {
		t.Fatal("this build reads services[].public/hostname but does not advertise service-exposure")
	}
}

// decodeExposureFixture decodes a fixture map into the runner's ProjectConfig.
func decodeExposureFixture(t *testing.T, snapshot map[string]any) types.ProjectConfig {
	t.Helper()
	data, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	var cfg types.ProjectConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatal(err)
	}
	return cfg
}
